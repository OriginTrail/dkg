// SPDX-License-Identifier: Apache-2.0
/**
 * The agent's side of a listed member's join (#2862): whom it asks, which agent
 * it joins with, how it reads its own requests, and what it remembers of them.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { ethers } from 'ethers';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { ContextGraphSubscribeOptions } from '../src/context-graph-subscription-writer.js';
import type { DKGAgent } from '../src/index.js';
import { curatorPeerCandidates } from '../src/curator-peer-candidates.js';
import { JOIN_DELEGATION_VALIDITY_MS } from '../src/dkg-agent-constants.js';
import { ListedMemberJoinMethods } from '../src/dkg-agent-listed-member-join.js';
import { joinRequestOfUser } from '../src/requester-join-policy.js';
import {
  requesterJoinGraphSubject, requesterJoinStateRows, requesterJoinStateSubject, REQUESTER_JOIN_STATE_GRAPH,
  REQUESTER_JOIN_STATE_GRAPH_LEFT, REQUESTER_JOIN_STATE_LEAVE_TRACKED,
  type RequesterJoinRequestSummary,
} from '../src/requester-join-state-record.js';
import {
  always, connect, eventually, intentsOf, isApproved, joinMessagesOf, joinState, messengerOf, nextRequestOf, privateGraph, received,
  savedRows, share, sharedChain, shareKeyWith, sleep, startAutomatic, startNode, stopNodesAfterEach, unconditionally,
} from './_helpers/listed-member-nodes.js';

stopNodesAfterEach();

/** A peer that has none of the requests. */
const STRANGER = '12D3KooWNobodysRequest';
const peersOf = (agent: DKGAgent, contextGraphId: string) => ListedMemberJoinMethods.curatorPeerDiscovery(agent, contextGraphId);

describe('the agent\'s side of a listed member\'s join', () => {
  it('dials a curator that only the directory names, with the time a join by hand gives it', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    vi.spyOn(member.agent.discovery, 'findCurrentAgentPeerIds').mockResolvedValue([curator.agent.peerId]);
    const resolver = Reflect.get(member.agent, 'peerResolver') as { connect(...args: unknown[]): Promise<unknown> };
    const dial = vi.spyOn(resolver, 'connect').mockImplementationOnce(async () => {
      await connect(member.agent, curator.agent);
      return { status: 'connected' };
    });
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved))
      .toMatchObject({ status: 'approved', curatorPeerId: curator.agent.peerId });
    expect(dial.mock.calls[0]?.[0]).toBe(curator.agent.peerId);
    // Finding the address alone takes longer than a proof question may.
    expect(dial.mock.calls[0]?.[1]).toMatchObject({ recovery: { resolverTimeoutMs: 15_000 } });

    // A failed dial only means that this peer is not asked; the end of the node ends the search.
    const stop = new AbortController();
    const again = () => peersOf(member.agent, contextGraphId).dial(curator.agent.peerId, stop.signal);
    dial.mockRejectedValue(new Error('no route'));
    expect(await again()).toBe(false);
    stop.abort();
    await expect(again()).rejects.toThrow();
  }, 60_000);

  it('knows its peers from its connections, the directory and what they told of themselves', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const wallet = curator.address.toLowerCase();
    const near = curator.agent.peerId;
    const [far, rejected] = await Promise.all(Array.from({ length: 2 }, async () => (
      peerIdFromPrivateKey(await generateKeyPair('Ed25519')).toString()
    )));
    const directory = vi.spyOn(member.agent.discovery, 'findCurrentAgentPeerIds')
      .mockResolvedValue([far, member.agent.peerId, rejected, near]);
    vi.spyOn(member.agent.networkAdmissionCoordinator, 'isRejectedPeer').mockImplementation((peerId) => peerId === rejected);
    const fetched = vi.spyOn(member.agent, 'ensureAgentsInOnDemandPhonebook').mockResolvedValue(new Set());
    const { signal } = new AbortController();
    const peers = peersOf(member.agent, `${wallet}/notes`);
    const dialed = vi.spyOn(peers, 'dial').mockResolvedValue(true);
    expect(peers.connectedPeers()).toEqual([near]);
    expect(await peers.directoryPeers(signal)).toEqual([far, near]);
    const [asked, options] = directory.mock.calls[0]!;
    expect(asked).toBe(wallet);
    expect([far, near].map((peerId) => options!.isLive!(peerId))).toEqual([false, true]);
    expect(await Promise.all([near, far].map((peerId) => peers.speaksProofProtocol(peerId)))).toEqual([true, undefined]);

    const found: string[] = [];
    for await (const peerId of curatorPeerCandidates(peers, 0, signal)) found.push(peerId);
    expect(found).toEqual([near, far]);
    expect(dialed.mock.calls).toEqual([[far, signal]]);
    expect(fetched.mock.calls).toEqual([[[wallet], expect.any(AbortSignal), 'owner']]);
    // A directory that cannot be read names nobody.
    directory.mockRejectedValue(new Error('store busy'));
    expect(await peers.directoryPeers(signal)).toEqual([]);
  }, 60_000);

  it('puts the agent its user picked first, then the default one, and leaves out agents without a key', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    const second = await member.agent.registerAgent('second', { framework: 'test' });
    const third = await member.agent.registerAgent('third', { framework: 'test' });
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, {
      allowedAgents: [third.agentAddress, second.agentAddress, member.address],
    });
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    const listing = () => member.agent.resolveMemberListing(contextGraphId, new AbortController().signal);
    expect(await listing()).toMatchObject({ kind: 'listed', agents: [member.address, expect.any(String), expect.any(String)] });
    Reflect.set(member.agent, 'defaultAgentAddress', second.agentAddress);
    expect(await listing()).toMatchObject({ kind: 'listed', agents: [second.agentAddress, member.address, third.agentAddress] });
    await member.agent.rememberJoinIntent(contextGraphId, third.agentAddress);
    expect(await listing()).toMatchObject({
      kind: 'listed', agents: [third.agentAddress, second.agentAddress, member.address],
    });
    for (const agent of member.agent.localAgents.values()) agent.privateKey = undefined;
    expect(await listing()).toMatchObject({ kind: 'not-yet' });
  }, 60_000);

  it('reads the join requests of all agents with one query, and has them as the single read does', async () => {
    const { agent } = await startNode('Member', sharedChain());
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const addresses = Array.from({ length: 5 }, () => ethers.Wallet.createRandom().address);
    const [none, asked, approved, rejected, unusable] = addresses;
    const generation = (digit: number) => `0x${String(digit).repeat(64)}`;
    const store = Reflect.get(agent, 'store') as {
      query(sparql: string): Promise<unknown>; insert(quads: unknown[]): Promise<void>;
    };
    await startAutomatic(agent, graph, asked, generation(1), 'curator');
    for (const [address, digit, status] of [[approved, 2, 'approved'], [rejected, 3, 'rejected']] as const) {
      await sleep(5); // Each request has a time of its own.
      await agent.setRequesterJoinRequestPending(graph, address, generation(digit), 'curator');
      expect(await agent.decideRequesterJoinRequest(graph, address, generation(digit), status, 'curator'))
        .toMatchObject({ kind: status });
    }
    await store.insert(requesterJoinStateRows({ status: 'approved', requestGeneration: 'none', origin: 'manual' }).map(
      ([predicate, object]) => ({
        graph: REQUESTER_JOIN_STATE_GRAPH, subject: requesterJoinStateSubject(graph, unusable), predicate, object,
      }),
    ));
    // As they were written, before anything is read back.
    const [askedAt, approvedAt, rejectedAt] = await Promise.all(
      [asked, approved, rejected].map((address) => joinState(agent, graph, address).then((state) => state!.sentAt!)),
    );
    expect(askedAt).toBeLessThan(approvedAt!);
    expect(approvedAt).toBeLessThan(rejectedAt!);
    agent.requesterJoinStateCache().clear();
    const query = vi.spyOn(store, 'query');
    const reads = () => query.mock.calls.filter(([sparql]) => sparql.includes(REQUESTER_JOIN_STATE_GRAPH)).length;
    const read = () => agent.readRequesterJoinRequestSummaries(graph, addresses);
    const summaries = [
      { agentAddress: asked, status: 'pending', agentChosenByUser: false, sentAt: askedAt },
      { agentAddress: approved, status: 'approved', agentChosenByUser: true, sentAt: approvedAt, choice: 1 },
      { agentAddress: rejected, status: 'rejected', agentChosenByUser: true, sentAt: rejectedAt, choice: 1 },
    ];
    expect(await read()).toEqual(summaries);
    expect(reads()).toBe(1);
    // That read keeps nothing, so each single one goes to the store as well.
    expect(agent.requesterJoinStateCache().size).toBe(0);
    const single = await Promise.all(addresses.map((address) => joinState(agent, graph, address)));
    expect(single).toEqual([
      null, ...summaries.map(({ status, agentChosenByUser, sentAt }) => (
        expect.objectContaining({ status, origin: agentChosenByUser ? 'manual' : 'automatic', sentAt })
      )), null,
    ]);
    expect(none).toBe(addresses[0]);
    // A change is seen at once, and only what is not known is read.
    await agent.setRequesterJoinRequestPending(graph, none, generation(5), 'curator');
    const { sentAt } = (await joinState(agent, graph, none))!;
    expect(sentAt).toBeGreaterThan(rejectedAt!);
    expect(await read()).toEqual([{ agentAddress: none, status: 'pending', agentChosenByUser: true, sentAt, choice: 1 }, ...summaries]);
  }, 60_000);

  // The names and values that 10.2.5 stores, spelled out: these rows outlive an update of the node.
  it.each(['pending', 'rejected'] as const)('goes by a %s request that an earlier version stored', async (status) => {
    const { agent, address } = await startNode('Member', sharedChain());
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const generation = `0x${'a'.repeat(64)}`;
    const digest = createHash('sha256').update(`${graph}\u0000${address.toLowerCase()}`).digest('hex');
    const store = Reflect.get(agent, 'store') as { insert(quads: unknown[]): Promise<void> };
    const name = 'urn:dkg:local:requester-join-state';
    await store.insert([['status', status], ['generation', generation], ['curator-peer-id', 'curator']].map(
      ([predicate, value]) => ({ graph: name, subject: `${name}:${digest}`, predicate: `${name}:${predicate}`, object: `"${value}"` }),
    ));
    expect(await joinState(agent, graph, address))
      .toEqual({ status, requestGeneration: generation, curatorPeerId: 'curator', origin: 'manual' });
    if (status === 'rejected') {
      expect(await startAutomatic(agent, graph, address, `0x${'b'.repeat(64)}`, 'curator'))
        .toEqual({ kind: 'decided', status });
    } else {
      // Nothing is subscribed: only the approval of a request the user sent holds then.
      expect(await agent.decideRequesterJoinRequest(graph, address, generation, 'approved', 'curator'))
        .toMatchObject({ kind: 'approved', subscription: { syncMode: 'always-on' } });
    }
  }, 60_000);

  it('stores who sent a request and who chose its agent, also when the node sends it again', async () => {
    const { agent, address } = await startNode('Member', sharedChain());
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const requests = {
      byNode: async (digit: number) => {
        expect(await startAutomatic(agent, graph, address, `0x${String(digit).repeat(64)}`, 'curator')).toMatchObject({ kind: 'started' });
      },
      byUser: (digit: number) => agent.setRequesterJoinRequestPending(graph, address, `0x${String(digit).repeat(64)}`, 'curator'),
    };
    const stored: unknown[] = [];
    for (const [by, digit] of [['byNode', 1], ['byNode', 1], ['byUser', 2], ['byNode', 2], ['byNode', 2], ['byUser', 3]] as const) {
      await requests[by](digit);
      agent.requesterJoinStateCache().clear();
      const [summary] = await agent.readRequesterJoinRequestSummaries(graph, [address]);
      stored.push([(await joinState(agent, graph, address))?.origin, summary?.agentChosenByUser]);
    }
    expect(stored).toEqual([
      ['automatic', false], ['automatic', false], ['manual', true], ['manual-retry', true], ['manual-retry', true], ['manual', true],
    ]);
  }, 60_000);

  it('goes by the order in which the user chose their agents, whatever the clock says and whichever request is sent again', async () => {
    const { agent, address } = await startNode('Member', sharedChain());
    const { agentAddress: second } = await agent.registerAgent('second', { framework: 'test' });
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const generation = (digit: number) => `0x${String(digit).repeat(64)}`;
    /** The agent of the user's choice, by what the store holds alone. */
    const chosen = async () => {
      agent.requesterJoinStateCache().clear();
      return joinRequestOfUser(await agent.readRequesterJoinRequestSummaries(graph))?.agentAddress;
    };
    const now = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now');
    /** Each request is made an hour before the one before it. */
    const setBack = (hours: number) => { clock.mockImplementation(() => now() - hours * 3_600_000); };
    await startAutomatic(agent, graph, second, generation(1), 'curator');
    setBack(1);
    await agent.setRequesterJoinRequestPending(graph, address, generation(2), 'curator');
    expect(await chosen()).toBe(address);
    setBack(2);
    await agent.setRequesterJoinRequestPending(graph, second, generation(3), 'curator');
    expect(await chosen()).toBe(second);
    // The node sends one of them again: neither its later time nor its earlier one makes it another choice.
    for (const hours of [0, 3]) {
      setBack(hours);
      await startAutomatic(agent, graph, address, generation(2), 'curator');
      expect(await chosen()).toBe(second);
      await startAutomatic(agent, graph, second, generation(3), 'curator');
      expect(await chosen()).toBe(second);
    }
    setBack(4);
    await agent.setRequesterJoinRequestPending(graph, address, generation(4), 'curator');
    expect(await chosen()).toBe(address);
    // One that the curator rejected no longer counts, but the next choice still comes after it.
    await agent.decideRequesterJoinRequest(graph, address, generation(4), 'rejected', 'curator');
    expect(await chosen()).toBe(second);
    await agent.setRequesterJoinRequestPending(graph, second, generation(5), 'curator');
    expect((await agent.readRequesterJoinRequestSummaries(graph, [address, second])).map(({ choice }) => choice)).toEqual([3, 4]);
    // An approval keeps the place of its request: the later choice stays, whichever of the two is approved first.
    setBack(5);
    await agent.setRequesterJoinRequestPending(graph, address, generation(6), 'curator');
    setBack(6);
    await agent.setRequesterJoinRequestPending(graph, second, generation(7), 'curator');
    for (const [approved, digit] of [[second, 7], [address, 6]] as const) {
      expect(await agent.decideRequesterJoinRequest(graph, approved, generation(digit), 'approved', 'curator')).toMatchObject({ kind: 'approved' });
      expect(await chosen()).toBe(second);
    }
  }, 60_000);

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

  it('tells why a request did not go out when sending it throws', async () => {
    const { agent, address } = await startNode('Member', sharedChain());
    vi.spyOn(agent, 'ensureProfilePublished').mockResolvedValue(undefined);
    vi.spyOn(agent, 'forwardAutomaticJoinRequest').mockRejectedValue(new Error('the store is closed'));
    expect(await agent.sendListedMemberJoin(`${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`, address, 'curator', unconditionally))
      .toEqual({ kind: 'failed', reason: 'the store is closed' });
  }, 60_000);

  it('lets each peer decide that it sent the request to, but none that the user replaced', async () => {
    const { agent, address } = await startNode('Member', sharedChain());
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const first = `0x${'1'.repeat(64)}`;
    /** The peers that may decide, by what the store holds alone. */
    const deciders = async (generation: string) => {
      agent.requesterJoinStateCache().clear();
      const peers = ['a', 'b', 'c', 'd'];
      const trusted = await Promise.all(peers.map((peer) => agent.isTrustedJoinDecisionSender(graph, address, generation, peer)));
      return peers.filter((_, index) => trusted[index]).join('');
    };
    await agent.setRequesterJoinRequestPending(graph, address, first, 'a');
    expect(await deciders(first)).toBe('a');
    await agent.setRequesterJoinRequestPending(graph, address, first, 'b');
    expect(await deciders(first)).toBe('b');
    for (const [peer, expected] of [['c', 'bc'], ['b', 'bc'], ['d', 'bcd']] as const) {
      await startAutomatic(agent, graph, address, first, peer);
      expect(await deciders(first)).toBe(expected);
    }
    expect(await agent.decideRequesterJoinRequest(graph, address, first, 'rejected', 'a')).toEqual({ kind: 'stale' });

    // The one that decided keeps the others for as long as its decision is not applied.
    expect(await agent.decideRequesterJoinRequest(graph, address, first, 'rejected', 'c')).toEqual({ kind: 'rejected', isNew: true });
    expect(await deciders(first)).toBe('c');
    expect(await agent.restoreRequesterJoinDecisionAfterFailedApply(graph, address, first, 'rejected')).toBe(true);
    expect(await deciders(first)).toBe('bcd');
  }, 60_000);

  it.each([
    ['sends an open request again as it was, by what the store holds of it', 'kept'],
    ['sends no other one in place of an open request that an earlier version stored', 'without its time'],
    ['sends no other one in place of an open request that has expired', 'expired'],
    ['sends no other one in place of an open request that names another operational key', 'another key'],
  ] as const)('%s', async (_what, change) => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const { agent, address } = await startNode('Member', chain);
    await connect(agent, curator.agent);
    const { contextGraphId } = await privateGraph(curator.agent, curator.address, {});
    const requests = joinMessagesOf(agent);
    await agent.forwardJoinRequest(
      contextGraphId, await agent.signJoinRequest(contextGraphId, address), undefined, curator.agent.peerId,
    );
    const first = (await joinState(agent, contextGraphId, address))!;
    expect(first.issuedAtMs).toBe(requests()[0]!.message.delegation.issuedAtMs);
    if (change === 'without its time') {
      await agent.writeRequesterJoinRequestState(contextGraphId, address, { ...first, issuedAtMs: undefined });
    } else if (change === 'expired') {
      const now = Date.now.bind(Date);
      vi.spyOn(Date, 'now').mockImplementation(() => now() + JOIN_DELEGATION_VALIDITY_MS);
    } else if (change === 'another key') {
      Object.assign(Reflect.get(agent, 'chain') as object, { signerAddress: ethers.Wallet.createRandom().address });
    }
    const open = (await joinState(agent, contextGraphId, address))!;
    // Only what the store holds.
    agent.requesterJoinStateCache().clear();
    await sleep(5);
    const result = await agent.forwardAutomaticJoinRequest(contextGraphId, address, curator.agent.peerId, unconditionally);
    agent.requesterJoinStateCache().clear();
    const now = (await joinState(agent, contextGraphId, address))!;
    if (change === 'kept') {
      expect(result).toEqual({ kind: 'sent' });
      const [asked, again] = requests().map(({ message: { delegation, requestGeneration } }) => ({ delegation, requestGeneration }));
      expect(again).toEqual(asked);
      expect(now).toEqual({ ...first, origin: 'manual-retry', leaveTracked: true, sentAt: expect.any(Number) });
      expect(now.sentAt).toBeGreaterThan(first.sentAt!);
    } else {
      expect(result).toEqual({ kind: 'unrepeatable' });
      expect(requests()).toHaveLength(1);
      // It stays open, so a decision on it still counts.
      expect(now).toEqual(open);
      expect(await agent.decideRequesterJoinRequest(contextGraphId, address, first.requestGeneration, 'rejected', curator.agent.peerId))
        .toEqual({ kind: 'rejected', isNew: true });
    }
  }, 60_000);

  it.each([
    ['takes', 'the node'], ['does not take', 'the user'],
  ])('%s the decision of a curator\'s node that had the request before %s sent it to another one', async (_takes, by) => {
    const byNode = by === 'the node';
    const chain = sharedChain();
    const one = await startNode('One', chain);
    const two = await startNode('Two', chain);
    const three = await startNode('Three', chain);
    const { agent, address } = await startNode('Member', chain);
    for (const node of [one, two, three]) await connect(agent, node.agent);
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const took = { delivered: true, response: new TextEncoder().encode(JSON.stringify({ ok: true, status: 'pending' })) };
    const sent = vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValue(took);
    const requests = joinMessagesOf(agent);
    const delegation = await agent.signJoinRequest(graph, address);
    const send = async (to: DKGAgent) => {
      if (!byNode) return agent.forwardJoinRequest(graph, delegation, undefined, to.peerId);
      return agent.forwardAutomaticJoinRequest(graph, address, to.peerId, unconditionally);
    };
    for (const node of [one, two]) {
      expect(await send(node.agent)).toEqual(byNode ? { kind: 'sent' } : { delivered: 1, errors: [] });
    }
    const asked = (await joinState(agent, graph, address))!;
    expect(asked).toMatchObject({ status: 'pending', curatorPeerId: two.agent.peerId });
    // The third node never gets it, now or later, so it has no say.
    sent.mockRejectedValueOnce(new Error('out of reach'));
    const failure = expect.stringContaining('out of reach');
    expect(await send(three.agent)).toEqual(byNode ? { kind: 'failed', reason: failure } : { delivered: 0, errors: [failure] });
    expect(requests().map(({ to }) => to)).toEqual([one, two, three].map((node) => node.agent.peerId));
    // Only what the store holds.
    agent.requesterJoinStateCache().clear();
    expect(await joinState(agent, graph, address)).toEqual(asked);
    const decide = (peerId: string) => agent.decideRequesterJoinRequest(graph, address, asked.requestGeneration, 'rejected', peerId);
    for (const peerId of [three.agent.peerId, STRANGER]) expect(await decide(peerId)).toEqual({ kind: 'stale' });
    expect(await decide(one.agent.peerId)).toEqual(byNode ? { kind: 'rejected', isNew: true } : { kind: 'stale' });
    expect(await joinState(agent, graph, address))
      .toEqual(byNode ? { ...asked, status: 'rejected', curatorPeerId: one.agent.peerId } : asked);
    // The request was open for both of them, and one has decided it.
    expect(await decide(two.agent.peerId)).toEqual(byNode ? { kind: 'stale' } : { kind: 'rejected', isNew: true });
  }, 60_000);

  it('fetches as the agent whose approval it goes on with, not as one that has left the list', async () => {
    const { agent, address } = await startNode('Member', sharedChain());
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const generation = `0x${'1'.repeat(64)}`;
    const intents = intentsOf(agent);
    intents.set(graph, ethers.Wallet.createRandom().address.toLowerCase());
    const fetchedAs: unknown[] = [];
    const recovered = vi.spyOn(agent, 'recoverPendingJoinApprovalMetadata').mockImplementation(async () => {
      fetchedAs.push(intents.get(graph));
    });
    await agent.setRequesterJoinRequestPending(graph, address, generation, 'curator');
    expect(await agent.resumeListedMemberApproval(graph, address, always)).toBe(true);
    expect(recovered, 'not approved yet').not.toHaveBeenCalled();
    await agent.decideRequesterJoinRequest(graph, address, generation, 'approved', 'curator');
    // Not once something else comes first.
    const picked = intents.get(graph);
    expect(await agent.resumeListedMemberApproval(graph, address, () => false)).toBe(false);
    expect(recovered).not.toHaveBeenCalled();
    expect(intents.get(graph)).toBe(picked);
    expect(await agent.resumeListedMemberApproval(graph, address, always)).toBe(true);
    expect(recovered.mock.calls).toEqual([[graph, 'curator', undefined]]);
    expect(fetchedAs).toEqual([address.toLowerCase()]);
  }, 60_000);

  it('remembers an approved agent, but not for a graph the user left, nor over one they asked for by hand', async () => {
    const { agent, address } = await startNode('Member', sharedChain());
    const { agentAddress: second } = await agent.registerAgent('second', { framework: 'test' });
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const generation = (digit: number) => `0x${String(digit).repeat(64)}`;
    const intents = intentsOf(agent);
    const remembered = async (approved: string, left = false) => {
      intents.delete(graph);
      await agent.rememberApprovedAgent(graph, approved, () => left);
      return intents.get(graph);
    };
    await startAutomatic(agent, graph, address, generation(1), 'curator');
    expect(await remembered(address)).toBe(address.toLowerCase());
    expect(await remembered(address, true)).toBeUndefined();
    await agent.setRequesterJoinRequestPending(graph, second, generation(2), 'curator');
    expect(await remembered(address)).toBeUndefined();
    expect(await remembered(second)).toBe(second.toLowerCase());
    // A store that cannot be read leaves the agent that is remembered already, if there is one.
    const summaries = vi.spyOn(agent, 'readRequesterJoinRequestSummaries').mockRejectedValue(new Error('store busy'));
    expect(await remembered(address)).toBe(address.toLowerCase());
    expect(await remembered(address, true)).toBeUndefined();
    intents.set(graph, second.toLowerCase());
    await agent.rememberApprovedAgent(graph, address, () => false);
    expect(intents.get(graph)).toBe(second.toLowerCase());
    // An approval of a request made by hand needs no other one.
    intents.set(graph, address.toLowerCase());
    await agent.rememberApprovedAgent(graph, second, () => false);
    expect(intents.get(graph)).toBe(second.toLowerCase());
    summaries.mockRestore();
    // Both by hand: each approval counts when it arrives.
    await agent.setRequesterJoinRequestPending(graph, address, generation(3), 'curator');
    expect(await remembered(address)).toBe(address.toLowerCase());
    expect(await remembered(second)).toBe(second.toLowerCase());
    // Also for one the node sent again, until the user asks for another agent.
    await startAutomatic(agent, graph, address, generation(3), 'curator');
    expect(await joinState(agent, graph, address)).toMatchObject({ origin: 'manual-retry' });
    expect(await remembered(address)).toBe(address.toLowerCase());
    await agent.setRequesterJoinRequestPending(graph, second, generation(4), 'curator');
    expect(await remembered(address)).toBeUndefined();
    expect(await remembered(second)).toBe(second.toLowerCase());
  }, 60_000);

  it('gets the graph also when its store cannot be read just after the approval was stored', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const { agent, address } = await startNode('Member', chain);
    await connect(agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, { allowedAgents: [address] });
    await shareKeyWith(curator.agent, agent, address);
    await share(curator.agent, contextGraphId, 'before');
    const remember = agent.rememberApprovedAgent.bind(agent);
    const remembered = vi.spyOn(agent, 'rememberApprovedAgent').mockImplementation(async (...args) => {
      const read = vi.spyOn(agent, 'readRequesterJoinRequestSummaries').mockRejectedValue(new Error('store busy'));
      await remember(...args).finally(() => read.mockRestore());
    });
    agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await received(agent, contextGraphId, 'before', 45_000)).toEqual(['"before"']);
    expect(remembered).toHaveBeenCalled();
    expect(intentsOf(agent).get(contextGraphId)).toBe(address.toLowerCase());
  }, 60_000);

  it('leaves the graph to the agent the user asks for while an approval that just arrived is remembered', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const { agent, address } = await startNode('Member', chain);
    await connect(agent, curator.agent);
    const { agentAddress: second } = await agent.registerAgent('second', { framework: 'test' });
    const { contextGraphId } = await privateGraph(curator.agent, curator.address, {});
    agent.setContextGraphSubscription(contextGraphId, { subscribed: true, synced: false });
    await startAutomatic(agent, contextGraphId, address, `0x${'1'.repeat(64)}`, curator.agent.peerId);
    const byHand = await agent.signJoinRequest(contextGraphId, second);
    const remembered = () => intentsOf(agent).get(contextGraphId);
    const byUser = nextRequestOf(agent);
    // Looked at during the approval and checked after it, which takes an error in this read for a busy store.
    const onRecord: boolean[] = [];
    let asked: ReturnType<typeof agent.forwardJoinRequest> | undefined;
    const read = agent.readRequesterJoinRequestSummaries.bind(agent);
    vi.spyOn(agent, 'readRequesterJoinRequestSummaries').mockImplementationOnce(async (...args) => {
      const before = await read(...args);
      asked = agent.forwardJoinRequest(contextGraphId, byHand, 'second', curator.agent.peerId);
      await byUser.isWaiting;
      onRecord.push(byUser.isOnRecord());
      return before;
    });
    await agent.rememberApprovedAgent(contextGraphId, address, () => false);
    expect(onRecord, 'it waits for the approval').toEqual([false]);
    expect(await asked).toMatchObject({ delivered: 1 });
    expect(byUser.isOnRecord()).toBe(true);
    expect(remembered()).toBe(second.toLowerCase());
  }, 60_000);

  it.each(['before the node reads its approval', 'while the node reads it'] as const)(
    'leaves the graph to the agent the user asks for %s', async (when) => {
      const chain = sharedChain();
      const curator = await startNode('Curator', chain);
      const { agent, address } = await startNode('Member', chain);
      await connect(agent, curator.agent);
      const { agentAddress: second } = await agent.registerAgent('second', { framework: 'test' });
      const { contextGraphId } = await privateGraph(curator.agent, curator.address, {});
      const generation = `0x${'1'.repeat(64)}`;
      agent.setContextGraphSubscription(contextGraphId, { subscribed: true, synced: false });
      await startAutomatic(agent, contextGraphId, address, generation, curator.agent.peerId);
      expect(await agent.decideRequesterJoinRequest(contextGraphId, address, generation, 'approved', curator.agent.peerId))
        .toMatchObject({ kind: 'approved' });
      const byUser = nextRequestOf(agent);
      // Whether the user's request was on record when the node fetched the graph.
      const recovered: boolean[] = [];
      vi.spyOn(agent, 'recoverPendingJoinApprovalMetadata').mockImplementation(async () => { recovered.push(byUser.isOnRecord()); });
      const byHand = await agent.signJoinRequest(contextGraphId, second);
      const ask = () => agent.forwardJoinRequest(contextGraphId, byHand, 'second', curator.agent.peerId);
      const isNext = vi.fn((requests: readonly RequesterJoinRequestSummary[]) => joinRequestOfUser(requests) === undefined);
      let asked: ReturnType<typeof ask> | undefined;
      const early = when === 'before the node reads its approval';
      if (early) {
        expect(await ask()).toMatchObject({ delivered: 1 });
      } else {
        const read = agent.readRequesterJoinRequestState.bind(agent);
        vi.spyOn(agent, 'readRequesterJoinRequestState').mockImplementationOnce(async (...args) => {
          asked = ask();
          await byUser.isWaiting;
          return read(...args);
        });
      }
      // The user's request waits until the graph is with one agent or the other, and then takes it.
      expect(await agent.resumeListedMemberApproval(contextGraphId, address, isNext)).toBe(!early);
      expect(isNext.mock.calls.map(([requests]) => requests.length)).toEqual([early ? 2 : 1]);
      expect(recovered).toEqual(early ? [] : [false]);
      if (!early) expect(await asked).toMatchObject({ delivered: 1 });
      expect(byUser.isOnRecord()).toBe(true);
      expect(intentsOf(agent).get(contextGraphId)).toBe(second.toLowerCase());
      expect(await joinState(agent, contextGraphId, second)).toMatchObject({ status: 'pending' });
      expect(await joinState(agent, contextGraphId, address)).toMatchObject({ status: 'approved', origin: 'automatic' });
    }, 60_000,
  );

  it('does not read the chain for a graph that is public or not registered as far as the node knows', async () => {
    const member = await startNode('Member', sharedChain());
    const read = vi.spyOn(member.agent, 'readRfc64RegisteredAuthoritySnapshotV1');
    const listing = (id: string) => member.agent.resolveMemberListing(id, new AbortController().signal);
    const foreign = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    member.agent.subscribeToContextGraph(foreign);
    expect(await listing(foreign)).toMatchObject({ kind: 'not-yet' });
    member.agent.setContextGraphSubscription(foreign, { subscribed: true, synced: false, onChainId: '77' });
    (Reflect.get(member.agent, 'onChainAccessPolicyCache') as Map<string, number>).set('77', 0);
    expect(await listing(foreign)).toEqual({ kind: 'not-applicable' });
    expect(read).not.toHaveBeenCalled();
  }, 60_000);

  it('remembers the agent it asks for only while the request or its approval stands', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId } = await privateGraph(curator.agent, curator.address, { allowedAgents: [member.address] });
    member.agent.setContextGraphSubscription(contextGraphId, { subscribed: true, synced: false });
    const own = member.address.toLowerCase();
    const intents = intentsOf(member.agent);
    const messenger = messengerOf(member.agent);
    const deliver = messenger.sendReliable.bind(messenger);
    const request = vi.spyOn(messenger, 'sendReliable').mockResolvedValue({
      delivered: true, response: new TextEncoder().encode(JSON.stringify({ ok: false, error: 'busy' })),
    });
    const send = () => member.agent.sendListedMemberJoin(contextGraphId, member.address, curator.agent.peerId, unconditionally);
    expect(await send()).toEqual({ kind: 'failed', reason: 'busy' });
    expect(intents.has(contextGraphId)).toBe(false);
    // A choice made before stays.
    intents.set(contextGraphId, own);
    await send();
    expect(intents.get(contextGraphId)).toBe(own);
    // So does another agent's, also after an error.
    intents.set(contextGraphId, '0x1');
    request.mockRejectedValueOnce(new Error('connection lost'));
    expect(await send()).toEqual({ kind: 'failed', reason: expect.stringContaining('connection lost') });
    expect(intents.get(contextGraphId)).toBe('0x1');
    // Without a profile no request goes out, the choice stays, and the user is told why.
    const sent = request.mock.calls.length;
    vi.spyOn(member.agent, 'ensureProfilePublished').mockRejectedValueOnce(new Error('profile not out'));
    expect(await send()).toEqual({ kind: 'failed', reason: 'profile not out' });
    expect(request).toHaveBeenCalledTimes(sent);
    expect(intents.get(contextGraphId)).toBe('0x1');
    // The curator approves, but its answer to the request is lost on the way.
    intents.delete(contextGraphId);
    request.mockImplementationOnce(async (...args) => {
      await deliver(...args);
      await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved);
      throw new Error('connection lost');
    });
    expect(await send()).toEqual({ kind: 'failed', reason: expect.stringContaining('connection lost') });
    expect(await joinState(member.agent, contextGraphId, member.address)).toMatchObject({ status: 'approved' });
    expect(intents.get(contextGraphId)).toBe(own);
  }, 60_000);

  it('proves a node only for a graph its own wallet still curates', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const { contextGraphId } = await privateGraph(curator.agent, curator.address, {});
    const foreign = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    curator.agent.subscribeToContextGraph(foreign);
    curator.agent.subscribeToContextGraph('no-wallet-in-this-id');
    const proves = ListedMemberJoinMethods.curatorNodeProofSource(curator.agent, always);
    expect(proves.ownWalletGraphs()).toEqual([contextGraphId]);
    expect(await proves.curatorSigner(contextGraphId))
      .toEqual({ address: curator.address, privateKey: curator.wallet.privateKey });
    expect(await proves.curatorSigner(foreign)).toBeNull();
    expect(await proves.curatorSigner('no-wallet-in-this-id')).toBeNull();
    vi.spyOn(curator.agent, 'getContextGraphOwner')
      .mockResolvedValue(`did:dkg:agent:${ethers.Wallet.createRandom().address}`);
    expect(await proves.curatorSigner(contextGraphId)).toBeNull();
  }, 60_000);
});
