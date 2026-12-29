// SPDX-License-Identifier: Apache-2.0
/**
 * What the node stores of whether the user has left a graph that they asked to join
 * (#2862), and when that is on disk: beside a write that is held up, stops halfway or
 * fails, and for a request whose agent is not loaded.
 */
import { mkdir, readFile, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { DKGAgent } from '../src/index.js';
import {
  requesterJoinGraphSubject, REQUESTER_JOIN_STATE_GRAPH, REQUESTER_JOIN_STATE_LAST_CLEAR, REQUESTER_JOIN_STATE_WANTED_SINCE,
} from '../src/requester-join-state-record.js';
import {
  encoded, joinState, messengerOf, queuedWrites, restartNode, savedRows, sharedChain, startAutomatic, startNode, stopNodesAfterEach, storedJoinState,
  unconditionally,
} from './_helpers/listed-member-nodes.js';

stopNodesAfterEach();

/** What the store has at the moment a save to disk begins. */
interface Saved { readonly clears: string[]; readonly wantedSince: (graph: string) => string[] }
/** Every save from now on. */
function savesOf(agent: DKGAgent): Saved[] {
  const store = Reflect.get(agent, 'store') as TripleStore & Required<Pick<TripleStore, 'flush'>>;
  const flush = store.flush.bind(store);
  const saves: Saved[] = [];
  vi.spyOn(store, 'flush').mockImplementation(async (...options) => {
    const result = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${REQUESTER_JOIN_STATE_GRAPH}> { ?s ?p ?o } }`);
    const rows = result.type === 'bindings' ? result.bindings : [];
    const valuesOf = (predicate: string, subject?: string) => rows
      .flatMap(({ s, p, o }) => (p === predicate && (subject === undefined || s === subject) ? [o!] : []));
    saves.push({
      clears: valuesOf(REQUESTER_JOIN_STATE_LAST_CLEAR),
      wantedSince: (graph) => valuesOf(REQUESTER_JOIN_STATE_WANTED_SINCE, requesterJoinGraphSubject(agent.contextGraphWireId(graph))),
    });
    return flush(...options);
  });
  return saves;
}

describe('what is stored of a user who leaves a graph that they asked to join, or comes back to it', () => {
  it('stores whether the user left a graph or wants it, and counts it also when it cannot be stored', async () => {
    const { agent, address } = await startNode('Member', sharedChain());
    const [none, asked, byHash] = [1, 2, 3].map(() => `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`) as [string, string, string];
    const store = Reflect.get(agent, 'store') as TripleStore;
    const stored = async (graph: string) => {
      await queuedWrites(agent);
      const result = await store.query(
        `SELECT ?left WHERE { GRAPH <${REQUESTER_JOIN_STATE_GRAPH}> { <${requesterJoinGraphSubject(agent.contextGraphWireId(graph))}> ?p ?left } }`,
      );
      return result.type === 'bindings' ? result.bindings.map(({ left }) => left) : undefined;
    };
    const warnings = vi.spyOn(Reflect.get(agent, 'log') as { warn(...args: unknown[]): void }, 'warn');
    const said = () => warnings.mock.calls.map(([, message]) => String(message)).filter((message) => message.includes('Could not store that'));
    const generation = `0x${'1'.repeat(64)}`;
    await agent.setRequesterJoinRequestPending(asked, address, generation, 'curator');
    await startAutomatic(agent, asked, address, generation, 'curator');
    // To be on disk at once takes some stores a write of all they hold.
    const saves = savesOf(agent);
    /** What was stored of the graph each time that a save began. */
    const saved = (graph: string) => saves.splice(0).map((at) => at.wantedSince(graph));
    for (const graph of [none, asked]) {
      agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
      expect(await stored(graph)).toEqual(['"never"']);
      expect(saved(graph), 'they never left it').toEqual([]);
      agent.unsubscribeFromContextGraph(graph);
      expect(await stored(graph)).toEqual(['"left"']);
      expect(saved(graph)).toEqual([['"left"']]);
      expect(await stored(graph === none ? asked : none)).toEqual(graph === none ? [] : ['"never"']); // Each graph by itself.
      agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
      expect(await stored(graph)).toEqual(['"never"']);
      expect(saved(graph), 'the leave is on disk').toEqual([['"never"']]);
      agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
      expect(await stored(graph)).toEqual(['"never"']);
      expect(saved(graph), 'nothing has changed').toEqual([]);
    }
    // The first that the node hears of a graph can be that they leave it, and by the hash of its name.
    agent.unsubscribeFromContextGraph(agent.contextGraphWireId(byHash));
    expect(await stored(byHash)).toEqual(['"left"']);
    expect(saved(byHash)).toEqual([['"left"']]);
    // Nothing is read for a graph whose name has no wallet, and an id that names no graph is no error.
    const reads = vi.spyOn(agent, 'enqueueContextGraphSubscriptionPersistWrite');
    agent.noteUserGraphChange('a-public-graph', 'left');
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
    expect(() => agent.unsubscribeFromContextGraph('\ud800')).not.toThrow();
    await expect(agent.noteUserGraphChange('\ud800', 'left')).resolves.toBeUndefined();
    expect(said()).toEqual([]);
    // A write that stops halfway leaves both values, and the same command again completes it.
    for (const [command, left] of [['unsubscribeFromContextGraph', 'left'], ['subscribeToContextGraph', 'never']] as const) {
      const fault = vi.spyOn(store as TripleStore & Required<Pick<TripleStore, 'deleteByPatternWithoutCount'>>, 'deleteByPatternWithoutCount')
        .mockRejectedValueOnce(new Error('the disk is full'));
      agent[command](asked);
      expect((await stored(asked))?.sort()).toEqual(['"left"', '"never"']);
      fault.mockRestore();
      agent[command](asked);
      expect(await stored(asked)).toEqual([`"${left}"`]);
    }
    expect(said()).toHaveLength(2);
    warnings.mockClear();
    const insert = store.insert.bind(store);
    // The store can report a failure and have the value anyway. The same command again has it saved.
    const taken = vi.spyOn(store, 'insert').mockImplementationOnce(async (...write) => {
      await insert(...write);
      throw new Error('the disk is full');
    });
    const unheard = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    saves.length = 0;
    agent.unsubscribeFromContextGraph(unheard);
    expect(await stored(unheard)).toEqual(['"left"']);
    expect([said().length, saved(unheard)]).toEqual([1, []]);
    taken.mockRestore();
    agent.unsubscribeFromContextGraph(unheard);
    expect(await stored(unheard)).toEqual(['"left"']);
    expect([said().length, saved(unheard)]).toEqual([1, [['"left"']]]);
    warnings.mockClear();
    vi.spyOn(store, 'insert').mockImplementation(async (quads, ...rest) => {
      if (quads.some(({ subject }) => subject === requesterJoinGraphSubject(agent.contextGraphWireId(asked)))) throw new Error('the disk is full');
      return insert(quads, ...rest);
    });
    agent.unsubscribeFromContextGraph(asked);
    expect(await stored(asked)).toEqual(['"never"']);
    expect(said()).toEqual([expect.stringMatching(/was left: the disk is full$/u)]);
    expect(await agent.decideRequesterJoinRequest(asked, address, generation, 'approved', 'curator')).toEqual({ kind: 'withdrawn' });
  }, 60_000);

  it.each([
    ['at the id of this clear', 'insert', false], ['once that is there', 'deleteByPatternWithoutCount', false],
    ['once that is there, and the node restarts before another one', 'deleteByPatternWithoutCount', true],
  ] as const)('counts every graph as left also when the store fails, and tells, until another clear stores it: %s', async (_when, write, atOnce) => {
    const chain = sharedChain();
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    const { address } = member;
    const graphs = [1, 2, 3].map(() => `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`) as [string, string, string];
    const [active, ended, again] = graphs;
    const generation = `0x${'1'.repeat(64)}`;
    await member.agent.clearContextGraphSubscriptions(); // So there is an earlier one.
    const send = async (graph: string) => {
      const sending = await startAutomatic(member.agent, graph, address, generation, 'curator');
      if (sending.kind !== 'started') throw new Error(sending.kind);
      return sending;
    };
    for (const graph of graphs) {
      await member.agent.setRequesterJoinRequestPending(graph, address, generation, 'curator');
      member.agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
      await send(graph);
      if (graph !== active) member.agent.deleteContextGraphSubscription(graph); // The node forgets it by itself.
    }
    const sending = await send(active);
    // As an approval that is being applied asks, whenever it needs to know.
    const request = (await joinState(member.agent, ended, address))!;
    const { hasLeft } = await member.agent.readGraphWish(ended);
    expect(hasLeft(request)).toBe(false);
    const store = Reflect.get(member.agent, 'store') as TripleStore & { deleteByPatternWithoutCount: TripleStore['deleteByPattern'] };
    const run = (store[write] as (...args: unknown[]) => Promise<never>).bind(store);
    const fault = vi.spyOn(store, write).mockImplementation(async (...args: unknown[]) => {
      if ([args[0]].flat().some((quad) => (quad as { predicate?: string }).predicate === REQUESTER_JOIN_STATE_LAST_CLEAR)) throw new Error('the disk is full');
      return run(...args);
    });
    await expect(member.agent.clearContextGraphSubscriptions()).rejects.toThrow(/left every context graph \(the disk is full\).* clear the subscriptions again/u);
    // The rest of the clear is done, and it counts for as long as the node runs.
    expect(member.agent.subscribedContextGraphs.has(active)).toBe(false);
    expect(hasLeft(request)).toBe(true);
    member.agent.subscribeToContextGraph(again, { syncMode: 'on-demand' });
    member.agent.endContextGraphSubscription(again, { persist: false });
    const approve = (graph: string) => member.agent.decideRequesterJoinRequest(graph, address, generation, 'approved', 'curator');
    expect(await approve(again)).toMatchObject({ kind: 'approved' });

    fault.mockRestore();
    if (!atOnce) await member.agent.clearContextGraphSubscriptions();
    // The one that the node was sending does not go out, and what was stored of it comes back.
    expect(await member.agent.restoreRequesterJoinStateAfterFailedForward(active, address, generation, sending.previous)).toBe(true);
    member = await restartNode(member, chain, saved);
    for (const graph of [active, ended]) expect(await approve(graph)).toEqual({ kind: 'withdrawn' });
  }, 90_000);

  it.each([
    ['before its id is there', 'insert'], ['before the one of the clear before is gone', 'deleteByPatternWithoutCount'],
  ] as const)('counts a request that the user makes by hand after a clear that is still being stored, %s', async (_when, write) => {
    const chain = sharedChain();
    const saved = savedRows();
    let { agent, address, wallet, dataDir } = await startNode('Member', chain, saved);
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    await agent.clearContextGraphSubscriptions(); // So there is an earlier one.
    const store = Reflect.get(agent, 'store') as TripleStore & Required<Pick<TripleStore, 'update' | 'deleteByPatternWithoutCount'>>;
    const run = store[write].bind(store) as (...args: unknown[]) => Promise<never>;
    let release!: () => void;
    const isReleased = new Promise<void>((resolve) => { release = resolve; });
    const held = vi.fn();
    vi.spyOn(store, write).mockImplementation(async (...args: unknown[]) => {
      if (JSON.stringify(args).includes(REQUESTER_JOIN_STATE_LAST_CLEAR)) {
        held();
        await isReleased;
      }
      return run(...args);
    });
    const clearing = agent.clearContextGraphSubscriptions();
    await vi.waitFor(() => expect(held).toHaveBeenCalled());
    vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValueOnce({ delivered: false, error: 'out of reach' });
    const wish = vi.spyOn(agent, 'readGraphWish');
    const query = vi.spyOn(store, 'query');
    const readsOfClear = () => query.mock.calls.filter(([sparql]) => sparql.includes(REQUESTER_JOIN_STATE_LAST_CLEAR));
    const asking = agent.forwardJoinRequest(graph, await agent.signJoinRequest(graph, address), undefined, 'curator');
    try {
      await vi.waitFor(() => expect(wish, 'the request has come to what the user wants').toHaveBeenCalled(), { timeout: 20_000 });
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(readsOfClear(), 'and waits for the clear before it reads that').toEqual([]);
    } finally {
      release();
    }
    await clearing;
    expect(await asking).toMatchObject({ queued: true });
    const { requestGeneration } = (await joinState(agent, graph, address))!;
    expect(await startAutomatic(agent, graph, address, requestGeneration, 'curator')).toMatchObject({ kind: 'started' });
    ({ agent } = await restartNode({ agent, wallet, dataDir }, chain, saved));
    expect(await startAutomatic(agent, graph, address, requestGeneration, 'curator')).toMatchObject({ kind: 'started' });
    expect(await agent.decideRequesterJoinRequest(graph, address, requestGeneration, 'approved', 'curator')).toMatchObject({ kind: 'approved' });
  }, 60_000);

  it('has it on disk at once that the user cleared all subscriptions, and what they do with a graph after that', async () => {
    const { agent } = await startNode('Member', sharedChain());
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const saves = savesOf(agent);
    /** What was stored when the one save began that this takes. */
    const savedBy = async (change: () => unknown) => {
      await change();
      await queuedWrites(agent);
      expect(saves).toHaveLength(1);
      const [{ clears, wantedSince }] = saves.splice(0) as [Saved];
      return { clears, wantedSince: wantedSince(graph) };
    };
    const [first, second] = [
      await savedBy(() => agent.clearContextGraphSubscriptions()), await savedBy(() => agent.clearContextGraphSubscriptions()),
    ];
    for (const at of [first, second]) expect(at).toEqual({ clears: [expect.stringMatching(/^"[\da-f-]{36}"$/u)], wantedSince: [] });
    expect(second.clears).not.toEqual(first.clears);
    expect(await savedBy(() => agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' })))
      .toEqual({ clears: second.clears, wantedSince: second.clears });
    expect(await savedBy(() => agent.unsubscribeFromContextGraph(graph))).toEqual({ clears: second.clears, wantedSince: ['"left"'] });
  }, 60_000);

  it.each([
    ['leaves', 'withdrawn'], ['comes back to', 'approved'],
  ] as const)('has it on disk that the user %s a graph once they say so again after a save that failed', async (does, kind) => {
    const chain = sharedChain();
    const saved = savedRows();
    const { agent, address, wallet, dataDir } = await startNode('Member', chain, saved);
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const generation = `0x${'1'.repeat(64)}`;
    await agent.setRequesterJoinRequestPending(graph, address, generation, 'curator');
    agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
    await startAutomatic(agent, graph, address, generation, 'curator');
    const change = async (to: typeof does) => {
      if (to === 'leaves') agent.unsubscribeFromContextGraph(graph);
      else agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
      await queuedWrites(agent);
    };
    if (does === 'comes back to') await change('leaves');
    const warnings = vi.spyOn(Reflect.get(agent, 'log') as { warn(...args: unknown[]): void }, 'warn');
    const failures = () => warnings.mock.calls.filter(([, message]) => String(message).startsWith('Could not store that')).length;
    const file = join(dataDir, 'store.nq');
    await mkdir(`${file}.tmp`); // The store writes this file first, and cannot now.
    await change(does);
    expect(failures()).toBe(1);
    await rmdir(`${file}.tmp`);
    await change(does);
    expect(failures()).toBe(1);

    // The node crashes: what is on disk now is all there is.
    const onDisk = await readFile(file);
    await agent.stop();
    await writeFile(file, onDisk);
    const { agent: restarted } = await startNode('Member', chain, { wallet, dataDir, ...saved });
    expect(await restarted.decideRequesterJoinRequest(graph, address, generation, 'approved', 'curator')).toMatchObject({ kind });
  }, 60_000);

  it.each([
    ['leaves', 'never', { kind: 'withdrawn' }],
    ['leaves', undefined, { kind: 'withdrawn' }],
    ['comes back to', undefined, { kind: 'approved', subscription: { syncMode: 'always-on' } }],
  ] as const)('stores that the user %s a graph also while the agent that asked for it could not be loaded (request: %s)', async (does, wantedSince, outcome) => {
    const chain = sharedChain();
    const saved = savedRows();
    let { agent, address, wallet, dataDir } = await startNode('Member', chain, saved);
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const { agentAddress: second } = await agent.registerAgent('second');
    vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValue({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
    await agent.forwardJoinRequest(graph, await agent.signJoinRequest(graph, second), undefined, 'curator');
    agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
    expect(await agent.forwardAutomaticJoinRequest(graph, second, 'curator', unconditionally)).toEqual({ kind: 'sent' });
    // A request of an earlier version has no record of its graph beside it. It names what it came after once the node has sent it again.
    await queuedWrites(agent);
    await (Reflect.get(agent, 'store') as TripleStore).deleteByPattern({
      graph: REQUESTER_JOIN_STATE_GRAPH, subject: requesterJoinGraphSubject(agent.contextGraphWireId(graph)) });
    await agent.writeRequesterJoinRequestState(graph, second, { ...(await joinState(agent, graph, second))!, wantedSince });
    await agent.stop();

    const loaded = () => agent.listLocalAgents().map(({ agentAddress }) => agentAddress);
    ({ agent } = await startNode('Member', chain, { wallet, dataDir, ...saved, beforeStart: (starting) => {
      const store = Reflect.get(starting, 'store') as TripleStore;
      const query = store.query.bind(store);
      vi.spyOn(store, 'query').mockImplementation(async (text, ...options) => {
        if (options[0]?.source === 'agent.agentKeyMigration') throw new Error('store is busy');
        return query(text, ...options);
      });
    } }));
    expect(loaded()).toEqual([address]);
    if (does === 'leaves') agent.unsubscribeFromContextGraph(graph);
    else agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
    ({ agent } = await restartNode({ agent, wallet, dataDir }, chain, saved));
    expect(loaded()).toContain(second);
    const { requestGeneration, origin } = (await joinState(agent, graph, second))!;
    expect(origin).toBe('manual-retry');
    expect(await agent.decideRequesterJoinRequest(graph, second, requestGeneration, 'approved', 'curator')).toMatchObject(outcome);
  }, 60_000);

  /** A user who has asked to join a graph and left it, on a node of its own. */
  async function askedAndLeft() {
    const chain = sharedChain();
    const saved = savedRows();
    const member = await startNode('Member', chain, saved);
    const { agent, address } = member;
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const store = Reflect.get(agent, 'store') as TripleStore & Required<Pick<TripleStore, 'flush'>>;
    const subject = requesterJoinGraphSubject(agent.contextGraphWireId(graph));
    const stored = async () => {
      const result = await store.query(`SELECT ?left WHERE { GRAPH <${REQUESTER_JOIN_STATE_GRAPH}> { <${subject}> ?p ?left } }`);
      return result.type === 'bindings' ? result.bindings.map(({ left }) => left) : undefined;
    };
    const takesRequests = (by: DKGAgent) => vi.spyOn(messengerOf(by), 'sendReliable')
      .mockResolvedValue({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
    takesRequests(agent);
    const ask = async () => agent.forwardJoinRequest(graph, await agent.signJoinRequest(graph, address), undefined, 'curator');
    await ask();
    agent.unsubscribeFromContextGraph(graph);
    await queuedWrites(agent);
    expect(await stored()).toEqual(['"left"']);
    return { ...member, chain, saved, graph, store, subject, stored, takesRequests, ask };
  }

  it('has it on disk that the user wants the graph again when it says that their new request went out', async () => {
    const { agent, address, wallet, dataDir, chain, saved, graph, store, stored, takesRequests, ask } = await askedAndLeft();
    const isSaving = Promise.withResolvers<void>();
    const maySave = Promise.withResolvers<void>();
    const flush = store.flush.bind(store);
    vi.spyOn(store, 'flush').mockImplementation(async (...options) => {
      if (!(await stored())?.includes('"left"')) { // What the user wants is written, and not saved yet.
        isSaving.resolve();
        await maySave.promise;
      }
      return flush(...options);
    });
    let answered = false;
    const asking = ask().finally(() => { answered = true; });
    try {
      await isSaving.promise;
      await new Promise((resolve) => { setTimeout(resolve, 100); }); // An answer that doesn't wait for the save is out by now.
      expect(answered).toBe(false);
    } finally {
      maySave.resolve();
    }
    expect(await asking).toMatchObject({ delivered: 1 });

    // The node crashes: what is on disk now is all there is.
    const file = join(dataDir, 'store.nq');
    const onDisk = await readFile(file);
    const asked = await joinState(agent, graph, address);
    await agent.stop();
    await writeFile(file, onDisk);
    const { agent: restarted } = await startNode('Member', chain, { wallet, dataDir, ...saved });
    expect(await joinState(restarted, graph, address)).toEqual(asked);
    takesRequests(restarted);
    expect(await restarted.forwardAutomaticJoinRequest(graph, address, 'curator', unconditionally)).toEqual({ kind: 'sent' });
  }, 60_000);

  it.each(['asks again', 'does not ask again'] as const)('says it when it cannot store that the user wants the graph again, although the request went out, and the user %s', async (then) => {
    const { agent, address, wallet, dataDir, chain, saved, graph, store, subject, stored, takesRequests, ask } = await askedAndLeft();
    const insert = store.insert.bind(store);
    const failed = vi.fn();
    vi.spyOn(store, 'insert').mockImplementation(async (quads, ...rest) => {
      if (failed.mock.calls.length > 0 || !quads.some((quad) => quad.subject === subject)) return insert(quads, ...rest);
      failed();
      throw new Error('the disk is full');
    });
    expect(await ask()).toMatchObject({ delivered: 1, wishNotStored: expect.stringContaining('the disk is full') });
    expect(failed).toHaveBeenCalled();
    expect(await stored()).toEqual(['"left"']);
    const sent = (await storedJoinState(agent, graph, address))!;
    expect(sent).toMatchObject({ status: 'pending', origin: 'manual' });
    if (then === 'asks again') {
      const answer = await ask();
      expect(answer).toMatchObject({ delivered: 1 });
      expect(answer).not.toHaveProperty('wishNotStored');
      expect(await stored()).not.toEqual(['"left"']);
    }
    const { agent: restarted } = await restartNode({ agent, wallet, dataDir }, chain, saved);
    const { requestGeneration, origin } = (await joinState(restarted, graph, address))!;
    expect(origin).toBe('manual');
    if (then === 'does not ask again') expect(requestGeneration).toBe(sent.requestGeneration);
    // The node repeats it by itself only when it knows that the user wants the graph. The approval of it counts in any case.
    takesRequests(restarted);
    expect(await restarted.forwardAutomaticJoinRequest(graph, address, 'curator', unconditionally))
      .toEqual({ kind: then === 'asks again' ? 'sent' : 'left' });
    expect(await restarted.decideRequesterJoinRequest(graph, address, requestGeneration, 'approved', 'curator')).toMatchObject({ kind: 'approved' });
  }, 60_000);

  it('does not take an answer of the store that it cannot read for a graph that they never left', async () => {
    const chain = sharedChain();
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    await member.agent.leaveContextGraph(graph);
    const store = Reflect.get(member.agent, 'store') as TripleStore;
    const query = store.query.bind(store);
    const unreadable = vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => (
      sparql.includes(REQUESTER_JOIN_STATE_LAST_CLEAR) ? { type: 'boolean', value: true } : query(sparql, options)));
    const reason = 'what the user did last with their context graphs could not be read';
    const asks = () => member.agent.userAsksForGraph(graph, member.address).keep();
    expect(await asks()).toBe(reason);
    await expect(member.agent.readGraphWish(graph)).rejects.toThrow(reason);
    await expect(member.agent.clearContextGraphSubscriptions()).rejects.toThrow(reason);
    unreadable.mockRestore();
    // The leave is still there, by itself, and the next try replaces it.
    const stored = async () => {
      const result = await store.query(`SELECT ?since WHERE { GRAPH <${REQUESTER_JOIN_STATE_GRAPH}> {
        <${requesterJoinGraphSubject(member.agent.contextGraphWireId(graph))}> <${REQUESTER_JOIN_STATE_WANTED_SINCE}> ?since } }`);
      return result.type === 'bindings' ? result.bindings.map(({ since }) => since) : undefined;
    };
    expect(await stored()).toEqual(['"left"']);
    expect(await asks()).toBeUndefined();
    expect(await stored()).toEqual(['"never"']);
    member = await restartNode(member, chain, saved);
    expect((await member.agent.readGraphWish(graph)).hasLeft({ wantedSince: 'never' })).toBe(false);
  }, 60_000);

  it.each(['first', 'last'] as const)('counts a graph as left when the write of that stopped halfway, whichever value the store returns %s', async (place) => {
    const chain = sharedChain();
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    const { address } = member;
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const generation = `0x${'1'.repeat(64)}`;
    await member.agent.setRequesterJoinRequestPending(graph, address, generation, 'curator');
    member.agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
    await startAutomatic(member.agent, graph, address, generation, 'curator');
    await queuedWrites(member.agent);
    const store = Reflect.get(member.agent, 'store') as TripleStore & { deleteByPatternWithoutCount: TripleStore['deleteByPattern'] };
    const remove = store.deleteByPatternWithoutCount.bind(store);
    vi.spyOn(store, 'deleteByPatternWithoutCount').mockImplementation(async (pattern, ...rest) => {
      if (pattern.predicate === REQUESTER_JOIN_STATE_WANTED_SINCE) throw new Error('the disk is full');
      return remove(pattern, ...rest);
    });
    member.agent.unsubscribeFromContextGraph(graph);
    member = await restartNode(member, chain, saved);
    const restarted = Reflect.get(member.agent, 'store') as TripleStore;
    const query = restarted.query.bind(restarted);
    const read: string[][] = [];
    vi.spyOn(restarted, 'query').mockImplementation(async (...args) => {
      const result = await query(...args);
      if (!args[0].includes('?since') || result.type !== 'bindings') return result;
      const isLeft = ({ since }: Record<string, string>) => Number(since!.includes('left'));
      const bindings = [...result.bindings].sort((a, b) => (place === 'first' ? isLeft(b) - isLeft(a) : isLeft(a) - isLeft(b)));
      read.push(bindings.map(({ since }) => since!));
      return { ...result, bindings };
    });
    expect(await member.agent.decideRequesterJoinRequest(graph, address, generation, 'approved', 'curator')).toEqual({ kind: 'withdrawn' });
    expect(read[0]).toEqual(place === 'first' ? ['"left"', '"never"'] : ['"never"', '"left"']);
  }, 60_000);
});
