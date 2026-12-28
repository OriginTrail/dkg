// SPDX-License-Identifier: Apache-2.0
/**
 * Whether the user has left a graph that they asked to join (#2862): what the node
 * goes by and what it stores of that, across restarts, when they clear all
 * subscriptions, and beside a write that is held up or stops halfway.
 */
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { ContextGraphSubscribeOptions } from '../src/context-graph-subscription-writer.js';
import type { DKGAgent } from '../src/index.js';
import {
  requesterJoinGraphSubject, REQUESTER_JOIN_STATE_GRAPH, REQUESTER_JOIN_STATE_GRAPH_LEFT, REQUESTER_JOIN_STATE_LEAVE_TRACKED,
} from '../src/requester-join-state-record.js';
import { joinState, savedRows, sharedChain, startAutomatic, startNode, stopNodesAfterEach } from './_helpers/listed-member-nodes.js';

stopNodesAfterEach();

describe('a user who leaves a graph that they asked to join, or comes back to it', () => {
  it.each([
    ['has left it, also when the last request did not go out', 'withdrawn', 'this version'],
    ['only has it under another id now', 'approved', 'this version'],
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
    expect(sent).toMatchObject({ status: 'pending', origin: 'manual-retry', leaveTracked: true });
    if (sentBy === 'an earlier version') {
      await before.agent.writeRequesterJoinRequestState(graph, before.address, { ...sent!, leaveTracked: undefined });
      // It stored nothing of the subscription there either.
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
    expect(kept!.leaveTracked).toBe(sentBy === 'this version' && kind === 'approved' ? true : undefined);
    const approve = () => after.agent.decideRequesterJoinRequest(graph, after.address, generation, 'approved', 'curator');
    expect(await approve()).toMatchObject({ kind });
    if (kind === 'approved') return;
    // Once they subscribe it again it is for good, as the request by hand asked for.
    after.agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
    expect((await after.agent.readGraphLeft(graph, kept!))()).toBe(false);
    expect(await approve()).toMatchObject({ kind: 'approved', subscription: { syncMode: 'always-on' } });
  }, 60_000);

  it('stores that the user left a graph only beside a request, and counts it also when it cannot be stored', async () => {
    const { agent, address } = await startNode('Member', sharedChain());
    const [none, asked] = [1, 2].map(() => `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`) as [string, string];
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
    for (const graph of [none, asked]) {
      const row = (left: boolean) => (graph === none ? [] : [`"${left}"`]);
      agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
      expect(await stored(graph)).toEqual(row(false));
      agent.unsubscribeFromContextGraph(graph);
      expect(await stored(graph)).toEqual(row(true));
      expect(await stored(graph === none ? asked : none)).toEqual([]); // Each graph by itself.
      agent.subscribeToContextGraph(graph, { syncMode: 'on-demand' });
      expect(await stored(graph)).toEqual(row(false));
    }
    // By the hash of its name the node can't tell whether there is a request.
    agent.unsubscribeFromContextGraph(agent.contextGraphWireId(none));
    expect(await stored(none)).toEqual(['"true"']);
    // Nothing is read for a graph without another curator, and an id that names no graph is no error.
    const reads = vi.spyOn(agent, 'enqueueContextGraphSubscriptionPersistWrite');
    agent.noteUserSubscriptionChange('a-public-graph', 'left');
    expect(reads).not.toHaveBeenCalled();
    reads.mockRestore();
    expect(() => agent.unsubscribeFromContextGraph('\ud800')).not.toThrow();
    expect(said()).toEqual([]);
    // A write that stops halfway leaves both values, and the same command again completes it.
    for (const [command, left] of [['unsubscribeFromContextGraph', true], ['subscribeToContextGraph', false]] as const) {
      const fault = vi.spyOn(store as TripleStore & Required<Pick<TripleStore, 'deleteByPatternWithoutCount'>>, 'deleteByPatternWithoutCount')
        .mockRejectedValueOnce(new Error('the disk is full'));
      agent[command](asked);
      expect((await stored(asked))?.sort()).toEqual(['"false"', '"true"']);
      fault.mockRestore();
      agent[command](asked);
      expect(await stored(asked)).toEqual([`"${left}"`]);
    }
    expect(said()).toHaveLength(2);
    warnings.mockClear();
    const insert = store.insert.bind(store);
    vi.spyOn(store, 'insert').mockImplementation(async (quads, ...rest) => {
      if (quads.some(({ subject }) => subject === requesterJoinGraphSubject(agent.contextGraphWireId(asked)))) throw new Error('the disk is full');
      return insert(quads, ...rest);
    });
    agent.unsubscribeFromContextGraph(asked);
    expect(await stored(asked)).toEqual(['"false"']);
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
    const user = vi.spyOn(agent, 'noteUserSubscriptionChange');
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
    const hasLeft = async () => (await member.agent.readGraphLeft(graph, { leaveTracked: true }))();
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
    const left = () => Promise.all([active, dormant, ended, back].map(async (graph) => (
      (await member.agent.readGraphLeft(graph, (await joinState(member.agent, graph, address))!))()
    )));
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
    // The one that the node was sending does not go out, and what was stored of it comes back, without what the clear took away.
    await member.agent.enqueueContextGraphSubscriptionPersistWrite(REQUESTER_JOIN_STATE_GRAPH, async () => {});
    expect(sending.previous).toMatchObject({ leaveTracked: true });
    const written = vi.spyOn(Reflect.get(member.agent, 'store') as TripleStore & Required<Pick<TripleStore, 'update'>>, 'update');
    expect(await member.agent.restoreRequesterJoinStateAfterFailedForward(active, address, generation, sending.previous)).toBe(true);
    expect((await joinState(member.agent, active, address))!.leaveTracked).toBeUndefined();
    // The state of a request is written again, from what the node remembers of it.
    expect(await member.agent.decideRequesterJoinRequest(ended, address, generation, 'rejected', 'curator')).toMatchObject({ kind: 'rejected' });
    expect(await member.agent.restoreRequesterJoinDecisionAfterFailedApply(ended, address, generation, 'rejected')).toBe(true);
    // None of these was stored with it, not even for a moment.
    expect(written).toHaveBeenCalledTimes(3);
    for (const [sparql] of written.mock.calls) expect(sparql).not.toContain(REQUESTER_JOIN_STATE_LEAVE_TRACKED);

    await restart();
    expect(member.agent.subscribedContextGraphs.get(back)?.subscribed === true).toBe(false);
    expect(await left()).toEqual([true, true, true, false]);
    const approve = (graph: string) => member.agent.decideRequesterJoinRequest(graph, address, generation, 'approved', 'curator');
    for (const graph of [active, dormant, ended]) expect(await approve(graph)).toEqual({ kind: 'withdrawn' });
    expect(await approve(back)).toMatchObject({ kind: 'approved', subscription: { syncMode: 'always-on' } });
    // Nobody but the user sent this one, and its approval always stands.
    expect(await approve(byHand)).toMatchObject({ kind: 'approved' });
    // Another clear counts for a graph that they had come back to.
    await member.agent.clearContextGraphSubscriptions();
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
    expect(held.mock.calls[0]![0]).toContain(`<${REQUESTER_JOIN_STATE_LEAVE_TRACKED}> "true"`);
    await member.agent.clearContextGraphSubscriptions();
    // The user subscribes another graph after that, and the node sends its request again.
    member.agent.subscribeToContextGraph(back, { syncMode: 'on-demand' });
    await startAutomatic(member.agent, back, address, generation, 'curator');
    release();

    expect(await deciding).toMatchObject({ kind: 'approved' });
    expect((await joinState(member.agent, graph, address))!.leaveTracked).toBeUndefined();
    if (isTakenBack) {
      expect(await member.agent.restoreRequesterJoinDecisionAfterFailedApply(graph, address, generation, 'approved')).toBe(true);
    }
    await restart();
    expect(await joinState(member.agent, back, address)).toMatchObject({ leaveTracked: true });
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
      expect((await agent.readGraphLeft(graph, (await joinState(agent, graph, member.address))!))()).toBe(kind === 'withdrawn');
      expect(await agent.decideRequesterJoinRequest(graph, member.address, generation, 'approved', 'curator')).toMatchObject({ kind });
    };
    if (kind === 'withdrawn') await expectApproval(member.agent);
    await member.agent.stop();
    const after = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
    await expectApproval(after.agent);
  }, 60_000);

  it.each([
    ['what tells that the user subscribed them', 'deleteByPatternWithoutCount', REQUESTER_JOIN_STATE_GRAPH_LEFT],
    ['what all requests lose', 'deleteByPatternWithoutCount', REQUESTER_JOIN_STATE_LEAVE_TRACKED],
  ] as const)('counts every graph as left also when the store fails, and tells, until another clear stores it: %s', async (_what, write, failing) => {
    const chain = sharedChain();
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    const { address } = member;
    const graphs = [1, 2, 3].map(() => `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`) as [string, string, string];
    const [active, ended, again] = graphs;
    const generation = `0x${'1'.repeat(64)}`;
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
    const hasLeft = await member.agent.readGraphLeft(ended, (await joinState(member.agent, ended, address))!);
    expect(hasLeft()).toBe(false);
    const store = Reflect.get(member.agent, 'store') as TripleStore & { deleteByPatternWithoutCount: TripleStore['deleteByPattern'] };
    const run = (store[write] as (...args: unknown[]) => Promise<never>).bind(store);
    const fault = vi.spyOn(store, write).mockImplementation(async (...args: unknown[]) => {
      if ([args[0]].flat().some((quad) => (quad as { predicate?: string }).predicate === failing)) throw new Error('the disk is full');
      return run(...args);
    });
    await expect(member.agent.clearContextGraphSubscriptions()).rejects.toThrow(/left every context graph \(the disk is full\).* clear the subscriptions again/u);
    // The rest of the clear is done, and it counts for as long as the node runs.
    expect(member.agent.subscribedContextGraphs.has(active)).toBe(false);
    expect(hasLeft()).toBe(true);
    member.agent.subscribeToContextGraph(again, { syncMode: 'on-demand' });
    member.agent.endContextGraphSubscription(again, { persist: false });
    const approve = (graph: string) => member.agent.decideRequesterJoinRequest(graph, address, generation, 'approved', 'curator');
    expect(await approve(again)).toMatchObject({ kind: 'approved' });

    fault.mockRestore();
    await member.agent.clearContextGraphSubscriptions();
    // The one that the node was sending does not go out, and what was stored of it comes back.
    expect(await member.agent.restoreRequesterJoinStateAfterFailedForward(active, address, generation, sending.previous)).toBe(true);
    await member.agent.stop();
    member = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
    for (const graph of [active, ended]) expect(await approve(graph)).toEqual({ kind: 'withdrawn' });
  }, 90_000);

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
      if (pattern.predicate === REQUESTER_JOIN_STATE_GRAPH_LEFT) throw new Error('the disk is full');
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
      if (!args[0].includes(REQUESTER_JOIN_STATE_GRAPH_LEFT) || result.type !== 'bindings') return result;
      const isLeft = ({ left }: Record<string, string>) => Number(left!.includes('true'));
      const bindings = [...result.bindings].sort((a, b) => (place === 'first' ? isLeft(b) - isLeft(a) : isLeft(a) - isLeft(b)));
      read.push(bindings.map(({ left }) => left!));
      return { ...result, bindings };
    });
    expect(await member.agent.decideRequesterJoinRequest(graph, address, generation, 'approved', 'curator')).toEqual({ kind: 'withdrawn' });
    expect(read[0]).toEqual(place === 'first' ? ['"true"', '"false"'] : ['"false"', '"true"']);
  }, 60_000);
});
