// SPDX-License-Identifier: Apache-2.0
/**
 * What the user chose, across a join the node does by itself (#2862): another
 * agent, a rejection, another way to subscribe, or leaving the graph, at any
 * step of the join and after a restart.
 */
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { DKGEvent, PROTOCOL_JOIN_REQUEST } from '@origintrail-official/dkg-core';
import type { ContextGraphSubscriptionRecord, DKGAgent } from '../src/index.js';
import {
  always, aMinuteLater, answerOf, connect, eventually, intentsOf, isApproved, joinMessagesOf, joinState,
  logOf, messengerOf, nextRequestOf, privateGraph, proofQuestionsOf, received, savedRows, share, sharedChain, startAutomatic,
  startNode, subscribeAndLook, stopNodesAfterEach, unconditionally, withoutChain,
} from './_helpers/listed-member-nodes.js';

stopNodesAfterEach();

describe('what the user chose, across a join the node does by itself', () => {
  it('asks again when the curator\'s node only stored the first request', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    const authority = withoutChain(curator.agent);
    const requests = joinMessagesOf(member.agent);
    const onDemand = { onChainId, syncMode: 'on-demand' as const };
    const forwarded = vi.spyOn(member.agent, 'forwardAutomaticJoinRequest');
    member.agent.subscribeToContextGraph(contextGraphId, onDemand);
    expect(await answerOf(forwarded)).toEqual({ kind: 'sent' });
    const first = await joinState(member.agent, contextGraphId, member.address);
    expect(first).toMatchObject({ status: 'pending', origin: 'automatic' });
    expect(await curator.agent.listPendingJoinRequests(contextGraphId)).toHaveLength(1);
    authority.mockRestore();
    aMinuteLater();
    member.agent.subscribeToContextGraph(contextGraphId, onDemand);
    expect(await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved))
      .toMatchObject({ status: 'approved', origin: 'automatic', requestGeneration: first!.requestGeneration });
    // The same request went out twice: stored at first, then approved.
    const sent = await eventually(requests, ([, second]) => second?.answer !== undefined);
    expect(sent.map(({ answer }) => answer)).toMatchObject([
      { delivered: true, response: { ok: true, status: 'pending' } },
      { delivered: true, response: { ok: true, status: 'approved' } },
    ]);
    expect(sent[1]!.message).toEqual(sent[0]!.message);
    expect(sent[0]!.message).toMatchObject({ requestGeneration: first!.requestGeneration });
    expect(await eventually(() => member.agent.hasConfirmedMetaState(contextGraphId), Boolean)).toBe(true);
    // Sent twice, but always the node's own choice, which asks for no more than the user did.
    expect(member.agent.subscribedContextGraphs.get(contextGraphId)).toMatchObject({ subscribed: true, syncMode: 'on-demand' });
  }, 90_000);

  it('lets a rejection stand that arrives while the node prepares to ask again', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    withoutChain(curator.agent);
    const state = () => joinState(member.agent, contextGraphId, member.address);
    const forwarded = vi.spyOn(member.agent, 'forwardAutomaticJoinRequest');
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await answerOf(forwarded)).toEqual({ kind: 'sent' });
    const first = await state();
    expect(first).toMatchObject({ status: 'pending', origin: 'automatic' });

    let publish!: () => void;
    const held = new Promise<void>((resolve) => { publish = resolve; });
    const profile = vi.spyOn(member.agent, 'ensureProfilePublished').mockImplementation(() => held);
    const requests = joinMessagesOf(member.agent);
    const logged = logOf(member.agent, contextGraphId);
    forwarded.mockClear();
    aMinuteLater();
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(() => profile.mock.calls.length, (count) => count > 0)).toBe(1);
    await curator.agent.rejectJoinRequest(contextGraphId, member.address, curator.address);
    const rejected = await eventually(state, (current) => current?.status === 'rejected');
    expect(rejected).toEqual({ ...first, status: 'rejected' });
    publish();
    expect(await answerOf(forwarded)).toEqual({ kind: 'decided', status: 'rejected' });
    expect(await state()).toEqual(rejected);
    expect(requests()).toEqual([]);
    expect(logged()).not.toContainEqual(expect.stringContaining('did not take its request'));
    expect(intentsOf(member.agent).has(contextGraphId)).toBe(false);

    // The user can still ask again.
    expect(await member.agent.forwardJoinRequest(
      contextGraphId, await member.agent.signJoinRequest(contextGraphId), 'member', curator.agent.peerId,
    )).toMatchObject({ delivered: 1 });
    expect(requests()).toHaveLength(1);
    expect(await state()).toMatchObject({ status: 'pending' });
  }, 90_000);

  it.each([
    ['takes a rejection that is still on its way when the node sends the request again', 'node'],
    ['lets the user ask again before that rejection arrives', 'user'],
  ] as const)('%s', async (_what, by) => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    withoutChain(curator.agent);
    const state = () => joinState(member.agent, contextGraphId, member.address);
    const requests = joinMessagesOf(member.agent);
    const forwarded = vi.spyOn(member.agent, 'forwardAutomaticJoinRequest');
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await answerOf(forwarded)).toEqual({ kind: 'sent' });
    const first = (await state())!;

    const notify = curator.agent.notifyJoinRejection.bind(curator.agent);
    const held = vi.spyOn(curator.agent, 'notifyJoinRejection').mockImplementationOnce(async () => {});
    await curator.agent.rejectJoinRequest(contextGraphId, member.address, curator.address);
    expect(held.mock.calls).toEqual([[contextGraphId, member.address, first.requestGeneration]]);
    aMinuteLater();
    forwarded.mockClear();
    if (by === 'node') {
      // The curator's node is out of reach just then, so the request waits for it.
      vi.spyOn(messengerOf(member.agent), 'sendReliable').mockResolvedValueOnce({ delivered: false, error: 'out of reach' });
      member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
      expect(await answerOf(forwarded)).toEqual({ kind: 'sent' });
      expect(requests()).toMatchObject([{ answer: { delivered: true } }, { answer: { delivered: false } }]);
    } else {
      expect(await member.agent.forwardJoinRequest(
        contextGraphId, await member.agent.signJoinRequest(contextGraphId), 'member', curator.agent.peerId,
      )).toMatchObject({ delivered: 1 });
    }
    expect(requests()).toHaveLength(2);
    const second = (await state())!;
    expect(second).toMatchObject({ status: 'pending', origin: by === 'node' ? 'automatic' : 'manual' });
    expect(second.sentAt).toBeGreaterThan(first.sentAt!);
    expect(second.requestGeneration === first.requestGeneration).toBe(by === 'node');

    await notify(contextGraphId, member.address, first.requestGeneration);
    expect(await state()).toEqual(by === 'node' ? { ...second, status: 'rejected' } : second);
    if (by === 'user') return;
    // It is final for the node.
    await subscribeAndLook(
      member.agent, contextGraphId, onChainId, { kind: 'listed', agents: [member.address] }, 'rejected the join request',
    );
    expect(requests()).toHaveLength(2);
  }, 90_000);

  it('keeps a request rejected that the node sends again, also once the curator\'s node can read the list', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    const authority = withoutChain(curator.agent);
    const state = () => joinState(member.agent, contextGraphId, member.address);
    const requests = joinMessagesOf(member.agent);
    const forwarded = vi.spyOn(member.agent, 'forwardAutomaticJoinRequest');
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await answerOf(forwarded)).toEqual({ kind: 'sent' });
    const first = (await state())!;
    // The member's node never gets the notice of the rejection.
    const notice = vi.spyOn(curator.agent, 'notifyJoinRejection').mockImplementation(async () => {});
    await curator.agent.rejectJoinRequest(contextGraphId, member.address, curator.address);
    authority.mockRestore();
    expect(await state()).toEqual(first);

    aMinuteLater();
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    // The answer tells it, instead of an approval of a request that the curator rejected.
    expect(await eventually(state, (current) => current?.status !== 'pending'))
      .toMatchObject({ status: 'rejected', requestGeneration: first.requestGeneration });
    expect(await eventually(requests, ([, second]) => second?.answer !== undefined)).toMatchObject([
      { answer: { response: { ok: true, status: 'pending' } } },
      { answer: { response: {
        ok: false, error: expect.stringContaining('already rejected'), rejectedGeneration: first.requestGeneration,
      } } },
    ]);
    expect(notice).toHaveBeenCalledTimes(1);
    expect(await curator.agent.getStoredJoinRequestGeneration(contextGraphId, member.address, 'rejected'))
      .toBe(first.requestGeneration);
    expect(member.agent.subscribedContextGraphs.get(contextGraphId)?.pendingMeta).not.toBe(true);

    // A request the user makes is a new one, and their agent is on the list.
    expect(await member.agent.forwardJoinRequest(
      contextGraphId, await member.agent.signJoinRequest(contextGraphId), 'member', curator.agent.peerId,
    )).toMatchObject({ delivered: 1, alreadyMember: true });
    expect(await eventually(state, isApproved)).toMatchObject({ status: 'approved', origin: 'manual' });
  }, 90_000);

  it('ends a request that a node of the curator rejected when its answer comes before its notice', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const other = await startNode('Other', chain);
    const { agent, address } = await startNode('Member', chain);
    for (const node of [curator, other]) await connect(agent, node.agent);
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, { allowedAgents: [address] });
    withoutChain(curator.agent);
    agent.setContextGraphSubscription(contextGraphId, { subscribed: true, synced: false });
    const state = () => joinState(agent, contextGraphId, address);
    const delegation = await agent.signJoinRequest(contextGraphId, address);
    const sendByHand = (to: string) => agent.forwardJoinRequest(contextGraphId, delegation, undefined, to);
    expect(await sendByHand(curator.agent.peerId)).toMatchObject({ delivered: 1 });
    const notify = curator.agent.notifyJoinRejection.bind(curator.agent);
    vi.spyOn(curator.agent, 'notifyJoinRejection').mockImplementation(async () => {});
    await curator.agent.rejectJoinRequest(contextGraphId, address, curator.address);
    // The user sends the same request to another node, which alone may decide it from then on.
    vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValueOnce({
      delivered: true, response: new TextEncoder().encode(JSON.stringify({ ok: true, status: 'pending' })),
    });
    expect(await sendByHand(other.agent.peerId)).toMatchObject({ delivered: 1 });
    const asked = (await state())!;
    expect(asked).toMatchObject({ status: 'pending', origin: 'manual', curatorPeerId: other.agent.peerId });
    expect(asked.sentToPeerIds).toBeUndefined();

    const told = vi.spyOn(agent.eventBus, 'emit');
    const rejections = () => told.mock.calls.filter(([event]) => event === DKGEvent.JOIN_REJECTED).map(([, data]) => data);
    expect(await agent.forwardAutomaticJoinRequest(contextGraphId, address, curator.agent.peerId, unconditionally))
      .toEqual({ kind: 'decided', status: 'rejected' });
    const rejected = await state();
    expect(rejected).toEqual({
      ...asked, status: 'rejected', origin: 'manual-retry', sentAt: expect.any(Number),
      curatorPeerId: curator.agent.peerId, sentToPeerIds: [other.agent.peerId, curator.agent.peerId],
    });
    expect(intentsOf(agent).has(contextGraphId)).toBe(false);
    expect(rejections()).toEqual([{ contextGraphId, agentAddress: address, source: 'join-rejected' }]);
    await notify(contextGraphId, address, asked.requestGeneration);
    expect(await state()).toEqual(rejected);

    const requests = joinMessagesOf(agent);
    const before = requests().length;
    aMinuteLater();
    await subscribeAndLook(agent, contextGraphId, onChainId, { kind: 'listed', agents: [address] }, 'rejected the join request');
    expect(requests()).toHaveLength(before);
  }, 90_000);

  it.each([
    ['names no request', undefined, false],
    ['names another request', `0x${'9'.repeat(64)}`, false],
    ['names it, but the store is busy', 'its own', true],
  ])('leaves a request open when the refusal of it %s', async (_what, named, busy) => {
    const { agent, address } = await startNode('Member', sharedChain());
    const [one, two] = await Promise.all(['One', 'Two'].map((name) => startNode(name, sharedChain())));
    for (const node of [one!, two!]) await connect(agent, node.agent);
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const answer = (body: object) => ({ delivered: true, response: new TextEncoder().encode(JSON.stringify(body)) });
    const send = (to: string) => agent.forwardAutomaticJoinRequest(graph, address, to, unconditionally);
    const sent = vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValueOnce(answer({ ok: true, status: 'pending' }));
    await send(one!.agent.peerId);
    const asked = (await joinState(agent, graph, address))!;
    sent.mockResolvedValueOnce(answer({
      ok: false, error: 'refused', rejectedGeneration: busy ? asked.requestGeneration : named,
    }));
    if (busy) vi.spyOn(agent, 'decideRequesterJoinRequest').mockRejectedValueOnce(new Error('store busy'));
    // A rejection it could not store is no failure of the curator's node, and the next request is told the same.
    expect(await send(two!.agent.peerId)).toEqual(busy ? { kind: 'decided', status: 'rejected' }
      : { kind: 'failed', reason: 'refused' });
    expect(await joinState(agent, graph, address)).toEqual(asked);
  }, 60_000);

  it('leaves it to the user to ask anew when the key changed after a rejection that the node did not learn of', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    const authority = withoutChain(curator.agent);
    const state = () => joinState(member.agent, contextGraphId, member.address);
    const rejectedAtCurator = () => curator.agent.getStoredJoinRequestGeneration(contextGraphId, member.address, 'rejected');
    const requests = joinMessagesOf(member.agent);
    const forwarded = vi.spyOn(member.agent, 'forwardAutomaticJoinRequest');
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await answerOf(forwarded)).toEqual({ kind: 'sent' });
    const first = (await state())!;
    const notify = curator.agent.notifyJoinRejection.bind(curator.agent);
    vi.spyOn(curator.agent, 'notifyJoinRejection').mockImplementationOnce(async () => {});
    await curator.agent.rejectJoinRequest(contextGraphId, member.address, curator.address);
    // From here on the curator's node would approve any new request of this agent, which is still on the list.
    authority.mockRestore();
    const memberChain = Reflect.get(member.agent, 'chain') as object;
    Object.assign(memberChain, { signerAddress: ethers.Wallet.createRandom().address });

    aMinuteLater();
    await subscribeAndLook(
      member.agent, contextGraphId, onChainId, { kind: 'listed', agents: [member.address] }, 'cannot send that request again',
    );
    expect(requests()).toHaveLength(1);
    expect(await state()).toEqual(first);
    expect(await rejectedAtCurator()).toBe(first.requestGeneration);

    // The late notice still meets the request it is about.
    await notify(contextGraphId, member.address, first.requestGeneration);
    expect(await state()).toEqual({ ...first, status: 'rejected' });
    expect(await member.agent.forwardJoinRequest(
      contextGraphId, await member.agent.signJoinRequest(contextGraphId), 'member', curator.agent.peerId,
    )).toMatchObject({ delivered: 1, alreadyMember: true });
    expect(await eventually(state, isApproved)).toMatchObject({ status: 'approved', origin: 'manual' });
    expect(await rejectedAtCurator()).toBeNull();
  }, 90_000);

  it('keeps the graph when the approved request reaches the curator once more', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    const confirmed = () => eventually(() => member.agent.awaitsSubscribedMetadata(contextGraphId), (waits) => !waits, 40_000);
    const sent = vi.spyOn(messengerOf(member.agent), 'sendReliable');
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved))
      .toMatchObject({ status: 'approved' });
    expect(await confirmed()).toBe(false);
    const approved = await joinState(member.agent, contextGraphId, member.address);
    // As from the outbox, for a first copy whose answer was lost.
    const approvals = joinMessagesOf(curator.agent);
    await messengerOf(member.agent).sendReliable(...sent.mock.calls[0]!);
    expect(await eventually(approvals, ([again]) => again?.answer !== undefined)).toMatchObject([{
      message: { type: 'join-approved', requestGeneration: approved!.requestGeneration },
      answer: { delivered: true, response: { ok: true } },
    }]);
    expect(await confirmed()).toBe(false);
    expect(await joinState(member.agent, contextGraphId, member.address)).toEqual(approved);
    await share(curator.agent, contextGraphId, 'after');
    expect(await received(member.agent, contextGraphId, 'after')).toEqual(['"after"']);
  }, 120_000);

  it('gives way to the join by hand of another agent while the node publishes its profile', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { agentAddress: second } = await member.agent.registerAgent('second', { framework: 'test' });
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    let publish!: () => void;
    const held = new Promise<void>((resolve) => { publish = resolve; });
    const profile = vi.spyOn(member.agent, 'ensureProfilePublished').mockImplementation(() => held);
    const requests = joinMessagesOf(member.agent);
    const logged = logOf(member.agent, contextGraphId);
    const joined = vi.spyOn(member.agent, 'sendListedMemberJoin');
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(() => profile.mock.calls.length, (count) => count > 0)).toBe(1);
    expect(await member.agent.forwardJoinRequest(
      contextGraphId, await member.agent.signJoinRequest(contextGraphId, second), 'second', curator.agent.peerId,
    )).toMatchObject({ delivered: 1 });
    publish();
    expect(await answerOf(joined)).toEqual({ kind: 'superseded' });
    expect(await joinState(member.agent, contextGraphId, member.address)).toBeNull();
    // The next attempt tells the user why the listed agent does not join.
    const notice = `Agent ${second} asked to join`;
    expect(await eventually(logged, (messages) => messages.some((message) => message.includes(notice))))
      .toContainEqual(expect.stringContaining(notice));
    expect(requests().map(({ message }) => message.delegation.agentAddress)).toEqual([second]);
    expect(await joinState(member.agent, contextGraphId, second)).toMatchObject({ status: 'pending' });
    expect(intentsOf(member.agent).get(contextGraphId)).toBe(second.toLowerCase());
  }, 90_000);

  it.each(['readRequesterJoinRequestSummaries', 'rememberJoinIntent'] as const)(
    'keeps the graph with the agent the user asked for last, when they ask while the node is at %s', async (step) => {
      const chain = sharedChain();
      const curator = await startNode('Curator', chain);
      const { agent, address } = await startNode('Member', chain);
      await connect(agent, curator.agent);
      const { agentAddress: second } = await agent.registerAgent('second', { framework: 'test' });
      const { contextGraphId } = await privateGraph(curator.agent, curator.address, {});
      const requests = joinMessagesOf(agent);
      let reach!: () => void;
      let goOn!: () => void;
      const reached = new Promise<void>((resolve) => { reach = resolve; });
      const released = new Promise<void>((resolve) => { goOn = resolve; });
      const pause = async () => { reach(); await released; };
      if (step === 'rememberJoinIntent') {
        const remember = agent.rememberJoinIntent.bind(agent);
        vi.spyOn(agent, step).mockImplementationOnce(async (...args) => { await pause(); return remember(...args); });
      } else {
        // What it has read is out of date once the user asks.
        const read = agent.readRequesterJoinRequestSummaries.bind(agent);
        vi.spyOn(agent, step).mockImplementationOnce(async (...args) => {
          const known = await read(...args);
          await pause();
          return known;
        });
      }
      const automatic = agent.forwardAutomaticJoinRequest(
        contextGraphId, address, curator.agent.peerId, { isNext: (known) => known.length === 0, isWanted: always },
      );
      await reached;
      const byUser = nextRequestOf(agent);
      const byHand = agent.forwardJoinRequest(
        contextGraphId, await agent.signJoinRequest(contextGraphId, second), 'second', curator.agent.peerId,
      );
      await byUser.isWaiting;
      expect(byUser.isOnRecord(), 'it waits for its turn').toBe(false);
      goOn();
      expect(await automatic).toEqual({ kind: 'sent' });
      expect(await byHand).toMatchObject({ delivered: 1 });
      expect(requests()).toHaveLength(2);
      expect(intentsOf(agent).get(contextGraphId)).toBe(second.toLowerCase());
    }, 60_000,
  );

  it('leaves a request the rest of its time across a restart, and takes the approval of it', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    const before = await startNode('Member', chain, saved);
    await connect(before.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [before.address] },
    );
    const authority = withoutChain(curator.agent);
    const forwarded = vi.spyOn(before.agent, 'forwardAutomaticJoinRequest');
    const start = Date.now();
    before.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await answerOf(forwarded)).toEqual({ kind: 'sent' });
    const asked = await joinState(before.agent, contextGraphId, before.address);
    expect(asked).toMatchObject({ status: 'pending', origin: 'automatic', sentAt: expect.any(Number), issuedAtMs: expect.any(Number) });
    expect(asked!.sentAt).toBeGreaterThanOrEqual(start);
    await before.agent.stop();

    let logged!: ReturnType<typeof logOf>;
    let requests!: ReturnType<typeof joinMessagesOf>;
    const after = await startNode('Member', chain, {
      wallet: before.wallet, dataDir: before.dataDir, ...saved,
      beforeStart: (agent) => { logged = logOf(agent, contextGraphId); },
    });
    requests = joinMessagesOf(after.agent);
    // The time in the store is the one from before the restart, whichever way it is read.
    after.agent.requesterJoinStateCache().clear();
    expect(await after.agent.readRequesterJoinRequestSummaries(contextGraphId, [after.address]))
      .toEqual([{ agentAddress: after.address, status: 'pending', agentChosenByUser: false, sentAt: asked!.sentAt }]);
    expect(await joinState(after.agent, contextGraphId, after.address)).toEqual(asked);
    await connect(after.agent, curator.agent);
    const waits = 'its join request has just been sent';
    expect(await eventually(logged, (messages) => messages.some((message) => message.includes(waits))))
      .toContainEqual(expect.stringContaining(waits));
    expect(await joinState(after.agent, contextGraphId, after.address)).toEqual(asked);
    authority.mockRestore();
    await curator.agent.approveJoinRequest(contextGraphId, after.address, curator.address);
    expect(await eventually(() => joinState(after.agent, contextGraphId, after.address), isApproved))
      .toMatchObject({ status: 'approved', requestGeneration: asked!.requestGeneration });
    expect(await eventually(() => after.agent.hasConfirmedMetaState(contextGraphId), Boolean)).toBe(true);
    expect(requests()).toEqual([]);
  }, 120_000);

  it.each([['the node', 'automatic'], ['the user', 'manual-retry']] as const)(
    'sends the open request of before a restart again once its time is over, as %s sent it', async (by, origin) => {
      const chain = sharedChain();
      const curator = await startNode('Curator', chain);
      const saved = savedRows();
      const before = await startNode('Member', chain, saved);
      await connect(before.agent, curator.agent);
      const { contextGraphId, onChainId } = await privateGraph(
        curator.agent, curator.address, { allowedAgents: [before.address] },
      );
      // The curator's node only stores it, both times.
      const authority = withoutChain(curator.agent);
      const firstOf = (read: ReturnType<typeof joinMessagesOf>) => (
        eventually(read, ([message]) => message?.answer !== undefined, 40_000)
      );
      const requests = joinMessagesOf(before.agent);
      if (by === 'the user') {
        await before.agent.forwardJoinRequest(
          contextGraphId, await before.agent.signJoinRequest(contextGraphId), before.agent.nodeName, curator.agent.peerId,
        );
      }
      before.agent.subscribeToContextGraph(contextGraphId, { onChainId });
      const [asked, ...more] = await firstOf(requests);
      expect(asked).toMatchObject({ to: curator.agent.peerId, answer: { delivered: true, response: { ok: true, status: 'pending' } } });
      expect(more).toEqual([]);
      const open = (await joinState(before.agent, contextGraphId, before.address))!;
      expect(open).toMatchObject({ status: 'pending', requestGeneration: asked!.message.requestGeneration });
      await before.agent.stop();

      aMinuteLater();
      const after = await startNode('Member', chain, { wallet: before.wallet, dataDir: before.dataDir, ...saved });
      const requestsAfter = joinMessagesOf(after.agent);
      // Only now is a node of the curator in reach.
      await connect(after.agent, curator.agent);
      const [again, ...others] = await firstOf(requestsAfter);
      expect(others).toEqual([]);
      // The delegation with its signature, and the generation that the curator's node knows it by.
      expect(again!.message).toEqual(asked!.message);
      expect(again).toMatchObject({ to: curator.agent.peerId, answer: { response: { ok: true, status: 'pending' } } });
      const state = () => joinState(after.agent, contextGraphId, after.address);
      const kept = await state();
      expect(kept).toEqual({ ...open, origin, sentAt: expect.any(Number) });
      expect(kept!.sentAt).toBeGreaterThan(open.sentAt!);
      expect(await curator.agent.listPendingJoinRequests(contextGraphId)).toHaveLength(1);
      authority.mockRestore();
      await curator.agent.approveJoinRequest(contextGraphId, after.address, curator.address);
      expect(await eventually(state, isApproved)).toMatchObject({ status: 'approved', requestGeneration: open.requestGeneration });
      expect(await eventually(() => after.agent.hasConfirmedMetaState(contextGraphId), Boolean)).toBe(true);
    }, 120_000,
  );

  it.each(['approved', 'rejected'] as const)(
    'judges a repeated request under the lock that records a decision: %s stands, except when the user asks', async (status) => {
      const { agent, address } = await startNode('Member', sharedChain());
      const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
      const generation = (digit: number) => `0x${String(digit).repeat(64)}`;
      const ask = (digit: number) => startAutomatic(agent, graph, address, generation(digit), 'curator');
      agent.setContextGraphSubscription(graph, { subscribed: true, synced: false });
      expect(await ask(1)).toEqual({ kind: 'started', requestGeneration: generation(1), previous: null });
      const [decision, repeated] = await Promise.all([
        agent.decideRequesterJoinRequest(graph, address, generation(1), status, 'curator'), ask(2),
      ]);
      expect(decision).toMatchObject({ kind: status });
      expect(repeated).toEqual({ kind: 'decided', status });
      const decided = await joinState(agent, graph, address);
      expect(decided).toMatchObject({ status, requestGeneration: generation(1) });
      expect(await agent.setRequesterJoinRequestPending(graph, address, generation(3), 'curator'))
        .toEqual({ kind: 'started', requestGeneration: generation(3), previous: decided });
      expect(await joinState(agent, graph, address)).toMatchObject({ status: 'pending', requestGeneration: generation(3) });
    }, 60_000);

  it.each([
    ['takes', 'the node'], ['does not take', 'the user'],
  ])('%s, after a restart, the decision of the first of two curator nodes that %s sent its request to', async (_takes, by) => {
    const byNode = by === 'the node';
    const chain = sharedChain();
    const [one, two, stranger] = await Promise.all(['One', 'Two', 'Stranger'].map((name) => startNode(name, chain)));
    const saved = savedRows();
    const before = await startNode('Member', chain, saved);
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    vi.spyOn(messengerOf(before.agent), 'sendReliable')
      .mockResolvedValue({ delivered: true, response: new TextEncoder().encode(JSON.stringify({ ok: true, status: 'pending' })) });
    const delegation = await before.agent.signJoinRequest(graph, before.address);
    for (const { agent } of [one!, two!]) {
      await connect(before.agent, agent);
      if (byNode) await before.agent.forwardAutomaticJoinRequest(graph, before.address, agent.peerId, unconditionally);
      else await before.agent.forwardJoinRequest(graph, delegation, undefined, agent.peerId);
    }
    const asked = (await joinState(before.agent, graph, before.address))!;
    expect(asked).toMatchObject({ status: 'pending', curatorPeerId: two!.agent.peerId });
    await before.agent.stop();

    const { agent, address } = await startNode('Member', chain, { wallet: before.wallet, dataDir: before.dataDir, ...saved });
    const reject = async (from: DKGAgent) => {
      await connect(from, agent);
      const sent = await messengerOf(from).sendReliable(agent.peerId, PROTOCOL_JOIN_REQUEST, new TextEncoder().encode(JSON.stringify({
        type: 'join-rejected', contextGraphId: graph, agentAddress: address, requestGeneration: asked.requestGeneration,
      })));
      expect(sent).toMatchObject({ delivered: true });
      return joinState(agent, graph, address);
    };
    expect(await reject(stranger!.agent)).toEqual(asked);
    expect(await reject(one!.agent)).toEqual(byNode ? { ...asked, status: 'rejected', curatorPeerId: one!.agent.peerId } : asked);
    // The other one has the last word only while the request is open.
    expect(await reject(two!.agent)).toMatchObject({
      status: 'rejected', curatorPeerId: byNode ? one!.agent.peerId : two!.agent.peerId,
    });
  }, 120_000);

  it('keeps an on-demand subscription on demand, and fetches the graph again when it is subscribed after a restart', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const subscriptions = new Map<string, ContextGraphSubscriptionRecord>();
    const before = await startNode('Member', chain, { subscriptions });
    await connect(before.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [before.address] },
    );
    const onDemand = { onChainId, syncMode: 'on-demand' as const };
    // Approved, but the node stops before the metadata has arrived.
    const sync = vi.spyOn(before.agent, 'runImmediatePostApprovalSync').mockImplementation(() => new Promise(() => {}));
    before.agent.subscribeToContextGraph(contextGraphId, onDemand);
    expect(await eventually(() => joinState(before.agent, contextGraphId, before.address), isApproved))
      .toMatchObject({ status: 'approved', origin: 'automatic' });
    expect(await eventually(() => sync.mock.calls.length, (count) => count > 0)).toBe(1);
    expect(before.agent.subscribedContextGraphs.get(contextGraphId))
      .toMatchObject({ subscribed: true, syncMode: 'on-demand', pendingMeta: true });
    await before.agent.stop();
    expect([...subscriptions.keys()]).not.toContain(contextGraphId);

    const after = await startNode('Member', chain, { wallet: before.wallet, dataDir: before.dataDir, subscriptions });
    expect(after.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed).not.toBe(true);
    expect(await joinState(after.agent, contextGraphId, after.address)).toMatchObject({ status: 'approved', origin: 'automatic' });
    await connect(after.agent, curator.agent);
    const requests = joinMessagesOf(after.agent);
    after.agent.subscribeToContextGraph(contextGraphId, onDemand);
    expect(await eventually(() => after.agent.hasConfirmedMetaState(contextGraphId), Boolean, 40_000)).toBe(true);
    await share(curator.agent, contextGraphId, 'after');
    expect(await received(after.agent, contextGraphId, 'after')).toEqual(['"after"']);
    expect(requests()).toEqual([]);
    expect(after.agent.subscribedContextGraphs.get(contextGraphId)).toMatchObject({ subscribed: true, syncMode: 'on-demand' });
    expect([...subscriptions.keys()]).not.toContain(contextGraphId);
  }, 150_000);

  it.each([
    ['its own request was recorded', 'rememberJoinIntent'],
    ['the approval of it arrived', 'isTrustedJoinDecisionSender'],
    ['that approval was stored', 'persistJoinApprovalStateStrict'],
  ] as const)('keeps the graph with the agent the user asked for while %s', async (_when, step) => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const { agent, address } = await startNode('Member', chain);
    await connect(agent, curator.agent);
    const { agentAddress: second } = await agent.registerAgent('second', { framework: 'test' });
    const { contextGraphId } = await privateGraph(curator.agent, curator.address, { allowedAgents: [address] });
    agent.setContextGraphSubscription(contextGraphId, { subscribed: true, synced: false });
    const byHand = await agent.signJoinRequest(contextGraphId, second);
    const approvals = joinMessagesOf(curator.agent);
    const isPending = () => joinState(agent, contextGraphId, second).then((state) => state?.status === 'pending');
    let asked: Promise<unknown> | undefined;
    const run = (agent[step] as (...args: unknown[]) => Promise<unknown>).bind(agent);
    vi.spyOn(agent as unknown as Record<string, typeof run>, step).mockImplementationOnce(async (...args) => {
      asked = agent.forwardJoinRequest(contextGraphId, byHand, 'member', curator.agent.peerId);
      // While the node records its own request, the user's waits for its turn.
      if (step !== 'rememberJoinIntent') expect(await eventually(isPending, Boolean)).toBe(true);
      return run(...args);
    });
    await agent.forwardAutomaticJoinRequest(contextGraphId, address, curator.agent.peerId, unconditionally);
    expect(await eventually(approvals, ([first]) => first?.answer !== undefined)).toMatchObject([{
      message: { type: 'join-approved', agentAddress: address },
      answer: { type: 'fulfilled', delivered: true, response: { ok: true } },
    }]);
    expect(await asked).toMatchObject({ delivered: 1 });
    expect(await joinState(agent, contextGraphId, address)).toMatchObject({ status: 'approved', origin: 'automatic' });
    expect(await joinState(agent, contextGraphId, second)).toMatchObject({ status: 'pending' });
    expect(intentsOf(agent).get(contextGraphId)).toBe(second.toLowerCase());
    // The curator's user then approves the user's own request, and the graph arrives with that agent.
    await curator.agent.approveJoinRequest(contextGraphId, second, curator.address);
    expect(await eventually(() => joinState(agent, contextGraphId, second), isApproved)).toMatchObject({ status: 'approved' });
    expect(await eventually(() => agent.hasConfirmedMetaState(contextGraphId), Boolean, 40_000)).toBe(true);
    expect(intentsOf(agent).get(contextGraphId)).toBe(second.toLowerCase());
  }, 120_000);

  it.each(['signJoinRequest', 'rememberJoinIntent'] as const)(
    'sends nothing when the user unsubscribed while the node was at %s', async (step) => {
      const chain = sharedChain();
      const curator = await startNode('Curator', chain);
      const member = await startNode('Member', chain);
      await connect(member.agent, curator.agent);
      const { contextGraphId, onChainId } = await privateGraph(
        curator.agent, curator.address, { allowedAgents: [member.address] },
      );
      let reach!: () => void;
      let goOn!: () => void;
      const reached = new Promise<void>((resolve) => { reach = resolve; });
      const released = new Promise<void>((resolve) => { goOn = resolve; });
      const run = (member.agent[step] as (...args: unknown[]) => Promise<unknown>).bind(member.agent);
      const held = vi.spyOn(member.agent as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>, step)
        .mockImplementationOnce(async (...args) => {
          const result = await run(...args);
          reach();
          await released;
          return result;
        });
      const requests = joinMessagesOf(member.agent);
      const joined = vi.spyOn(member.agent, 'sendListedMemberJoin');
      member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
      await reached;
      expect(held).toHaveBeenCalledTimes(1);
      // At the later step the request is on record already, and has to be taken back.
      expect((await joinState(member.agent, contextGraphId, member.address))?.status)
        .toBe(step === 'signJoinRequest' ? undefined : 'pending');
      member.agent.unsubscribeFromContextGraph(contextGraphId);
      goOn();
      expect(await answerOf(joined)).not.toMatchObject({ kind: 'sent' });
      expect(requests()).toEqual([]);
      expect(await joinState(member.agent, contextGraphId, member.address)).toBeNull();
      expect(intentsOf(member.agent).has(contextGraphId)).toBe(false);
      expect(await curator.agent.listPendingJoinRequests(contextGraphId)).toEqual([]);
    }, 60_000,
  );

  it('sends nothing when the user unsubscribed while the node published its profile', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    const forwarded = vi.spyOn(member.agent, 'forwardAutomaticJoinRequest');
    const sent = vi.spyOn(member.agent, 'sendListedMemberJoin');
    vi.spyOn(member.agent, 'ensureProfilePublished').mockImplementation(async () => {
      member.agent.unsubscribeFromContextGraph(contextGraphId);
    });
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await answerOf(sent)).toEqual({ kind: 'failed', reason: 'the graph no longer waits for it' });
    expect(forwarded).not.toHaveBeenCalled();
    expect(await joinState(member.agent, contextGraphId, member.address)).toBeNull();
  }, 60_000);

  it.each([
    ['before the approval was decided', 'pending'],
    ['before it was stored', 'pending'],
    ['while it was stored', 'pending'],
    ['once it was stored', 'approved'],
  ] as const)('does not subscribe the graph again when the user left it %s', async (when, status) => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    const member = await startNode('Member', chain, saved);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    /** Leaves, and resolves once the stored subscription is gone. */
    const leave = async () => {
      member.agent.unsubscribeFromContextGraph(contextGraphId);
      await member.agent.enqueueContextGraphSubscriptionPersistWrite(contextGraphId, async () => {});
      expect(saved.subscriptions.get(contextGraphId)?.subscribed).not.toBe(true);
    };
    const approvals = joinMessagesOf(curator.agent);
    const decided = vi.spyOn(member.agent, 'decideRequesterJoinRequest');
    const isTrusted = member.agent.isTrustedJoinDecisionSender.bind(member.agent);
    const persist = member.agent.persistJoinApprovalStateStrict.bind(member.agent);
    if (when === 'before the approval was decided') {
      vi.spyOn(member.agent, 'isTrustedJoinDecisionSender').mockImplementation(async (...args) => {
        await leave();
        return isTrusted(...args);
      });
    } else {
      vi.spyOn(member.agent, 'persistJoinApprovalStateStrict').mockImplementation(async (...args) => {
        if (when === 'before it was stored') await leave();
        // Its own write waits until the approval's is done.
        const save = saved.subscriptions.set.bind(saved.subscriptions);
        if (when === 'while it was stored') {
          saved.subscriptions.set = (id, row) => {
            member.agent.unsubscribeFromContextGraph(contextGraphId);
            return save(id, row);
          };
        }
        await persist(...args).finally(() => { saved.subscriptions.set = save; });
        if (when === 'once it was stored') await leave();
      });
    }
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    const kind = when === 'before the approval was decided' ? 'withdrawn' : 'approved';
    expect(await answerOf(decided)).toMatchObject({ kind });
    // The curator's node has its answer, so it keeps no approval to send again.
    expect(await eventually(approvals, ([first]) => first?.answer !== undefined)).toMatchObject([{
      message: { type: 'join-approved', contextGraphId, agentAddress: member.address },
      answer: { type: 'fulfilled', delivered: true, response: { ok: true, skipped: true } },
    }]);
    expect(decided).toHaveBeenCalledTimes(1);
    expect(member.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed).not.toBe(true);
    expect(saved.subscriptions.get(contextGraphId)?.subscribed).not.toBe(true);
    expect([...saved.memberships.values()].filter(({ source }) => source === 'join-approved'))
      .toHaveLength(status === 'approved' ? 1 : 0);
    expect(await joinState(member.agent, contextGraphId, member.address)).toMatchObject({ status, origin: 'automatic' });

    await member.agent.stop();
    const after = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
    expect(after.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed).not.toBe(true);
    // The user can still come back to the graph; the request from before gets its time first.
    await connect(after.agent, curator.agent);
    aMinuteLater();
    after.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(() => after.agent.hasConfirmedMetaState(contextGraphId), Boolean, 40_000)).toBe(true);
    expect(await joinState(after.agent, contextGraphId, after.address)).toMatchObject({ status: 'approved' });
  }, 120_000);

  it('stores the approval anew when the user makes the subscription on-demand while it is stored', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    const member = await startNode('Member', chain, saved);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    const live = () => member.agent.subscribedContextGraphs.get(contextGraphId);
    const approvedMembers = () => [...saved.memberships.values()].filter(({ source }) => source === 'join-approved').length;
    const persist = member.agent.persistJoinApprovalStateStrict.bind(member.agent);
    const written: unknown[] = [];
    const atStart: unknown[] = [];
    const stored = vi.spyOn(member.agent, 'persistJoinApprovalStateStrict').mockImplementation(async (...args) => {
      await member.agent.enqueueContextGraphSubscriptionPersistWrite(contextGraphId, async () => {}); // What is queued.
      atStart.push([live()?.syncMode, saved.subscriptions.get(contextGraphId)?.subscribed === true, approvedMembers()]);
      const save = saved.subscriptions.set.bind(saved.subscriptions);
      if (atStart.length === 1) {
        saved.subscriptions.set = (id, row) => {
          saved.subscriptions.set = save;
          written.push(row);
          // A subscription for good ends only when the user leaves the graph.
          member.agent.unsubscribeFromContextGraph(contextGraphId);
          member.agent.subscribeToContextGraph(contextGraphId, { onChainId, syncMode: 'on-demand' });
          return save(id, row);
        };
      }
      await persist(...args);
    });
    const reopened = vi.spyOn(member.agent, 'restoreRequesterJoinDecisionAfterFailedApply');
    const approvals = joinMessagesOf(curator.agent);
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(() => member.agent.hasConfirmedMetaState(contextGraphId), Boolean, 40_000)).toBe(true);
    // Only a subscription for good is stored as one.
    expect(written).toMatchObject([{ id: contextGraphId, subscribed: true }]);
    // The first delivery fails, what it wrote is taken back, and the request is open again for the next one.
    expect(stored.mock.settledResults).toMatchObject([
      { type: 'rejected', value: { message: expect.stringContaining('changed its sync mode') } }, { type: 'fulfilled' },
    ]);
    expect(await Promise.all(reopened.mock.results.map(({ value }) => value))).toEqual([true]);
    expect(atStart).toEqual([['always-on', true, 0], ['on-demand', false, 0]]);
    // The curator's node sends its approval once, and the message is delivered again by itself.
    expect(await eventually(approvals, ([first]) => first?.answer !== undefined)).toMatchObject([{
      message: { type: 'join-approved', agentAddress: member.address }, answer: { delivered: true, response: { ok: true } },
    }]);
    expect(await joinState(member.agent, contextGraphId, member.address)).toMatchObject({ status: 'approved', origin: 'automatic' });
    expect(approvedMembers()).toBe(1);
    expect(live()).toMatchObject({ subscribed: true, syncMode: 'on-demand' });
    expect(saved.subscriptions.get(contextGraphId)?.subscribed).not.toBe(true);
    await member.agent.stop();
    const after = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
    expect(after.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed).not.toBe(true);
    expect(saved.subscriptions.get(contextGraphId)?.subscribed).not.toBe(true);
  }, 120_000);

  it('still subscribes for good after a join by hand, also one the node sends again', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    const member = await startNode('Member', chain, saved);
    await connect(member.agent, curator.agent);
    const { contextGraphId } = await privateGraph(curator.agent, curator.address, {});
    const request = async () => [
      contextGraphId, await member.agent.signJoinRequest(contextGraphId), 'member', curator.agent.peerId,
    ] as const;
    const byNode = () => member.agent.forwardAutomaticJoinRequest(
      contextGraphId, member.address, curator.agent.peerId, unconditionally,
    );
    const state = () => joinState(member.agent, contextGraphId, member.address);
    await byNode();
    expect(await state()).toMatchObject({ status: 'pending', origin: 'automatic' });
    await member.agent.forwardJoinRequest(...await request());
    expect(await state()).toMatchObject({ status: 'pending', origin: 'manual' });
    // What the node sends for an on-demand subscription is still the user's request, which asks for more.
    member.agent.setContextGraphSubscription(contextGraphId, { subscribed: true, synced: false, syncMode: 'on-demand' });
    await byNode();
    expect(await state()).toMatchObject({ status: 'pending', origin: 'manual-retry' });
    expect(saved.subscriptions.has(contextGraphId)).toBe(false);
    // The node stops before the metadata has arrived, whose sync would store the subscription as well.
    const sync = vi.spyOn(member.agent, 'runImmediatePostApprovalSync').mockImplementation(() => new Promise(() => {}));
    await curator.agent.approveJoinRequest(contextGraphId, member.address, curator.address);
    expect(await eventually(state, isApproved)).toMatchObject({ status: 'approved' });
    expect(await eventually(() => member.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed, Boolean)).toBe(true);
    expect(member.agent.subscribedContextGraphs.get(contextGraphId)).toMatchObject({ syncMode: 'always-on' });
    expect(await eventually(() => sync.mock.calls.length, (count) => count > 0)).toBe(1);
    await member.agent.stop();

    // The approval alone brings the graph back: nobody subscribes it again.
    const after = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
    expect(await eventually(() => after.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed, Boolean)).toBe(true);
    expect(after.agent.subscribedContextGraphs.get(contextGraphId)).toMatchObject({ syncMode: 'always-on', pendingMeta: true });
    await connect(after.agent, curator.agent);
    expect(await eventually(() => after.agent.hasConfirmedMetaState(contextGraphId), Boolean, 60_000)).toBe(true);
  }, 120_000);

  it.each<[string, { again?: true; before: readonly ('leaves' | 'comes back')[]; after?: 'leaves'; subscribes: boolean }]>([
    ['subscribes the graph after they left it, for one that only they sent', { before: ['leaves'], subscribes: true }],
    ['does nothing after they left it, for one the node sent again', { again: true, before: ['leaves'], subscribes: false }],
    ['subscribes the graph when only the restart ended their subscription', { again: true, before: [], subscribes: true }],
    ['does nothing once they leave it after the restart', { again: true, before: [], after: 'leaves', subscribes: false }],
    ['subscribes the graph after they left it and came back', { again: true, before: ['leaves', 'comes back'], subscribes: true }],
  ])('an approval after a restart, of a request the user made by hand: %s', async (_what, { again, before: steps, after: last, subscribes }) => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    const before = await startNode('Member', chain, saved);
    await connect(before.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, {});
    // Until the next start: the node keeps nothing of it.
    const subscribe = () => before.agent.subscribeToContextGraph(contextGraphId, { onChainId, syncMode: 'on-demand' });
    await before.agent.forwardJoinRequest(
      contextGraphId, await before.agent.signJoinRequest(contextGraphId), 'member', curator.agent.peerId,
    );
    subscribe();
    if (again) {
      await before.agent.forwardAutomaticJoinRequest(contextGraphId, before.address, curator.agent.peerId, unconditionally);
    }
    const sent = await joinState(before.agent, contextGraphId, before.address);
    expect(sent).toMatchObject({ status: 'pending', origin: again ? 'manual-retry' : 'manual' });
    for (const step of steps) {
      if (step === 'leaves') before.agent.unsubscribeFromContextGraph(contextGraphId);
      else subscribe();
    }
    await before.agent.stop();
    expect(saved.subscriptions.has(contextGraphId)).toBe(false);

    // The curator decides after the restart.
    const after = await startNode('Member', chain, { wallet: before.wallet, dataDir: before.dataDir, ...saved });
    await connect(after.agent, curator.agent);
    const isSubscribed = () => after.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed === true;
    expect(isSubscribed()).toBe(false);
    if (last === 'leaves') after.agent.unsubscribeFromContextGraph(contextGraphId);
    const decided = vi.spyOn(after.agent, 'decideRequesterJoinRequest');
    const approvals = joinMessagesOf(curator.agent);
    await curator.agent.approveJoinRequest(contextGraphId, after.address, curator.address);
    expect(await answerOf(decided)).toMatchObject({ kind: subscribes ? 'approved' : 'withdrawn' });
    expect(await eventually(approvals, ([first]) => first?.answer !== undefined)).toMatchObject([{
      message: { type: 'join-approved', contextGraphId, agentAddress: after.address },
      answer: { type: 'fulfilled', delivered: true, response: { ok: true, ...(subscribes ? {} : { skipped: true }) } },
    }]);
    expect(isSubscribed()).toBe(subscribes);
    expect(saved.subscriptions.get(contextGraphId)?.subscribed === true).toBe(subscribes);
    expect([...saved.memberships.values()].filter(({ source }) => source === 'join-approved')).toHaveLength(subscribes ? 1 : 0);
    expect(await joinState(after.agent, contextGraphId, after.address)).toEqual(
      subscribes ? expect.objectContaining({ status: 'approved' }) : sent,
    );
  }, 120_000);

  it.each([
    ['after a restart, without a subscription', true], ['with an on-demand subscription', false],
  ])('stays out of a graph that the user left right after its approval was stored: %s', async (_when, restarts) => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, {});
    await member.agent.forwardJoinRequest(
      contextGraphId, await member.agent.signJoinRequest(contextGraphId), 'member', curator.agent.peerId,
    );
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId, syncMode: 'on-demand' });
    await member.agent.forwardAutomaticJoinRequest(contextGraphId, member.address, curator.agent.peerId, unconditionally);
    const restart = async () => {
      await member.agent.stop();
      member = await startNode('Member', chain, { wallet: member.wallet, dataDir: member.dataDir, ...saved });
      await connect(member.agent, curator.agent);
    };
    if (restarts) await restart();
    const { agent, address } = member;
    const remember = agent.rememberApprovedAgent.bind(agent);
    const stored: boolean[] = [];
    vi.spyOn(agent, 'rememberApprovedAgent').mockImplementationOnce(async (...args) => {
      stored.push(saved.subscriptions.get(contextGraphId)?.subscribed === true);
      agent.unsubscribeFromContextGraph(contextGraphId);
      await remember(...args);
    });
    const approvals = joinMessagesOf(curator.agent);
    await curator.agent.approveJoinRequest(contextGraphId, address, curator.address);
    expect(await eventually(approvals, ([first]) => first?.answer !== undefined)).toMatchObject([{
      answer: { type: 'fulfilled', delivered: true, response: { ok: true, skipped: true } },
    }]);
    expect(stored).toEqual([true]);
    expect(await joinState(agent, contextGraphId, address)).toMatchObject({ status: 'approved', origin: 'manual-retry' });
    expect(agent.subscribedContextGraphs.get(contextGraphId)?.pendingMeta ?? false).toBe(false);
    if (restarts) expect((await agent.listContextGraphs()).map(({ id }) => id)).not.toContain(contextGraphId);
    await restart();
    expect(saved.subscriptions.get(contextGraphId)?.subscribed).not.toBe(true);
    expect(member.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed).not.toBe(true);
  }, 120_000);

  it.each([
    ['is not listed', false, true], ['is not listed, although the curator approved the listed one before', true, true],
    ['signs elsewhere', false, false],
  ])('leaves the graph to the user who asked for an agent that %s', async (_which, approvedBefore, holdsKey) => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { agentAddress: second } = await member.agent.registerAgent('second', { framework: 'test' });
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    if (approvedBefore) {
      // The node's own request, whose approval did not bring the metadata.
      const own = [contextGraphId, member.address, `0x${'1'.repeat(64)}`] as const;
      member.agent.setContextGraphSubscription(contextGraphId, { subscribed: true, synced: false });
      await startAutomatic(member.agent, ...own, curator.agent.peerId);
      expect(await member.agent.decideRequesterJoinRequest(...own, 'approved', curator.agent.peerId))
        .toMatchObject({ kind: 'approved' });
      member.agent.unsubscribeFromContextGraph(contextGraphId);
    }
    const before = await joinState(member.agent, contextGraphId, member.address);
    expect(before?.status).toBe(approvedBefore ? 'approved' : undefined);
    await member.agent.forwardJoinRequest(
      contextGraphId, await member.agent.signJoinRequest(contextGraphId, second), 'second', curator.agent.peerId,
    );
    expect((await member.agent.readRequesterJoinRequestSummaries(contextGraphId, [member.address, second])).at(-1))
      .toEqual({ agentAddress: second, status: 'pending', agentChosenByUser: true, sentAt: expect.any(Number), choice: 1 });
    if (!holdsKey) member.agent.localAgents.get(second)!.privateKey = undefined;
    const asked = proofQuestionsOf(member.agent);
    const recovered = vi.spyOn(member.agent, 'recoverPendingJoinApprovalMetadata');
    await subscribeAndLook(
      member.agent, contextGraphId, onChainId,
      { kind: 'listed', agents: [member.address] },
      `Agent ${second} asked to join private context graph "${contextGraphId}", but ${
        holdsKey ? `its member list names agent ${member.address}` : 'this node does not hold its key'}`,
    );
    expect(asked()).toEqual([]);
    expect(recovered).not.toHaveBeenCalled();
    expect(await joinState(member.agent, contextGraphId, member.address)).toEqual(before);
    expect(intentsOf(member.agent).get(contextGraphId)).toBe(second.toLowerCase());
  }, 60_000);

  it('joins with the agent the user asked for once the curator adds it, and never with the listed one', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { agentAddress: second } = await member.agent.registerAgent('second', { framework: 'test' });
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    await member.agent.forwardJoinRequest(
      contextGraphId, await member.agent.signJoinRequest(contextGraphId, second), 'second', curator.agent.peerId,
    );
    const asked = await joinState(member.agent, contextGraphId, second);
    const forwarded = vi.spyOn(member.agent, 'forwardAutomaticJoinRequest');
    await subscribeAndLook(
      member.agent, contextGraphId, onChainId,
      { kind: 'listed', agents: [member.address] }, `Agent ${second} asked to join`,
    );
    expect(forwarded).not.toHaveBeenCalled();
    await curator.agent.inviteAgentToContextGraph(contextGraphId, second, curator.address);
    aMinuteLater();
    // The next attempt comes by itself, some seconds later.
    expect(await eventually(() => joinState(member.agent, contextGraphId, second), isApproved, 40_000))
      .toMatchObject({ status: 'approved', origin: 'manual-retry', requestGeneration: asked!.requestGeneration });
    expect(forwarded.mock.calls.map(([, agentAddress]) => agentAddress.toLowerCase())).toEqual([second.toLowerCase()]);
    expect(await joinState(member.agent, contextGraphId, member.address)).toBeNull();
    expect(await eventually(() => member.agent.hasConfirmedMetaState(contextGraphId), Boolean)).toBe(true);
  }, 90_000);
});
