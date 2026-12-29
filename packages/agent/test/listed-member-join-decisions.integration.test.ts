// SPDX-License-Identifier: Apache-2.0
/**
 * The requests that the node sends by itself for a listed member, and the curator's
 * decisions on them (#2862): sent again, across a restart, at two nodes of the
 * curator, and with a rejection that is late or that the node never learns of.
 */
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { PROTOCOL_JOIN_REQUEST } from '@origintrail-official/dkg-core';
import type { DKGAgent } from '../src/index.js';
import {
  aMinuteLater, answerOf, connect, decoded, encoded, eventually, failsToStoreRejectionOnce, intentsOf, isApproved, joinMessagesOf, joinState, logOf,
  messengerOf, privateGraph, received, rejectionsTold, restartNode, savedRows, share, sharedChain, startAutomatic, startNode, stopNodesAfterEach, storedJoinState,
  subscribeAndLook, unconditionally, withoutChain, withoutRejectedGeneration,
} from './_helpers/listed-member-nodes.js';

stopNodesAfterEach();

describe('the requests of a join the node does by itself, and the decisions on them', () => {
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

  it('asks again when a copy of its request that was queued is refused for a passing reason', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    const state = () => joinState(member.agent, contextGraphId, member.address);
    // The curator's node gives no answer, so the request is queued.
    const unanswered = vi.spyOn(curator.agent, 'processIncomingJoinRequest')
      .mockRejectedValue(Object.assign(new Error('busy'), { name: 'RetryableJoinAdmissionError' }));
    const forwarded = vi.spyOn(member.agent, 'forwardAutomaticJoinRequest');
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await answerOf(forwarded)).toEqual({ kind: 'sent' });
    const first = await state();
    expect(first).toMatchObject({ status: 'pending', origin: 'automatic' });
    unanswered.mockRestore();
    // Its chain does not answer when the queued copy arrives, which says nothing about the member.
    const refused = vi.spyOn(curator.agent, 'prepareInviteAgentToContextGraph')
      .mockRejectedValueOnce(new Error('authority is unavailable'));
    const answered = vi.spyOn(member.agent, 'handleJoinRequestOutboxResponse');
    await messengerOf(member.agent).processOutboxTick(Date.now() + 10_000);
    expect(refused).toHaveBeenCalledTimes(1);
    // The member got the refusal of this very request, which doesn't name it as rejected, and is through with it.
    expect(await answerOf(answered)).toBeUndefined();
    expect(answered.mock.calls.map(([{ requestPayload, response }]) => [decoded(requestPayload), decoded(response)])).toEqual([[
      expect.objectContaining({ contextGraphId, requestGeneration: first!.requestGeneration }), expect.objectContaining({ ok: false }),
    ]]);
    expect(decoded(answered.mock.lastCall![0].response)).not.toHaveProperty('rejectedGeneration');
    expect(await state()).toEqual(first);
    aMinuteLater();
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await eventually(state, isApproved)).toMatchObject({ status: 'approved', requestGeneration: first!.requestGeneration });
  }, 90_000);

  it('ends a request whose queued copy is answered with the rejection of it, and sends that copy again when it could not store this', async () => {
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
    const first = (await state())!;
    expect(first).toMatchObject({ status: 'pending', origin: 'automatic' });
    // The notice of the rejection is lost, and the request that is sent again gets no answer, so it is queued.
    vi.spyOn(curator.agent, 'notifyJoinRejection').mockImplementation(async () => {});
    await curator.agent.rejectJoinRequest(contextGraphId, member.address, curator.address);
    const unanswered = vi.spyOn(curator.agent, 'processIncomingJoinRequest')
      .mockRejectedValue(Object.assign(new Error('busy'), { name: 'RetryableJoinAdmissionError' }));
    forwarded.mockClear();
    aMinuteLater();
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await answerOf(forwarded)).toEqual({ kind: 'sent' });
    unanswered.mockRestore();
    const rejections = rejectionsTold(member.agent);
    const failed = failsToStoreRejectionOnce(member.agent);
    const open = await state();
    await messengerOf(member.agent).processOutboxTick(Date.now() + 10_000);
    expect(failed).toHaveBeenCalledOnce();
    const stored = () => storedJoinState(member.agent, contextGraphId, member.address);
    expect(await stored()).toEqual(open);
    expect(rejections()).toEqual([]);
    await messengerOf(member.agent).processOutboxTick(Date.now() + 100_000);
    expect(await stored()).toMatchObject({ status: 'rejected', origin: 'automatic', requestGeneration: first.requestGeneration });
    expect(rejections())
      .toEqual([expect.objectContaining({ contextGraphId, agentAddress: member.address, source: 'join-request-outbox-response' })]);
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
    const rejections = rejectionsTold(member.agent);
    const answered = vi.spyOn(member.agent, 'handleJoinRequestOutboxResponse');
    // The curator's node gives no answer just then, so the request that the node sends again is queued.
    const unanswered = by === 'node' && vi.spyOn(curator.agent, 'processIncomingJoinRequest')
      .mockRejectedValue(Object.assign(new Error('busy'), { name: 'RetryableJoinAdmissionError' }));
    if (by === 'node') {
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
    expect(rejections()).toHaveLength(by === 'node' ? 1 : 0);
    if (!unanswered) return;
    // The queued copy is that same request. It still arrives, and its answer changes nothing.
    unanswered.mockRestore();
    expect(answered).not.toHaveBeenCalled();
    await messengerOf(member.agent).processOutboxTick(Date.now() + 60 * 60_000); // However often the node tried meanwhile.
    expect(await answerOf(answered)).toBeUndefined();
    expect(answered.mock.calls.map(([{ requestPayload, response }]) => [decoded(requestPayload), decoded(response)])).toEqual([[
      expect.objectContaining({ contextGraphId, requestGeneration: first.requestGeneration }),
      expect.objectContaining({ ok: false, rejectedGeneration: first.requestGeneration }),
    ]]);
    expect(await state()).toEqual({ ...second, status: 'rejected' });
    expect(rejections()).toHaveLength(1);
    // It is final for the node.
    await subscribeAndLook(
      member.agent, contextGraphId, onChainId, { kind: 'listed', agents: [member.address] }, 'rejected the join request',
    );
    expect(requests()).toHaveLength(2);
  }, 90_000);

  it.each([
    ['this version', false, false], ['this version, which reads the notice first', false, true],
    ['an earlier version, which takes a rejection only from the notice', true, false],
  ])('keeps a request rejected that the node sends again, also once the curator\'s node can read the list: %s', async (_version, earlier, noticeFirst) => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const member = await startNode('Member', chain);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(
      curator.agent, curator.address, { allowedAgents: [member.address] },
    );
    const authority = withoutChain(curator.agent);
    const state = () => joinState(member.agent, contextGraphId, member.address);
    if (earlier) withoutRejectedGeneration(member.agent);
    const messenger = messengerOf(member.agent);
    const send = messenger.sendReliable.bind(messenger);
    const requests = joinMessagesOf(member.agent);
    const notices = joinMessagesOf(curator.agent);
    const rejections = rejectionsTold(member.agent);
    const forwarded = vi.spyOn(member.agent, 'forwardAutomaticJoinRequest');
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await answerOf(forwarded)).toEqual({ kind: 'sent' });
    const first = (await state())!;
    // The first notice of the rejection is lost.
    const notify = curator.agent.notifyJoinRejection.bind(curator.agent);
    const notice = vi.spyOn(curator.agent, 'notifyJoinRejection').mockImplementationOnce(async () => {});
    await curator.agent.rejectJoinRequest(contextGraphId, member.address, curator.address);
    authority.mockRestore();
    expect(await state()).toEqual(first);

    aMinuteLater();
    forwarded.mockClear();
    if (earlier) notice.mockImplementationOnce(async () => {}); // Sent below, once the answer has been read.
    /** The repeated request and its answer, and what the node had on record before it got that answer. */
    const heldUntilNotice = vi.fn();
    if (noticeFirst) {
      vi.spyOn(messenger, 'sendReliable').mockImplementation(async (...args) => {
        const answer = await send(...args);
        if (args[1] === PROTOCOL_JOIN_REQUEST) {
          const recorded = await eventually(state, (current) => current?.status !== 'pending');
          heldUntilNotice(decoded(args[2]), answer.delivered && decoded(answer.response), recorded);
        }
        return answer;
      });
    }
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    if (earlier) {
      expect(await answerOf(forwarded)).toEqual({ kind: 'failed', reason: expect.stringContaining('already rejected') });
      expect(requests()[1]!.answer!.response).toEqual({ ok: false, error: expect.any(String) });
      expect(await state()).toEqual(first);
      expect(rejections()).toEqual([]);
      expect(notice).toHaveBeenCalledTimes(2);
      await notify(...notice.mock.calls[1]!);
    } else {
      expect(await answerOf(forwarded)).toEqual({ kind: 'decided', status: 'rejected' }); // The node is through with the answer.
    }
    if (noticeFirst) {
      expect(heldUntilNotice.mock.calls).toEqual([[
        expect.objectContaining({ contextGraphId, requestGeneration: first.requestGeneration }),
        expect.objectContaining({ ok: false, rejectedGeneration: first.requestGeneration }),
        expect.objectContaining({ status: 'rejected', requestGeneration: first.requestGeneration }),
      ]]);
    }
    // It is told, instead of an approval of a request that the curator rejected.
    expect(await eventually(state, (current) => current?.status !== 'pending'))
      .toMatchObject({ status: 'rejected', requestGeneration: first.requestGeneration });
    expect(await eventually(requests, ([, second]) => second?.answer !== undefined)).toMatchObject([
      { answer: { response: { ok: true, status: 'pending' } } },
      { answer: { response: {
        ok: false, error: expect.stringContaining('already rejected'), ...(earlier ? {} : { rejectedGeneration: first.requestGeneration }),
      } } },
    ]);
    // In the answer and in a second notice, and the user reads it once.
    expect(notice).toHaveBeenCalledTimes(2);
    expect(await eventually(notices, ([told]) => told?.answer !== undefined)).toMatchObject([{
      message: { type: 'join-rejected', requestGeneration: first.requestGeneration }, answer: { response: { ok: true } },
    }]);
    expect(rejections()).toEqual([{ contextGraphId, agentAddress: member.address, source: 'join-rejected' }]);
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

    const rejections = rejectionsTold(agent);
    expect(await agent.forwardAutomaticJoinRequest(contextGraphId, address, curator.agent.peerId, unconditionally))
      .toEqual({ kind: 'decided', status: 'rejected' });
    const rejected = await state();
    expect(rejected).toEqual({
      ...asked, status: 'rejected', origin: 'manual-retry', sentAt: expect.any(Number),
      curatorPeerId: curator.agent.peerId, sentToPeerIds: [other.agent.peerId, curator.agent.peerId],
    });
    expect(intentsOf(agent).has(contextGraphId)).toBe(false);
    expect(rejections()).toEqual([{ contextGraphId, agentAddress: address, source: 'join-rejected' }]);
    const notices = joinMessagesOf(curator.agent);
    await notify(contextGraphId, address, asked.requestGeneration);
    // It says what is stored already, so it is not skipped as one that no longer counts.
    expect(notices().map(({ answer }) => answer?.response)).toEqual([{ ok: true }]);
    expect(await state()).toEqual(rejected);
    expect(rejections()).toHaveLength(1);

    const requests = joinMessagesOf(agent);
    const before = requests().length;
    aMinuteLater();
    await subscribeAndLook(agent, contextGraphId, onChainId, { kind: 'listed', agents: [address] }, 'rejected the join request');
    expect(requests()).toHaveLength(before);
  }, 90_000);

  it.each([
    // It may ask again, and nobody told its user of a rejection.
    ['approved, and whose agent the curator has removed since', 'approved'],
    ['rejected', 'rejected'],
  ] as const)('names a request as rejected in the curator\'s answer only when it was: one that was %s', async (_what, status) => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const { agent, address } = await startNode('Member', chain);
    await connect(agent, curator.agent);
    const { contextGraphId } = await privateGraph(curator.agent, curator.address, {});
    const delegation = await agent.signJoinRequest(contextGraphId, address);
    const requests = joinMessagesOf(agent);
    const send = () => agent.forwardJoinRequest(contextGraphId, delegation, undefined, curator.agent.peerId, { reRequest: true });
    expect(await send()).toMatchObject({ delivered: 1 });
    vi.spyOn(curator.agent, 'notifyJoinRejection').mockImplementation(async () => {}); // Only the answer tells.
    if (status === 'approved') {
      await curator.agent.approveJoinRequest(contextGraphId, address, curator.address);
      expect(await eventually(() => joinState(agent, contextGraphId, address), isApproved)).toMatchObject({ status });
      await curator.agent.removeAgentFromContextGraph(contextGraphId, address, curator.address);
    } else {
      await curator.agent.rejectJoinRequest(contextGraphId, address, curator.address);
    }
    const { requestGeneration } = (await joinState(agent, contextGraphId, address))!;
    const rejections = rejectionsTold(agent);

    expect(await send()).toMatchObject({ delivered: 0, refusal: expect.stringContaining(`already ${status}`) });
    expect(requests().at(-1)).toMatchObject({ message: { requestGeneration } });
    // As it goes over the wire, without a field that is not set.
    expect(requests().at(-1)!.answer!.response).toStrictEqual({
      ok: false, error: `Join request generation is already ${status}; submit a newly signed request to retry.`,
      ...(status === 'rejected' ? { rejectedGeneration: requestGeneration } : {}),
    });
    expect(await joinState(agent, contextGraphId, address)).toMatchObject({ status, requestGeneration });
    expect(rejections()).toHaveLength(status === 'rejected' ? 1 : 0);
  }, 90_000);

  it.each([
    ['no request', undefined], ['another request', `0x${'9'.repeat(64)}`], ['this request', 'its own'],
  ])('ends a request with a refusal only when that names it as rejected, of a queued copy too: it names %s', async (_what, named) => {
    const { agent, address } = await startNode('Member', sharedChain());
    const curator = await startNode('Curator', sharedChain());
    await connect(agent, curator.agent);
    const peerId = curator.agent.peerId;
    const rejections = rejectionsTold(agent);
    const sent = vi.spyOn(messengerOf(agent), 'sendReliable');
    for (const [queued, error] of [[false, 'refused'], [true, 'refused'], [true, undefined]] as const) {
      const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
      const send = (answer: object) => {
        sent.mockResolvedValueOnce({ delivered: true, response: encoded(answer) });
        return agent.forwardAutomaticJoinRequest(graph, address, peerId, unconditionally);
      };
      expect(await send({ ok: true, status: 'pending' })).toEqual({ kind: 'sent' });
      const asked = (await joinState(agent, graph, address))!;
      const isNamed = named === 'its own';
      const refusal = { ok: false, error, rejectedGeneration: isNamed ? asked.requestGeneration : named };
      if (queued) {
        await agent.handleJoinRequestOutboxResponse({ peerId, requestPayload: sent.mock.lastCall![2], response: encoded(refusal) });
      } else {
        expect(await send(refusal)).toEqual(isNamed ? { kind: 'decided', status: 'rejected' } : { kind: 'failed', reason: 'refused' });
      }
      expect(await joinState(agent, graph, address))
        .toEqual(isNamed ? { ...asked, status: 'rejected', sentAt: expect.any(Number) } : asked);
      expect(rejections().filter(({ contextGraphId }) => contextGraphId === graph)).toEqual(isNamed ? [{
        contextGraphId: graph, agentAddress: address,
        ...(queued ? { source: 'join-request-outbox-response', reason: error ?? 'join request rejected' } : { source: 'join-rejected' }),
      }] : []);
      // An open one is sent again as it was.
      sent.mockClear();
      expect(await send({ ok: true, status: 'pending' })).toEqual(isNamed ? { kind: 'decided', status: 'rejected' } : { kind: 'sent' });
      expect(sent.mock.calls.map(([, , payload]) => decoded(payload)['requestGeneration'])).toEqual(isNamed ? [] : [asked.requestGeneration]);
      sent.mockReset();
    }
  }, 60_000);

  it('goes by the rejection of a queued copy only from the peer that has the request, and only while the request stands', async () => {
    const { agent, address } = await startNode('Member', sharedChain());
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    const rejections = rejectionsTold(agent);
    const sent = vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValue({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
    const state = async () => (await joinState(agent, graph, address))!;
    const rejectCopy = (peerId: string, requestPayload: Uint8Array) => agent.handleJoinRequestOutboxResponse({
      peerId, requestPayload, response: encoded({ ok: false, error: 'rejected', rejectedGeneration: decoded(requestPayload)['requestGeneration'] }),
    });
    expect(await agent.forwardAutomaticJoinRequest(graph, address, 'curator', unconditionally)).toEqual({ kind: 'sent' });
    const first = await state();
    const firstCopy = sent.mock.lastCall![2];
    expect(decoded(firstCopy)).toMatchObject({ requestGeneration: first.requestGeneration });
    await rejectCopy('another peer', firstCopy);
    expect(await state()).toEqual(first);

    // The user asks anew by hand, and the node sends that request once more.
    await agent.forwardJoinRequest(graph, await agent.signJoinRequest(graph, address), undefined, 'curator');
    expect(await agent.forwardAutomaticJoinRequest(graph, address, 'curator', unconditionally)).toEqual({ kind: 'sent' });
    const second = await state();
    expect(second).toMatchObject({ status: 'pending', origin: 'manual-retry' });
    expect(second.requestGeneration).not.toBe(first.requestGeneration);
    await rejectCopy('curator', firstCopy);
    expect(await state()).toEqual(second);
    expect(rejections()).toEqual([]);

    await rejectCopy('curator', sent.mock.lastCall![2]);
    expect(await state()).toMatchObject({ status: 'rejected', requestGeneration: second.requestGeneration });
    expect(rejections()).toHaveLength(1);
  }, 60_000);

  it.each([['approved', 'approved'], ['rejected', 'rejected'], ['approved', 'unread'], ['approved', 'reopened'], ['approved', 'replaced']] as const)(
    'reports what one node of the curator decided when the other one answers that it has rejected the request: %s, %s', async (status, told) => {
      const { agent, address } = await startNode('Member', sharedChain());
      const [one, two] = await Promise.all(['One', 'Two'].map((name) => startNode(name, sharedChain())));
      for (const node of [one!, two!]) await connect(agent, node.agent);
      const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
      agent.setContextGraphSubscription(graph, { subscribed: true, synced: false });
      const send = (to: string) => agent.forwardAutomaticJoinRequest(graph, address, to, unconditionally);
      const sent = vi.spyOn(messengerOf(agent), 'sendReliable')
        .mockResolvedValueOnce({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
      expect(await send(one!.agent.peerId)).toEqual({ kind: 'sent' });
      const { requestGeneration } = (await joinState(agent, graph, address))!;
      const another = `0x${'9'.repeat(64)}`;
      const rejections = rejectionsTold(agent);
      sent.mockImplementationOnce(async () => {
        expect(await agent.decideRequesterJoinRequest(graph, address, requestGeneration, status, one!.agent.peerId))
          .toMatchObject({ kind: status });
        return { delivered: true, response: encoded({ ok: false, error: 'already rejected', rejectedGeneration: requestGeneration }) };
      });
      const finalize = agent.finalizeRequesterJoinRejection.bind(agent);
      vi.spyOn(agent, 'finalizeRequesterJoinRejection').mockImplementationOnce(async (input) => {
        const isRejected = await finalize(input);
        if (told === 'unread') vi.spyOn(agent, 'readRequesterJoinRequestState').mockRejectedValueOnce(new Error('store busy'));
        // The approval that came first could not be applied, so the request is open again.
        if (told === 'reopened') {
          expect(await agent.restoreRequesterJoinDecisionAfterFailedApply(graph, address, requestGeneration, status)).toBe(true);
        }
        // What was decided on another request says nothing about the one that is answered here.
        if (told === 'replaced') {
          await agent.writeRequesterJoinRequestState(graph, address, { ...(await joinState(agent, graph, address))!, requestGeneration: another });
        }
        return isRejected;
      });
      expect(await send(two!.agent.peerId))
        .toEqual(told === status ? { kind: 'decided', status } : { kind: 'failed', reason: 'already rejected' });
      expect(await joinState(agent, graph, address)).toMatchObject({
        status: told === 'reopened' ? 'pending' : status, curatorPeerId: one!.agent.peerId,
        requestGeneration: told === 'replaced' ? another : requestGeneration,
      });
      expect(rejections()).toEqual([]);
      if (status === 'approved') expect(intentsOf(agent).get(graph)).toBe(address.toLowerCase());
    }, 60_000,
  );

  it('sends a request again by itself when it could not store the rejection of it, and then ends it', async () => {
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
    // No notice arrives, so the answers alone tell the member's node.
    vi.spyOn(curator.agent, 'notifyJoinRejection').mockImplementation(async () => {});
    await curator.agent.rejectJoinRequest(contextGraphId, member.address, curator.address);
    const rejections = rejectionsTold(member.agent);
    const failed = failsToStoreRejectionOnce(member.agent);
    forwarded.mockClear();
    aMinuteLater();
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    // Nothing is decided here: what is on record is still the open request.
    expect(await answerOf(forwarded)).toEqual({ kind: 'rejection-not-stored' });
    expect(failed).toHaveBeenCalledOnce();
    const stored = () => storedJoinState(member.agent, contextGraphId, member.address);
    expect(await stored()).toEqual(first);
    expect(rejections()).toEqual([]);
    // Nobody asks for the next attempt.
    await eventually(state, (current) => current?.status !== 'pending');
    expect(await stored())
      .toEqual({ ...first, status: 'rejected', sentAt: expect.any(Number) });
    const generations = () => requests().map(({ message }) => message.requestGeneration);
    expect(generations()).toEqual(Array.from({ length: 3 }, () => first.requestGeneration));
    expect(rejections()).toEqual([{ contextGraphId, agentAddress: member.address, source: 'join-rejected' }]);
    await subscribeAndLook(
      member.agent, contextGraphId, onChainId, { kind: 'listed', agents: [member.address] }, 'rejected the join request',
    );
    expect(generations()).toHaveLength(3);
  }, 90_000);

  it.each([
    ['the node', 'first'], ['the user', 'first'], ['the user', 'new'],
  ] as const)('keeps a request open when it could not store the rejection of it, for the notice of that: %s sent its %s one', async (by, which) => {
    const chain = sharedChain();
    const { agent, address } = await startNode('Member', chain);
    const curator = await startNode('Curator', chain);
    await connect(curator.agent, agent);
    const { peerId } = curator.agent;
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    agent.setContextGraphSubscription(graph, { subscribed: true, synced: false });
    const ask = async () => (by === 'the node' ? agent.forwardAutomaticJoinRequest(graph, address, peerId, unconditionally)
      : agent.forwardJoinRequest(graph, await agent.signJoinRequest(graph, address), undefined, peerId, { reRequest: which === 'new' }));
    const sent = vi.spyOn(messengerOf(agent), 'sendReliable');
    if (which === 'new') {
      sent.mockResolvedValueOnce({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
      await ask();
    }
    const before = await joinState(agent, graph, address);
    const rejections = rejectionsTold(agent);
    const failed = failsToStoreRejectionOnce(agent);
    let requestGeneration!: string;
    sent.mockImplementationOnce(async (_peer, _protocol, payload) => {
      ({ requestGeneration } = JSON.parse(new TextDecoder().decode(payload)) as { requestGeneration: string });
      return { delivered: true, response: encoded({ ok: false, error: 'already rejected', rejectedGeneration: requestGeneration }) };
    });
    sent.mockClear();

    expect(await ask()).toMatchObject(by === 'the node' ? { kind: 'rejection-not-stored' }
      : { delivered: 0, refusal: 'already rejected', outcome: { kind: 'rejection-not-stored' } });
    expect(failed).toHaveBeenCalledOnce();
    expect(requestGeneration).not.toBe(before?.requestGeneration);
    expect(await storedJoinState(agent, graph, address)).toMatchObject({ status: 'pending', requestGeneration, curatorPeerId: peerId });
    expect(intentsOf(agent).get(graph)).toBe(address.toLowerCase());
    expect(rejections()).toEqual([]);

    // The notice comes late, and still meets the request it is about. The node then sends no other one by itself.
    expect(await messengerOf(curator.agent).sendReliable(agent.peerId, PROTOCOL_JOIN_REQUEST, encoded({
      type: 'join-rejected', contextGraphId: graph, agentAddress: address, requestGeneration,
    }))).toMatchObject({ delivered: true });
    expect(await storedJoinState(agent, graph, address)).toMatchObject({ status: 'rejected', requestGeneration });
    expect(rejections()).toEqual([{ contextGraphId: graph, agentAddress: address, source: 'join-rejected' }]);
    aMinuteLater();
    expect(await agent.forwardAutomaticJoinRequest(graph, address, peerId, unconditionally)).toEqual({ kind: 'decided', status: 'rejected' });
    expect(sent).toHaveBeenCalledOnce();
  }, 60_000);

  it.each(['the node', 'the user'] as const)(
    'lets a second peer of the curator still tell the rejection that could not be stored, after %s sent it the open request too', async (by) => {
      const chain = sharedChain();
      const saved = savedRows();
      const member = await startNode('Member', chain, saved);
      const { agent, address } = member;
      const second = await startNode('Curator', chain);
      await connect(second.agent, agent);
      const { peerId } = second.agent;
      const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
      agent.setContextGraphSubscription(graph, { subscribed: true, synced: false });
      const delegation = await agent.signJoinRequest(graph, address);
      const ask = (peer: string) => (by === 'the node' ? agent.forwardAutomaticJoinRequest(graph, address, peer, unconditionally)
        : agent.forwardJoinRequest(graph, delegation, undefined, peer));
      const sent = vi.spyOn(messengerOf(agent), 'sendReliable')
        .mockResolvedValueOnce({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
      await ask('first');
      const first = (await storedJoinState(agent, graph, address))!;
      expect(first).toMatchObject({ status: 'pending', curatorPeerId: 'first' });
      const { requestGeneration } = first;
      const answers = (answer: object) => sent.mockResolvedValueOnce({ delivered: true, response: encoded({ ok: false, ...answer }) });

      // A peer that does not take it has no say in it.
      answers({ error: 'unknown graph' });
      aMinuteLater();
      await ask(peerId);
      expect(await storedJoinState(agent, graph, address)).toEqual(first);

      const failed = failsToStoreRejectionOnce(agent);
      const rejections = rejectionsTold(agent);
      answers({ error: 'already rejected', rejectedGeneration: requestGeneration });
      expect(await ask(peerId)).toMatchObject(by === 'the node' ? { kind: 'rejection-not-stored' } : { outcome: { kind: 'rejection-not-stored' } });
      expect(failed).toHaveBeenCalledOnce();
      expect(await storedJoinState(agent, graph, address)).toEqual({ ...first, sentToPeerIds: ['first', peerId] });
      expect(rejections()).toEqual([]);

      const { agent: restarted } = await restartNode(member, chain, saved);
      const told = rejectionsTold(restarted);
      await connect(second.agent, restarted);
      expect(await messengerOf(second.agent).sendReliable(restarted.peerId, PROTOCOL_JOIN_REQUEST, encoded({
        type: 'join-rejected', contextGraphId: graph, agentAddress: address, requestGeneration,
      }))).toMatchObject({ delivered: true });
      expect(await storedJoinState(restarted, graph, address)).toMatchObject({ status: 'rejected', requestGeneration, curatorPeerId: peerId });
      expect(told()).toEqual([{ contextGraphId: graph, agentAddress: address, source: 'join-rejected' }]);
    }, 60_000,
  );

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
      expect(kept!.wantedSince).toBe(by === 'the user' ? 'never' : undefined); // As they have never cleared their subscriptions.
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
      const byHand = (digit: number) => agent.setRequesterJoinRequestPending(graph, address, generation(digit), 'curator');
      const decide = (digit: number) => agent.decideRequesterJoinRequest(graph, address, generation(digit), status, 'curator');
      agent.setContextGraphSubscription(graph, { subscribed: true, synced: false });
      expect(await ask(1)).toEqual({ kind: 'started', requestGeneration: generation(1), previous: null });
      const [decision, repeated] = await Promise.all([decide(1), ask(2)]);
      expect(decision).toMatchObject({ kind: status });
      expect(repeated).toEqual({ kind: 'decided', status });
      const decided = await joinState(agent, graph, address);
      expect(decided).toMatchObject({ status, requestGeneration: generation(1) });
      expect(await byHand(3)).toEqual({ kind: 'started', requestGeneration: generation(3), previous: decided });
      expect(await joinState(agent, graph, address)).toMatchObject({ status: 'pending', requestGeneration: generation(3) });
      // The other way round. The node replaces no open request by itself, so a decision on it still counts.
      const [again, counted] = await Promise.all([ask(4), decide(3)]);
      expect(again).toEqual({ kind: 'unrepeatable' });
      expect(counted).toMatchObject({ kind: status });
      // The user does replace it. A decision on the former one then comes too late, and theirs waits for its own.
      await byHand(5);
      const [replaced, late] = await Promise.all([byHand(6), decide(5)]);
      expect(replaced).toMatchObject({ kind: 'started', previous: { requestGeneration: generation(5) } });
      expect(late).toEqual({ kind: 'stale' });
      expect(await joinState(agent, graph, address)).toMatchObject({ status: 'pending', requestGeneration: generation(6) });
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
});
