// SPDX-License-Identifier: Apache-2.0
/**
 * The agent's side of a listed member's join (#2862): whom it asks, which agent
 * it joins with, how it reads its own requests, and what it remembers of them.
 */
import { describe, expect, it, vi } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { peerIdFromPrivateKey } from '@libp2p/peer-id';
import { ethers } from 'ethers';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { DKGAgent } from '../src/index.js';
import { curatorPeerCandidates } from '../src/curator-peer-candidates.js';
import { JOIN_DELEGATION_VALIDITY_MS } from '../src/dkg-agent-constants.js';
import { ListedMemberJoinMethods } from '../src/dkg-agent-listed-member-join.js';
import { joinRequestOfUser } from '../src/requester-join-policy.js';
import {
  requesterJoinStateRows, requesterJoinStateSubject, REQUESTER_JOIN_STATE_GRAPH, type RequesterJoinRequestSummary,
} from '../src/requester-join-state-record.js';
import {
  always, connect, eventually, intentsOf, isApproved, joinMessagesOf, joinState, messengerOf, privateGraph, received, restartNode, savedRows,
  share, sharedChain, shareKeyWith, sleep, startAutomatic, startNode, stopNodesAfterEach, storeAsEarlierVersion, storedJoinState, unconditionally,
} from './_helpers/listed-member-nodes.js';
import { nextRequestOf } from './_helpers/graph-lock-watch.js';

vi.mock('../src/requester-join-locks.js', async (importOriginal) => (
  (await import('./_helpers/graph-lock-watch.js')).watchGraphLock(await importOriginal())));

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

  it.each([
    ['pending', 'its name'], ['rejected', 'its name'], ['pending', 'the hash of its name, with capitals'], ['rejected', 'the hash of its name, with capitals'],
  ] as const)('goes by a %s request that an earlier version stored for the graph by %s', async (status, by) => {
    const { agent, address } = await startNode('Member', sharedChain());
    const graph = by === 'its name' ? `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign` : `0x${'AB'.repeat(32)}`;
    const generation = `0x${'a'.repeat(64)}`;
    await storeAsEarlierVersion(agent, graph, address, status, generation);
    expect(await joinState(agent, graph, address))
      .toEqual({ status, requestGeneration: generation, curatorPeerId: 'curator', origin: 'manual' });
    agent.requesterJoinStateCache().clear();
    expect(await agent.readRequesterJoinRequestSummaries(graph)).toEqual([{ agentAddress: address, status, agentChosenByUser: true }]);
    if (status === 'rejected') {
      expect(await startAutomatic(agent, graph, address, `0x${'b'.repeat(64)}`, 'curator'))
        .toEqual({ kind: 'decided', status });
    } else {
      // Nothing is subscribed: only the approval of a request the user sent holds then.
      expect(await agent.decideRequesterJoinRequest(graph, address, generation, 'approved', 'curator'))
        .toMatchObject({ kind: 'approved', subscription: { syncMode: 'always-on' } });
      expect(await storedJoinState(agent, graph, address)).toMatchObject({ status: 'approved' });
    }
    await agent.clearRequesterJoinRequestState(graph, address);
    expect(await storedJoinState(agent, graph, address)).toBeNull();
  }, 60_000);

  it.each([
    ['with capitals', 'cleared by the hash in small letters'],
    ['with capitals', 'approved by the same hash and cleared by the one in small letters'],
    ['with some capitals', 'approved by the same hash and cleared by the one in small letters'],
    ['with capitals', 'replaced and cleared by the hash in small letters'],
  ])('keeps no request of an earlier version by the hash %s once it is %s', async (_, how) => {
    const chain = sharedChain();
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    const { address } = member;
    const [typed, hash] = [`0x${(_ === 'with capitals' ? 'AB' : 'Ab').repeat(32)}`, `0x${'ab'.repeat(32)}`];
    const generation = `0x${'a'.repeat(64)}`;
    await storeAsEarlierVersion(member.agent, typed, address, 'pending', generation);
    if (how.startsWith('approved')) {
      expect(await member.agent.decideRequesterJoinRequest(typed, address, generation, 'approved', 'curator')).toMatchObject({ kind: 'approved' });
      expect(await storedJoinState(member.agent, hash, address)).toMatchObject({ status: 'approved' });
    } else if (how.startsWith('replaced')) {
      await member.agent.setRequesterJoinRequestPending(hash, address, `0x${'b'.repeat(64)}`, 'curator');
    }
    await member.agent.clearRequesterJoinRequestState(hash, address);
    member = await restartNode(member, chain, saved);
    expect(await joinState(member.agent, typed, address)).toBeNull();
    expect(await joinState(member.agent, hash, address)).toBeNull();
  }, 60_000);

  it('goes by the newer request beside one of an earlier version by the hash with capitals, whichever the store names first', async () => {
    const { agent, address } = await startNode('Member', sharedChain());
    const [capitals, hash] = [`0x${'AB'.repeat(32)}`, `0x${'ab'.repeat(32)}`];
    const requestGeneration = `0x${'b'.repeat(64)}`;
    await agent.setRequesterJoinRequestPending(hash, address, requestGeneration, 'curator');
    await storeAsEarlierVersion(agent, capitals, address, 'pending', `0x${'a'.repeat(64)}`);
    expect(await storedJoinState(agent, capitals, address)).toMatchObject({ requestGeneration });
    const store = Reflect.get(agent, 'store') as { query(...args: unknown[]): Promise<{ bindings?: unknown[] }> };
    const query = store.query.bind(store);
    vi.spyOn(store, 'query').mockImplementation(async (...args) => {
      const found = await query(...args);
      return { ...found, bindings: found.bindings?.toReversed() };
    });
    expect(await storedJoinState(agent, capitals, address)).toMatchObject({ requestGeneration });
  }, 60_000);

  it.each([1, 2])('still goes by the newer one when clearing both fails at write %i', async (failing) => {
    const { agent, address } = await startNode('Member', sharedChain());
    const [capitals, hash] = [`0x${'AB'.repeat(32)}`, `0x${'ab'.repeat(32)}`];
    const requestGeneration = `0x${'b'.repeat(64)}`;
    await agent.setRequesterJoinRequestPending(hash, address, requestGeneration, 'curator');
    await storeAsEarlierVersion(agent, capitals, address, 'pending', `0x${'a'.repeat(64)}`);
    const store = Reflect.get(agent, 'store') as Required<Pick<TripleStore, 'deleteByPatternWithoutCount'>>;
    const remove = store.deleteByPatternWithoutCount.bind(store);
    let writes = 0;
    const removals = vi.spyOn(store, 'deleteByPatternWithoutCount').mockImplementation(async (...args) => {
      if (args[0].graph === REQUESTER_JOIN_STATE_GRAPH && ++writes === failing) throw new Error('the disk is full');
      return remove(...args);
    });
    await expect(agent.clearRequesterJoinRequestState(hash, address)).rejects.toThrow('the disk is full');
    removals.mockRestore();
    // The node that still runs goes by the same one as after a restart.
    for (const read of [joinState, storedJoinState]) {
      for (const id of [hash, capitals]) expect(await read(agent, id, address)).toMatchObject({ requestGeneration });
    }
  }, 60_000);

  it('has one request of an agent for a graph, however the hash of its name is written', async () => {
    const { agent, address } = await startNode('Member', sharedChain());
    const [capitals, hash] = [`0x${'AB'.repeat(32)}`, `0x${'ab'.repeat(32)}`];
    const generation = `0x${'a'.repeat(64)}`;
    await agent.setRequesterJoinRequestPending(capitals, address, generation, 'curator');
    expect(await storedJoinState(agent, hash, address)).toMatchObject({ status: 'pending', requestGeneration: generation });
    agent.requesterJoinStateCache().clear();
    expect(await agent.readRequesterJoinRequestSummaries(hash)).toMatchObject([{ agentAddress: address, status: 'pending' }]);
    expect(await agent.decideRequesterJoinRequest(hash, address, generation, 'approved', 'curator')).toMatchObject({ kind: 'approved' });
    expect(await storedJoinState(agent, capitals, address)).toMatchObject({ status: 'approved' });
    // Two names that differ in that are two graphs.
    const wallet = ethers.Wallet.createRandom().address.toLowerCase();
    for (const other of [`${wallet}/Notes`, `0x${wallet.slice(2).toUpperCase()}/NOTES`]) await agent.setRequesterJoinRequestPending(other, address, generation, 'curator');
    expect(await storedJoinState(agent, `${wallet}/notes`, address)).toBeNull();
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
      expect(now).toEqual({ ...first, origin: 'manual-retry', sentAt: expect.any(Number) });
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
    const begun: boolean[] = [];
    let asked: ReturnType<typeof agent.forwardJoinRequest> | undefined;
    const read = agent.readRequesterJoinRequestSummaries.bind(agent);
    vi.spyOn(agent, 'readRequesterJoinRequestSummaries').mockImplementationOnce(async (...args) => {
      const before = await read(...args);
      asked = agent.forwardJoinRequest(contextGraphId, byHand, 'second', curator.agent.peerId);
      await byUser.isWaiting;
      begun.push(byUser.hasBegun());
      return before;
    });
    await agent.rememberApprovedAgent(contextGraphId, address, () => false);
    expect(begun, 'it waits for the approval').toEqual([false]);
    expect(await asked).toMatchObject({ delivered: 1 });
    expect(byUser.hasBegun()).toBe(true);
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
      // Whether the user's request had the lock when the node fetched the graph.
      const recovered: boolean[] = [];
      vi.spyOn(agent, 'recoverPendingJoinApprovalMetadata').mockImplementation(async () => { recovered.push(byUser.hasBegun()); });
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
      expect(byUser.hasBegun()).toBe(true);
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
