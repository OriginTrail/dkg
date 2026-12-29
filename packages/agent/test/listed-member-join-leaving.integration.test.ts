// SPDX-License-Identifier: Apache-2.0
/**
 * Whether the user has left a graph that they asked to join (#2862): what the node
 * goes by and what it stores of that, across restarts, when they clear all
 * subscriptions, and beside a write that is held up or stops halfway.
 */
import { mkdir, readFile, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { ContextGraphSubscribeOptions } from '../src/context-graph-subscription-writer.js';
import type { DKGAgent } from '../src/index.js';
import {
  requesterJoinGraphSubject, REQUESTER_JOIN_STATE_GRAPH, REQUESTER_JOIN_STATE_LAST_CLEAR, REQUESTER_JOIN_STATE_WANTED_SINCE,
} from '../src/requester-join-state-record.js';
import {
  encoded, joinState, messengerOf, savedRows, sharedChain, startAutomatic, startNode, stopNodesAfterEach, unconditionally,
} from './_helpers/listed-member-nodes.js';

stopNodesAfterEach();

/** Whether the user has left the graph since the request that is on record for it. */
const hasLeftSince = async (agent: DKGAgent, graph: string, address: string) => (
  (await agent.readGraphWish(graph)).hasLeft((await joinState(agent, graph, address))!)
);

/** Until the writes are done that wait in the lane of what the user did with a graph. */
const queuedWrites = (agent: DKGAgent) => agent.enqueueContextGraphSubscriptionPersistWrite(REQUESTER_JOIN_STATE_GRAPH, async () => {});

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

describe('a user who leaves a graph that they asked to join, or comes back to it', () => {
  it.each([
    ['has left it, also when the last request did not go out', 'withdrawn', 'this version'],
    ['only has it under another id now', 'approved', 'this version'],
    // What it stores of the graph itself is written later, and that can fail.
    ['wants it, by the record of the request alone', 'approved', 'this version, with the request alone'],
    // It kept no record of that, so nobody knows whether they did.
    ['may have left it', 'withdrawn', 'an earlier version'],
    ['still has it subscribed', 'approved', 'an earlier version'],
  ] as const)('goes after a restart by whether the user left the graph: a user who %s', async (_what, kind, sentBy) => {
    const chain = sharedChain();
    const saved = savedRows();
    const before = await startNode('Member', chain, saved);
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const generation = `0x${'1'.repeat(64)}`;
    await before.agent.setRequesterJoinRequestPending(graph, before.address, generation, 'curator');
    const isRestored = kind === 'approved' && sentBy === 'an earlier version';
    const onChainHash = ethers.id(graph); // A public graph, whose subscription a start restores.
    const publicGraph = isRestored && await chain.first.createOnChainContextGraph({ accessPolicy: 0, publishPolicy: 1, nameHash: onChainHash });
    before.agent.subscribeToContextGraph(graph, publicGraph
      ? { syncMode: 'always-on', onChainId: String(publicGraph.contextGraphId), onChainHash } : { syncMode: 'on-demand' });
    await startAutomatic(before.agent, graph, before.address, generation, 'curator');
    const last = await startAutomatic(before.agent, graph, before.address, generation, 'curator');
    if (last.kind !== 'started') throw new Error(last.kind);
    const sent = await joinState(before.agent, graph, before.address);
    expect(sent).toMatchObject({ status: 'pending', origin: 'manual-retry', wantedSince: 'never' });
    if (sentBy !== 'this version') {
      if (sentBy === 'an earlier version') await before.agent.writeRequesterJoinRequestState(graph, before.address, { ...sent!, wantedSince: undefined });
      // Nor is there anything of the subscription.
      await before.agent.enqueueContextGraphSubscriptionPersistWrite(REQUESTER_JOIN_STATE_GRAPH, async () => {
        await (Reflect.get(before.agent, 'store') as TripleStore).deleteByPattern({
          graph: REQUESTER_JOIN_STATE_GRAPH, subject: requesterJoinGraphSubject(before.agent.contextGraphWireId(graph)),
        });
      });
    } else if (kind === 'withdrawn') {
      before.agent.unsubscribeFromContextGraph(graph);
      // What was stored of the request comes back, and does not bring the graph back.
      expect(await before.agent.restoreRequesterJoinStateAfterFailedForward(graph, before.address, generation, last.previous)).toBe(true);
    } else {
      before.agent.endContextGraphSubscription(graph, { persist: false, supersededBy: 'another-id' });
    }
    await before.agent.stop();
    const after = await startNode('Member', chain, { wallet: before.wallet, dataDir: before.dataDir, ...saved });
    expect(after.agent.subscribedContextGraphs.get(graph)?.subscribed === true).toBe(isRestored);
    const kept = await joinState(after.agent, graph, after.address);
    expect(kept).toMatchObject({ status: 'pending', origin: 'manual-retry' });
    expect(kept!.wantedSince).toBe(sentBy === 'an earlier version' ? undefined : 'never');
    const approve = () => after.agent.decideRequesterJoinRequest(graph, after.address, generation, 'approved', 'curator');
    expect(await approve()).toMatchObject({ kind, ...(kind === 'approved' && { subscription: { syncMode: 'always-on' } }) });
    if (kind === 'approved') return;
    // Once they subscribe it again it is for good, as the request by hand asked for.
    after.agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
    expect(await hasLeftSince(after.agent, graph, after.address)).toBe(false);
    expect(await approve()).toMatchObject({ kind: 'approved', subscription: { syncMode: 'always-on' } });
  }, 60_000);

  it('stores whether the user left a graph or wants it, and counts it also when it cannot be stored', async () => {
    const { agent, address } = await startNode('Member', sharedChain());
    const [none, asked, byHash] = [1, 2, 3].map(() => `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`) as [string, string, string];
    const store = Reflect.get(agent, 'store') as TripleStore;
    const stored = async (graph: string) => {
      await agent.enqueueContextGraphSubscriptionPersistWrite(REQUESTER_JOIN_STATE_GRAPH, async () => {}); // What is queued.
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

  it.each<[string, 'subscribeToContextGraph' | 'startContextGraphSubscription', ContextGraphSubscribeOptions | undefined, number, number]>([
    ['the user', 'subscribeToContextGraph', undefined, 1, 1],
    ['the user, until the next start', 'subscribeToContextGraph', { persist: false }, 1, 1],
    ['the user, without a sign of use', 'subscribeToContextGraph', { activity: false }, 0, 1],
    ['the node', 'startContextGraphSubscription', undefined, 1, 0],
  ])('tells apart that a graph is in use and that its user wants it: subscribed by %s', async (_who, subscribe, options, used, wanted) => {
    const { agent } = await startNode('Member', sharedChain());
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const activity = vi.spyOn(Reflect.get(agent, 'recentSharedMemoryPulls') as { noteActivity(id: string): void }, 'noteActivity');
    const user = vi.spyOn(agent, 'noteUserGraphChange');
    expect(agent[subscribe](graph, options)).toMatchObject({ subscribed: true });
    expect(activity.mock.calls).toEqual(Array.from({ length: used }, () => [graph]));
    expect(user.mock.calls).toEqual(Array.from({ length: wanted }, () => [graph, 'subscribed']));
    const end = vi.spyOn(agent, 'endContextGraphSubscription');
    agent.unsubscribeFromContextGraph(graph, { persist: false });
    expect([end.mock.calls, user.mock.lastCall]).toEqual([[[graph, { persist: false }]], [graph, 'left']]);
  }, 60_000);

  it.each([
    ['not by what the node did with it since', 'the node'], ['also when they came back to it by the hash of its name', 'the user'],
    ['also when they then left it by that hash', 'the user, who leaves again'],
  ] as const)('goes by what the user did last with a graph, across restarts, %s', async (_what, by) => {
    const chain = sharedChain();
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    await member.agent.setRequesterJoinRequestPending(graph, member.address, `0x${'1'.repeat(64)}`, 'curator');
    const isSubscribed = () => member.agent.subscribedContextGraphs.get(graph)?.subscribed === true;
    const restart = async () => {
      await member.agent.stop();
      member = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
    };
    const hasLeft = async () => (await member.agent.readGraphWish(graph)).hasLeft({ wantedSince: 'never' });
    const expectLeft = async (left: boolean) => {
      expect(await hasLeft()).toBe(left);
      await restart();
      expect(await hasLeft()).toBe(left);
    };
    member.agent.subscribeToContextGraph(graph);
    member.agent.unsubscribeFromContextGraph(graph);
    await expectLeft(true);
    // The node restores a subscription by the hash of the name. Once it finds the name, it moves the subscription to it.
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(graph)).toLowerCase();
    const created = await chain.first.createOnChainContextGraph({ accessPolicy: 0, publishPolicy: 1, nameHash });
    const onChainId = String(created.contextGraphId);
    expect(member.agent.stageOnChainContextGraphBindingFromNameHash(nameHash, onChainId)).toBe(nameHash);
    if (by === 'the node') member.agent.startContextGraphSubscription(nameHash, { syncMode: 'always-on' });
    else member.agent.subscribeToContextGraph(nameHash, { syncMode: 'always-on' });
    await expectLeft(by === 'the node');
    expect(member.agent.contextGraphNamePlaceholder(nameHash)?.subscription).toMatchObject({ subscribed: true, onChainId });
    if (by === 'the user, who leaves again') {
      member.agent.unsubscribeFromContextGraph(nameHash);
      await expectLeft(true);
      return;
    }
    expect(await member.agent.adoptVerifiedContextGraphCleartext({ nameHash, onChainId }, graph, 'local-store')).toBe(true);
    expect(isSubscribed()).toBe(true);
    await expectLeft(by === 'the node');
    expect(isSubscribed()).toBe(true);
    member.agent.subscribeToContextGraph(graph);
    await expectLeft(false);
    member.agent.unsubscribeFromContextGraph(graph);
    await expectLeft(true);
  }, 120_000);

  it('counts every graph as left when the user clears all subscriptions, and stores that', async () => {
    const chain = sharedChain();
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    const { address } = member;
    const restart = async () => {
      await member.agent.stop();
      member = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
    };
    const graphs = [1, 2, 3, 4, 5].map(() => `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`) as [string, string, string, string, string];
    const [active, dormant, ended, back, byHand] = graphs;
    const generation = `0x${'1'.repeat(64)}`;
    for (const graph of graphs) {
      await member.agent.setRequesterJoinRequestPending(graph, address, generation, 'curator');
      if (graph === byHand) continue;
      // The node only sends a request again for a subscription.
      member.agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
      await startAutomatic(member.agent, graph, address, generation, 'curator');
    }
    const left = () => Promise.all([active, dormant, ended, back].map((graph) => hasLeftSince(member.agent, graph, address)));
    // A restart ends the on-demand subscriptions, which doesn't say that the user left.
    await restart();
    for (const graph of graphs) expect(member.agent.subscribedContextGraphs.get(graph)?.subscribed === true).toBe(false);
    expect(await left()).toEqual([false, false, false, false]);
    member.agent.subscribeToContextGraph(active, { syncMode: 'on-demand' });
    const sending = await startAutomatic(member.agent, active, address, generation, 'curator');
    if (sending.kind !== 'started') throw new Error(sending.kind);
    // As a row beyond the limit of what a start activates: it is stored, and not subscribed.
    saved.subscriptions.set(dormant, {
      id: dormant, subscribed: true, synced: false, sharedMemorySynced: false, metaSynced: false, syncScoped: true,
    });
    await member.agent.clearContextGraphSubscriptions();
    for (const graph of [active, dormant]) expect(saved.subscriptions.has(graph)).toBe(false);
    expect(await left()).toEqual([true, true, true, true]);
    // The user comes back to one, right after the clear, and the node doesn't send its request again.
    member.agent.subscribeToContextGraph(back, { syncMode: 'on-demand' });
    // The one that the node was sending does not go out, and what was stored of it comes back, from before the clear.
    expect(await member.agent.restoreRequesterJoinStateAfterFailedForward(active, address, generation, sending.previous)).toBe(true);
    // The state of a request is written again, from what the node remembers of it.
    expect(await member.agent.decideRequesterJoinRequest(ended, address, generation, 'rejected', 'curator')).toMatchObject({ kind: 'rejected' });
    expect(await member.agent.restoreRequesterJoinDecisionAfterFailedApply(ended, address, generation, 'rejected')).toBe(true);

    await restart();
    expect(member.agent.subscribedContextGraphs.get(back)?.subscribed === true).toBe(false);
    expect(await left()).toEqual([true, true, true, false]);
    const approve = (graph: string) => member.agent.decideRequesterJoinRequest(graph, address, generation, 'approved', 'curator');
    for (const graph of [active, dormant, ended]) expect(await approve(graph)).toEqual({ kind: 'withdrawn' });
    // Neither does a subscription that the node starts by itself bring them back, and it doesn't send their request again for one.
    for (const graph of [active, dormant, ended, byHand]) {
      expect(member.agent.startContextGraphSubscription(graph, { syncMode: 'always-on' })).toMatchObject({ subscribed: true });
      expect(await startAutomatic(member.agent, graph, address, generation, 'curator')).toEqual({ kind: 'left' });
      if (graph !== byHand) expect(await approve(graph)).toEqual({ kind: 'withdrawn' });
    }
    expect(await approve(back)).toMatchObject({ kind: 'approved', subscription: { syncMode: 'always-on' } });
    // Nobody but the user sent this one, and its approval always stands.
    expect(await approve(byHand)).toMatchObject({ kind: 'approved' });
    // Another clear counts for a graph that they had come back to, and is stored in place of the one before.
    await member.agent.clearContextGraphSubscriptions();
    const clears = await (Reflect.get(member.agent, 'store') as TripleStore).query(
      `SELECT ?id WHERE { GRAPH <${REQUESTER_JOIN_STATE_GRAPH}> { ?all <${REQUESTER_JOIN_STATE_LAST_CLEAR}> ?id } }`,
    );
    expect(clears.type === 'bindings' && clears.bindings).toHaveLength(1);
    await restart();
    expect(await left()).toEqual([true, true, true, true]);
  }, 90_000);

  it.each([
    ['has not reached the store', 'and stands', false, false], ['has not reached the store', 'and is taken back', false, true],
    ['is in the store', 'and stands', true, false], ['is in the store', 'and is taken back', true, true],
  ] as const)('counts a graph as left when the user clears all subscriptions beside an approval that %s yet, %s', async (_where, _then, isStored, isTakenBack) => {
    const chain = sharedChain();
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    const { address } = member;
    const [graph, back] = [1, 2].map(() => `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`) as [string, string];
    const generation = `0x${'1'.repeat(64)}`;
    const restart = async () => {
      await member.agent.stop();
      member = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
    };
    const approve = () => member.agent.decideRequesterJoinRequest(graph, address, generation, 'approved', 'curator');
    for (const id of [graph, back]) await member.agent.setRequesterJoinRequestPending(id, address, generation, 'curator');
    member.agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
    await startAutomatic(member.agent, graph, address, generation, 'curator');
    await restart(); // Its subscription has ended, so the clear doesn't find the graph.
    const store = Reflect.get(member.agent, 'store') as TripleStore & Required<Pick<TripleStore, 'update'>>;
    const update = store.update.bind(store);
    let release!: () => void;
    const cleared = new Promise<void>((resolve) => { release = resolve; });
    const held = vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
      if (isStored) await update(...args);
      await cleared;
      if (!isStored) await update(...args);
    });

    const deciding = approve();
    await vi.waitFor(() => expect(held).toHaveBeenCalled());
    expect(held.mock.calls[0]![0]).toContain(`<${REQUESTER_JOIN_STATE_WANTED_SINCE}> "never"`);
    await member.agent.clearContextGraphSubscriptions();
    // The user subscribes another graph after that, and the node sends its request again.
    member.agent.subscribeToContextGraph(back, { syncMode: 'on-demand' });
    await startAutomatic(member.agent, back, address, generation, 'curator');
    release();

    expect(await deciding).toMatchObject({ kind: 'approved' });
    if (isTakenBack) {
      expect(await member.agent.restoreRequesterJoinDecisionAfterFailedApply(graph, address, generation, 'approved')).toBe(true);
    }
    await restart();
    expect(await hasLeftSince(member.agent, back, address)).toBe(false);
    expect(await joinState(member.agent, graph, address)).toMatchObject({ status: isTakenBack ? 'pending' : 'approved' });
    expect(await approve()).toEqual({ kind: 'withdrawn' });
  }, 60_000);

  it.each([
    ['stays', 'approved'], ['leaves it again', 'withdrawn'],
  ] as const)('goes by what the user did last when they clear all subscriptions beside a write of the request, subscribe its graph again, and %s', async (_then, kind) => {
    const chain = sharedChain();
    const saved = savedRows();
    const member = await startNode('Member', chain, saved);
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const generation = `0x${'1'.repeat(64)}`;
    await member.agent.setRequesterJoinRequestPending(graph, member.address, generation, 'curator');
    member.agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
    await startAutomatic(member.agent, graph, member.address, generation, 'curator');
    const store = Reflect.get(member.agent, 'store') as TripleStore & Required<Pick<TripleStore, 'update'>>;
    const update = store.update.bind(store);
    let release!: () => void;
    const held = vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { release = resolve; });
      await update(...args);
    });

    const sending = startAutomatic(member.agent, graph, member.address, generation, 'curator');
    await vi.waitFor(() => expect(held).toHaveBeenCalled());
    await member.agent.clearContextGraphSubscriptions();
    member.agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
    if (kind === 'withdrawn') member.agent.unsubscribeFromContextGraph(graph);
    release();
    expect(await sending).toMatchObject({ kind: 'started' });

    const expectApproval = async (agent: DKGAgent) => {
      expect(await hasLeftSince(agent, graph, member.address)).toBe(kind === 'withdrawn');
      expect(await agent.decideRequesterJoinRequest(graph, member.address, generation, 'approved', 'curator')).toMatchObject({ kind });
    };
    if (kind === 'withdrawn') await expectApproval(member.agent);
    await member.agent.stop();
    const after = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
    await expectApproval(after.agent);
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
    await member.agent.stop();
    member = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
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
    await agent.stop();
    ({ agent } = await startNode('Member', chain, { wallet, dataDir, ...saved }));
    expect(await startAutomatic(agent, graph, address, requestGeneration, 'curator')).toMatchObject({ kind: 'started' });
    expect(await agent.decideRequesterJoinRequest(graph, address, requestGeneration, 'approved', 'curator')).toMatchObject({ kind: 'approved' });
  }, 60_000);

  it.each([
    ['is refused', 'unsubscribes'], ['is refused', 'clears all'], ['is refused', 'unsubscribes, and restarts the node'],
    ['is refused', 'stays'], ['is refused', 'stays, and restarts the node'],
    ['can\'t be sent', 'unsubscribes'], ['can\'t be put on record', 'unsubscribes'],
  ] as const)('takes back that the user wants the graph when their new request %s: a user who %s', async (outcome, does) => {
    const chain = sharedChain();
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    const { address } = member;
    const restart = async () => {
      await member.agent.stop();
      member = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
    };
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const generation = `0x${'1'.repeat(64)}`;
    await member.agent.setRequesterJoinRequestPending(graph, address, generation, 'curator');
    member.agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
    await startAutomatic(member.agent, graph, address, generation, 'curator');
    if (does.startsWith('unsubscribes')) member.agent.unsubscribeFromContextGraph(graph);
    if (does === 'clears all') await member.agent.clearContextGraphSubscriptions();
    if (does.endsWith('restarts the node')) await restart();
    const before = (await joinState(member.agent, graph, address))!;
    expect(before).toMatchObject({ status: 'pending', origin: 'manual-retry' });
    const left = !does.startsWith('stays');
    expect(await hasLeftSince(member.agent, graph, address)).toBe(left);

    const asked = vi.fn();
    const outOfOrder = new Error('out of order');
    vi.spyOn(messengerOf(member.agent), 'sendReliable').mockImplementationOnce(async () => {
      asked(await joinState(member.agent, graph, address));
      if (outcome === 'can\'t be sent') throw outOfOrder;
      return { delivered: true, response: encoded({ ok: false, error: 'unknown graph' }) };
    });
    if (outcome === 'can\'t be put on record') vi.spyOn(member.agent, 'setRequesterJoinRequestPending').mockRejectedValueOnce(outOfOrder);
    const asking = member.agent.forwardJoinRequest(graph, await member.agent.signJoinRequest(graph, address), undefined, 'curator');
    if (outcome === 'can\'t be put on record') await expect(asking).rejects.toBe(outOfOrder);
    else expect(await asking).toMatchObject({ delivered: 0, errors: [expect.any(String)] });
    // While it was on its way it said that the user wants the graph, whatever they did before.
    expect(asked.mock.calls).toEqual(outcome === 'can\'t be put on record' ? []
      : [[expect.objectContaining({ origin: 'manual', wantedSince: does === 'clears all' ? expect.not.stringMatching(/^(left|never)$/u) : 'never' })]]);

    const approve = () => member.agent.decideRequesterJoinRequest(graph, address, generation, 'approved', 'curator');
    for (const again of [false, true]) {
      if (again) await restart();
      expect(await joinState(member.agent, graph, address)).toEqual(before);
      expect(await hasLeftSince(member.agent, graph, address)).toBe(left);
      if (left) expect(await approve()).toEqual({ kind: 'withdrawn' });
    }
    if (left) member.agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
    expect(await approve()).toMatchObject({ kind: 'approved' });
  }, 90_000);

  it.each(['unsubscribes', 'clears all'] as const)(
    'does not bring an older request back while a new one for another agent is on its way: a user who %s', async (does) => {
      const { agent, address } = await startNode('Member', sharedChain());
      const { agentAddress: second } = await agent.registerAgent('second', { framework: 'test' });
      const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
      const generation = `0x${'1'.repeat(64)}`;
      await agent.setRequesterJoinRequestPending(graph, address, generation, 'curator');
      agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
      await startAutomatic(agent, graph, address, generation, 'curator');
      if (does === 'clears all') await agent.clearContextGraphSubscriptions();
      else agent.unsubscribeFromContextGraph(graph);
      const approveOlder = () => agent.decideRequesterJoinRequest(graph, address, generation, 'approved', 'curator');
      const ask = async () => agent.forwardJoinRequest(graph, await agent.signJoinRequest(graph, second), undefined, 'curator');

      const older = vi.fn();
      const record = agent.setRequesterJoinRequestPending.bind(agent);
      vi.spyOn(agent, 'setRequesterJoinRequestPending').mockImplementationOnce(async (...args) => {
        older(await approveOlder());
        return record(...args);
      });
      const send = vi.spyOn(messengerOf(agent), 'sendReliable').mockImplementationOnce(async () => {
        older(await approveOlder());
        return { delivered: true, response: encoded({ ok: false, error: 'unknown graph' }) };
      });
      expect(await ask()).toMatchObject({ delivered: 0, refusal: 'unknown graph' });
      older(await approveOlder());
      expect(older.mock.calls).toEqual([1, 2, 3].map(() => [{ kind: 'withdrawn' }]));

      // The approval of the new one counts, also before the answer to it.
      const own = vi.fn();
      send.mockImplementationOnce(async () => {
        const { requestGeneration } = (await joinState(agent, graph, second))!;
        own(await agent.decideRequesterJoinRequest(graph, second, requestGeneration, 'approved', 'curator'));
        return { delivered: true, response: encoded({ ok: true }) };
      });
      expect(await ask()).toMatchObject({ delivered: 1 });
      expect(own.mock.calls).toEqual([[expect.objectContaining({ kind: 'approved', subscription: expect.objectContaining({ syncMode: 'always-on' }) })]]);
      expect(await hasLeftSince(agent, graph, address)).toBe(false);
    }, 60_000);

  it.each([
    ['is rejected', 'unsubscribes', 'withdrawn'], ['is rejected', 'clears all', 'withdrawn'],
    ['was rejected by a notice before that', 'unsubscribes', 'withdrawn'], ['was rejected by a notice before that', 'clears all', 'withdrawn'],
    ['was approved by a notice before that', 'unsubscribes', 'approved'],
  ] as const)('goes by the decision on a new request for another agent, when the answer says that it %s: a user who %s', async (decision, does, kind) => {
    const chain = sharedChain();
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    const { address } = member;
    const { agentAddress: second } = await member.agent.registerAgent('second', { framework: 'test' });
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const generation = `0x${'1'.repeat(64)}`;
    await member.agent.setRequesterJoinRequestPending(graph, address, generation, 'curator');
    member.agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
    await startAutomatic(member.agent, graph, address, generation, 'curator');
    if (does === 'clears all') await member.agent.clearContextGraphSubscriptions();
    else member.agent.unsubscribeFromContextGraph(graph);

    vi.spyOn(messengerOf(member.agent), 'sendReliable').mockImplementationOnce(async () => {
      const { requestGeneration } = (await joinState(member.agent, graph, second))!;
      if (decision === 'is rejected') {
        return { delivered: true, response: encoded({ ok: false, error: 'rejected before', rejectedGeneration: requestGeneration }) };
      }
      const status = kind === 'approved' ? 'approved' : 'rejected';
      expect(await member.agent.decideRequesterJoinRequest(graph, second, requestGeneration, status, 'curator')).toMatchObject({ kind: status });
      return { delivered: true, response: encoded({ ok: false, error: 'not open' }) };
    });
    await member.agent.forwardJoinRequest(graph, await member.agent.signJoinRequest(graph, second), undefined, 'curator');
    expect(await joinState(member.agent, graph, second)).toMatchObject({ status: kind === 'approved' ? 'approved' : 'rejected' });

    for (const isRestarted of [false, true]) {
      if (isRestarted) {
        await member.agent.stop();
        member = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
      }
      expect(await hasLeftSince(member.agent, graph, address)).toBe(kind === 'withdrawn');
      expect(await member.agent.decideRequesterJoinRequest(graph, address, generation, 'approved', 'curator')).toMatchObject({ kind });
      if (kind === 'approved') {
        expect(await member.agent.restoreRequesterJoinDecisionAfterFailedApply(graph, address, generation, 'approved')).toBe(true);
      }
    }
  }, 90_000);

  it('counts a request by hand for itself alone until it went out, and ends that with whatever the user does next', async () => {
    const { agent } = await startNode('Member', sharedChain());
    const graph = 'a-public-graph';
    const left = () => agent.knownGraphLeft(graph);
    const ask = (id = graph) => agent.userAsksForGraph(id);
    const leave = () => agent.unsubscribeFromContextGraph(graph);
    const refused = ask();
    expect([refused.isWanted(), left()]).toEqual([true, undefined]);
    refused.takeBack();
    refused.keep();
    expect([refused.isWanted(), left()]).toEqual([false, undefined]);
    leave();
    // Two at once, also by the hash of its name. The end of one says nothing about the other.
    const [first, sent] = [ask(), ask(agent.contextGraphWireId(graph))];
    first.takeBack();
    expect([first.isWanted(), sent.isWanted(), left()]).toEqual([false, true, true]);
    sent.keep();
    expect([sent.isWanted(), left()]).toEqual([false, false]);
    const subscribe = () => { agent.subscribeToContextGraph(graph); };
    const clear = () => agent.clearContextGraphSubscriptions();
    for (const [change, isLeft] of [
      [leave, true], [leave, true], [subscribe, false], [subscribe, false], [clear, true], [clear, true],
    ] as const) {
      const request = ask();
      await change();
      expect(request.isWanted()).toBe(false);
      request.keep();
      expect(left()).toBe(isLeft);
      expect(ask().isWanted()).toBe(true);
    }
    const none = ask('\ud800'); // Not valid UTF-16, so it names no graph.
    expect(none.isWanted()).toBe(false);
    await expect(none.keep()).resolves.toBeUndefined();
    expect(() => none.takeBack()).not.toThrow();
  }, 60_000);

  it('never sends a request again for a graph whose name has no wallet, so the approval of the user\'s own counts as before', async () => {
    const chain = sharedChain();
    const saved = savedRows();
    let { agent, address, wallet, dataDir } = await startNode('Member', chain, saved);
    const [plain, foreign] = ['team-notes', `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`] as const;
    vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValueOnce({ delivered: false, error: 'out of reach' });
    expect(await agent.forwardJoinRequest(plain, await agent.signJoinRequest(plain, address), undefined, 'curator')).toMatchObject({ queued: true });
    const looked = vi.spyOn(agent, 'resolveMemberListing');
    for (const graph of [plain, foreign]) agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
    await vi.waitFor(() => expect(looked).toHaveBeenCalled(), { timeout: 20_000 });
    expect(new Set(looked.mock.calls.map(([graph]) => graph))).toEqual(new Set([foreign]));
    agent.unsubscribeFromContextGraph(plain);
    await agent.stop();
    ({ agent } = await startNode('Member', chain, { wallet, dataDir, ...saved }));
    const { requestGeneration, origin } = (await joinState(agent, plain, address))!;
    expect(origin).toBe('manual');
    expect(await agent.decideRequesterJoinRequest(plain, address, requestGeneration, 'approved', 'curator'))
      .toMatchObject({ kind: 'approved', subscription: { syncMode: 'always-on' } });
  }, 60_000);

  it('stores that the user left a graph whose curator has joined this node since their request went out again', async () => {
    const chain = sharedChain();
    const saved = savedRows();
    let { agent, address, wallet, dataDir } = await startNode('Member', chain, saved);
    const curator = ethers.Wallet.createRandom();
    const graph = `${curator.address.toLowerCase()}/foreign`;
    vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValue({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
    await agent.forwardJoinRequest(graph, await agent.signJoinRequest(graph, address), undefined, 'curator');
    agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
    expect(await agent.forwardAutomaticJoinRequest(graph, address, 'curator', unconditionally)).toEqual({ kind: 'sent' });
    await agent.registerAgent('the curator', { publicKey: curator.signingKey.publicKey });
    agent.unsubscribeFromContextGraph(graph);
    await agent.stop();
    ({ agent } = await startNode('Member', chain, { wallet, dataDir, ...saved }));
    const { requestGeneration, origin } = (await joinState(agent, graph, address))!;
    expect(origin).toBe('manual-retry');
    expect(await agent.decideRequesterJoinRequest(graph, address, requestGeneration, 'approved', 'curator')).toEqual({ kind: 'withdrawn' });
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
    await agent.enqueueContextGraphSubscriptionPersistWrite(REQUESTER_JOIN_STATE_GRAPH, async () => {});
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
    await agent.stop();

    ({ agent } = await startNode('Member', chain, { wallet, dataDir, ...saved }));
    expect(loaded()).toContain(second);
    const { requestGeneration, origin } = (await joinState(agent, graph, second))!;
    expect(origin).toBe('manual-retry');
    expect(await agent.decideRequesterJoinRequest(graph, second, requestGeneration, 'approved', 'curator')).toMatchObject(outcome);
  }, 60_000);

  it('has stored that the user wants the graph again when it says that their new request went out', async () => {
    const chain = sharedChain();
    const saved = savedRows();
    let { agent, address, wallet, dataDir } = await startNode('Member', chain, saved);
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const store = Reflect.get(agent, 'store') as TripleStore;
    const subject = requesterJoinGraphSubject(agent.contextGraphWireId(graph));
    const stored = async () => {
      const result = await store.query(`SELECT ?left WHERE { GRAPH <${REQUESTER_JOIN_STATE_GRAPH}> { <${subject}> ?p ?left } }`);
      return result.type === 'bindings' ? result.bindings.map(({ left }) => left) : undefined;
    };
    vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValue({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
    const ask = async () => agent.forwardJoinRequest(graph, await agent.signJoinRequest(graph, address), undefined, 'curator');
    const leave = async () => {
      agent.unsubscribeFromContextGraph(graph);
      await vi.waitFor(async () => expect(await stored()).toEqual(['"left"']));
    };
    /** The write of what the user wants, and nothing else, does this first. */
    const beforeWrite = (first: () => Promise<void>) => {
      const insert = store.insert.bind(store);
      const spy = vi.spyOn(store, 'insert').mockImplementation(async (quads, ...rest) => {
        if (quads.some((quad) => quad.subject === subject)) {
          spy.mockRestore();
          await first();
        }
        return insert(quads, ...rest);
      });
    };
    await ask();
    await leave();
    const isWriting = Promise.withResolvers<void>();
    const mayWrite = Promise.withResolvers<void>();
    beforeWrite(() => { isWriting.resolve(); return mayWrite.promise; });
    let answered = false;
    const asking = ask().finally(() => { answered = true; });
    try {
      await isWriting.promise;
      await new Promise((resolve) => { setTimeout(resolve, 100); }); // An answer that doesn't wait for the write is out by now.
      expect(answered).toBe(false);
      expect(await stored()).toEqual(['"left"']);
    } finally {
      mayWrite.resolve();
    }
    expect(await asking).toMatchObject({ delivered: 1 });
    expect(await stored()).toEqual(['"never"']);

    // Not a failed request when that can't be stored. The approval of the user's own still counts after a restart.
    await leave();
    beforeWrite(async () => { throw new Error('the disk is full'); });
    expect(await ask()).toMatchObject({ delivered: 1 });
    expect(await stored()).toEqual(['"left"']);
    await agent.stop();
    ({ agent } = await startNode('Member', chain, { wallet, dataDir, ...saved }));
    const { requestGeneration, origin } = (await joinState(agent, graph, address))!;
    expect(origin).toBe('manual');
    expect(await agent.decideRequesterJoinRequest(graph, address, requestGeneration, 'approved', 'curator')).toMatchObject({ kind: 'approved' });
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
    await member.agent.enqueueContextGraphSubscriptionPersistWrite(REQUESTER_JOIN_STATE_GRAPH, async () => {}); // What is queued.
    const store = Reflect.get(member.agent, 'store') as TripleStore & { deleteByPatternWithoutCount: TripleStore['deleteByPattern'] };
    const remove = store.deleteByPatternWithoutCount.bind(store);
    vi.spyOn(store, 'deleteByPatternWithoutCount').mockImplementation(async (pattern, ...rest) => {
      if (pattern.predicate === REQUESTER_JOIN_STATE_WANTED_SINCE) throw new Error('the disk is full');
      return remove(pattern, ...rest);
    });
    member.agent.unsubscribeFromContextGraph(graph);
    await member.agent.stop();
    member = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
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

  /** What the user does, once the request that they made by hand is on record and the node has sent it again. */
  type Step = 'leave' | 'clear all' | 'subscribe' | 'subscribe by hash' | 'ask by hand' | 'invite without curator';
  interface Scenario {
    readonly does: string;
    readonly steps: readonly Step[];
    /** Whether the approval counts, or `not asked` when the node has not sent the request again. */
    readonly ends: 'approved' | 'withdrawn' | 'not asked';
    /** After the first step the store takes requests, but nothing of what the user wants with a graph, until the node restarts. */
    readonly storesRequestAlone?: true;
    /** The request is one of an earlier version, which stored nothing of what the user wants. */
    readonly isOfEarlierVersion?: true;
    /**
     * What the user does right before their first request by hand goes on record, and then while that is being written.
     * They have not subscribed the graph before.
     */
    readonly beforeRecord?: readonly Step[];
    readonly whileWritten?: readonly Step[];
  }
  const scenarios: readonly Scenario[] = [
    { does: 'leaves it', steps: ['leave'], ends: 'withdrawn' },
    { does: 'clears all subscriptions', steps: ['clear all'], ends: 'withdrawn' },
    { does: 'leaves it, and subscribes it again', steps: ['leave', 'subscribe'], ends: 'approved' },
    { does: 'leaves it, and asks for it by hand again', steps: ['leave', 'ask by hand'], ends: 'approved' },
    { does: 'clears all subscriptions, and asks for it by hand again', steps: ['clear all', 'ask by hand'], ends: 'approved' },
    // The request names the clear that it came after. It names no leave, so it is not sent again, and its approval counts.
    {
      does: 'leaves it, and asks for it by hand again, of which only the request is stored',
      steps: ['leave', 'ask by hand'], storesRequestAlone: true, ends: 'not asked',
    },
    {
      does: 'clears all subscriptions, and asks for it by hand again, of which only the request is stored',
      steps: ['clear all', 'ask by hand'], storesRequestAlone: true, ends: 'approved',
    },
    {
      does: 'leaves it, and tries an invite that does not name the curator',
      steps: ['leave', 'invite without curator'], ends: 'withdrawn',
    },
    {
      does: 'clears all subscriptions, and tries an invite that does not name the curator',
      steps: ['clear all', 'invite without curator'], ends: 'withdrawn',
    },
    {
      does: 'clears all subscriptions, and comes back to it by the hash of its name',
      steps: ['clear all', 'subscribe by hash'], ends: 'approved',
    },
    {
      does: 'clears all subscriptions, with a request of an earlier version',
      steps: ['clear all'], isOfEarlierVersion: true, ends: 'withdrawn',
    },
    { does: 'leaves it, right before a request by hand goes on record', steps: [], beforeRecord: ['leave'], ends: 'not asked' },
    { does: 'leaves it, while a request by hand is being written', steps: [], whileWritten: ['leave'], ends: 'not asked' },
    {
      does: 'leaves it, right before a request by hand goes on record, and subscribes it while that is being written',
      steps: [], beforeRecord: ['leave'], whileWritten: ['subscribe'], ends: 'approved',
    },
    {
      does: 'clears all subscriptions and subscribes it, while a request by hand is being written',
      steps: [], whileWritten: ['clear all', 'subscribe'], ends: 'approved',
    },
  ];

  it.each(scenarios)('does not take a subscription that the node starts for the choice of a user who $does', async ({
    steps, ends, storesRequestAlone = false, isOfEarlierVersion = false, beforeRecord = [], whileWritten = [],
  }) => {
    const chain = sharedChain();
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    const { address } = member;
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const askByHand = async (agent: DKGAgent) => {
      vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValueOnce({ delivered: false, error: 'out of reach' });
      return agent.forwardJoinRequest(graph, await agent.signJoinRequest(graph, address), undefined, 'curator', { reRequest: true });
    };
    const isStoring = () => member.agent.enqueueContextGraphSubscriptionPersistWrite(REQUESTER_JOIN_STATE_GRAPH, async () => {});
    const send = async () => startAutomatic(
      member.agent, graph, address, (await joinState(member.agent, graph, address))!.requestGeneration, 'curator',
    );
    const step: Record<Step, () => unknown> = {
      'leave': () => member.agent.unsubscribeFromContextGraph(graph),
      'clear all': () => member.agent.clearContextGraphSubscriptions(),
      'subscribe': () => member.agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' }),
      'subscribe by hash': () => member.agent.subscribeToContextGraph(member.agent.contextGraphWireId(graph), { syncMode: 'on-demand' }),
      'ask by hand': async () => expect(await askByHand(member.agent)).toMatchObject({ queued: true }),
      'invite without curator': async () => {
        await expect(member.agent.forwardJoinRequest(graph, await member.agent.signJoinRequest(graph, address), undefined, ''))
          .rejects.toThrow('requires curatorPeerId');
      },
    };
    const actsMeanwhile = beforeRecord.length + whileWritten.length > 0;
    if (actsMeanwhile) {
      const act = async (names: readonly Step[]) => {
        for (const name of names) await step[name]();
        await isStoring(); // What there is to store.
      };
      const record = member.agent.setRequesterJoinRequestPending.bind(member.agent);
      vi.spyOn(member.agent, 'setRequesterJoinRequestPending').mockImplementationOnce(async (...args) => {
        await act(beforeRecord);
        return record(...args);
      });
      const write = member.agent.writeRequesterJoinRequestState.bind(member.agent);
      vi.spyOn(member.agent, 'writeRequesterJoinRequestState').mockImplementationOnce(async (...args) => {
        await act(whileWritten);
        return write(...args);
      });
    }
    expect(await askByHand(member.agent)).toMatchObject({ queued: true });
    // What it says itself is from before the write.
    expect(await joinState(member.agent, graph, address)).toMatchObject({ wantedSince: beforeRecord.includes('leave') ? 'left' : 'never' });
    if (!actsMeanwhile) {
      await step.subscribe();
      expect(await send()).toMatchObject({ kind: 'started' });
    }
    if (isOfEarlierVersion) {
      await isStoring();
      await (Reflect.get(member.agent, 'store') as TripleStore).deleteByPattern({
        graph: REQUESTER_JOIN_STATE_GRAPH, subject: requesterJoinGraphSubject(member.agent.contextGraphWireId(graph)),
      });
      const state = (await joinState(member.agent, graph, address))!;
      await member.agent.writeRequesterJoinRequestState(graph, address, { ...state, wantedSince: undefined });
    }
    for (const [index, name] of steps.entries()) {
      if (index === 1 && storesRequestAlone) {
        await isStoring();
        const store = Reflect.get(member.agent, 'store') as TripleStore;
        const insert = store.insert.bind(store);
        const ofGraph = requesterJoinGraphSubject(member.agent.contextGraphWireId(graph));
        const refused = vi.fn();
        vi.spyOn(store, 'insert').mockImplementation(async (quads, ...rest) => {
          if (!quads.some(({ subject }) => subject === ofGraph)) return insert(quads, ...rest);
          refused();
          throw new Error('the disk is full');
        });
        await step[name]();
        await isStoring();
        expect(refused).toHaveBeenCalledOnce();
        const isLeft = steps[0] === 'leave';
        expect(await store.query(`SELECT ?since WHERE { GRAPH <${REQUESTER_JOIN_STATE_GRAPH}> { <${ofGraph}> <${REQUESTER_JOIN_STATE_WANTED_SINCE}> ?since } }`))
          .toMatchObject({ bindings: [{ since: isLeft ? '"left"' : '"never"' }] });
        expect(await joinState(member.agent, graph, address))
          .toMatchObject({ status: 'pending', origin: 'manual', wantedSince: isLeft ? 'never' : expect.not.stringMatching(/^(left|never)$/u) });
      } else {
        await step[name]();
      }
    }
    for (const isRestarted of storesRequestAlone ? [true] : [false, true]) {
      if (isRestarted) {
        await member.agent.stop();
        member = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
      }
      // As a Core does for a graph that it finds on chain.
      expect(member.agent.startContextGraphSubscription(graph, { syncMode: 'always-on' })).toMatchObject({ subscribed: true });
      expect(await send()).toMatchObject({ kind: ends === 'approved' ? 'started' : 'left' });
      const { requestGeneration, origin } = (await joinState(member.agent, graph, address))!;
      // One that only the user has sent is their own, and its approval always counts.
      expect(origin).toBe(ends === 'not asked' ? 'manual' : 'manual-retry');
      const kind = ends === 'withdrawn' ? 'withdrawn' : 'approved';
      expect(await member.agent.decideRequesterJoinRequest(graph, address, requestGeneration, 'approved', 'curator')).toMatchObject({ kind });
      if (kind === 'approved') {
        expect(await member.agent.restoreRequesterJoinDecisionAfterFailedApply(graph, address, requestGeneration, 'approved')).toBe(true);
      }
    }
  }, 90_000);
});
