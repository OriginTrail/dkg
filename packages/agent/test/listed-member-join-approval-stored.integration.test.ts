// SPDX-License-Identifier: Apache-2.0
/**
 * A join request beside an approval that is just being stored, and may still go
 * (#2862): what a repeat is answered, and what stays on record of a request that
 * is refused or can't be sent meanwhile.
 */
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { PROTOCOL_JOIN_REQUEST } from '@origintrail-official/dkg-core';
import {
  aMinuteLater, answerOf, connect, encoded, intentsOf, joinState, messengerOf, rejectionsTold, savedRows, sharedChain, sleep, startNode,
  stopNodesAfterEach, storedJoinState, unconditionally,
} from './_helpers/listed-member-nodes.js';

/** How many tasks wait for the lock of an approval: they asked for it, and have not begun. */
const approvalLock = vi.hoisted(() => ({ waiting: 0 }));
vi.mock('../src/requester-join-locks.js', async (importOriginal) => {
  const locks = await importOriginal<typeof import('../src/requester-join-locks.js')>();
  const withJoinApprovalLock: typeof locks.withJoinApprovalLock = (agent, key, task) => {
    approvalLock.waiting += 1;
    return locks.withJoinApprovalLock(agent, key, () => {
      approvalLock.waiting -= 1;
      return task();
    });
  };
  return { ...locks, withJoinApprovalLock };
});

stopNodesAfterEach();

describe('a join request while an approval of it is being stored', () => {
  it('is open again in the store, as it was, when the approval cannot be stored', async () => {
    const chain = sharedChain();
    const [{ agent, address }, curator] = [await startNode('Member', chain, savedRows()), await startNode('Curator', chain)];
    await connect(curator.agent, agent);
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    agent.setContextGraphSubscription(graph, { subscribed: true, synced: false });
    vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValueOnce({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
    await agent.forwardAutomaticJoinRequest(graph, address, curator.agent.peerId, unconditionally);
    const first = (await joinState(agent, graph, address))!;
    expect(first).toMatchObject({ status: 'pending', curatorPeerId: curator.agent.peerId });
    vi.spyOn(agent, 'persistJoinApprovalStateStrict').mockRejectedValueOnce(new Error('the disk is full'));
    const undone = vi.spyOn(agent, 'restoreRequesterJoinDecisionAfterFailedApply');
    // The approval comes once more then, and is held up until the store has been looked at.
    const { promise: mayDecideAgain, resolve: decideAgain } = Promise.withResolvers<void>();
    const decide = agent.decideRequesterJoinRequest.bind(agent);
    const decided = vi.spyOn(agent, 'decideRequesterJoinRequest').mockImplementation(async (...args) => {
      if (decided.mock.calls.length > 1) await mayDecideAgain;
      return decide(...args);
    });
    const approval = messengerOf(curator.agent).sendReliable(agent.peerId, PROTOCOL_JOIN_REQUEST, encoded({
      type: 'join-approved', contextGraphId: graph, agentAddress: address, requestGeneration: first.requestGeneration,
    }));
    expect(await answerOf(undone)).toBe(true);
    expect(await storedJoinState(agent, graph, address)).toEqual(first);
    decideAgain();
    expect(await approval).toMatchObject({ delivered: true });
    expect(await storedJoinState(agent, graph, address)).toEqual({ ...first, status: 'approved' });
  }, 60_000);

  it.each([
    ['the user', 'is refused, and', 'is stored', { delivered: 0, errors: [], alreadyMember: true, approvedMetadataPending: true }],
    ['the user', 'is refused, and', 'cannot be stored', { delivered: 0, errors: [expect.stringContaining('already rejected')], refusal: 'already rejected' }],
    ['the node', 'is refused, and', 'is stored', { kind: 'decided', status: 'approved' }],
    ['the node', 'is refused, and', 'cannot be stored', { kind: 'failed', reason: 'already rejected' }],
    ['the user', 'has not gone out when', 'is stored', { delivered: 0, errors: [], alreadyMember: true, approvedMetadataPending: true }],
    ['the user', 'has not gone out when', 'cannot be stored', { delivered: 1, errors: [] }],
    ['the node', 'has not gone out when', 'is stored', { kind: 'sent' }],
    ['the node', 'has not gone out when', 'cannot be stored', { kind: 'sent' }],
  ] as const)('answers a request that %s repeats by an approval only once that is stored: it %s the approval %s', async (by, when, then, answer) => {
    const chain = sharedChain();
    const [{ agent, address }, curator] = [await startNode('Member', chain, savedRows()), await startNode('Curator', chain)];
    await connect(curator.agent, agent);
    const { peerId } = curator.agent;
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    agent.setContextGraphSubscription(graph, { subscribed: true, synced: false });
    const delegation = await agent.signJoinRequest(graph, address);
    const ask = () => (by === 'the user' ? agent.forwardJoinRequest(graph, delegation, undefined, peerId)
      : agent.forwardAutomaticJoinRequest(graph, address, peerId, unconditionally));
    const pending = { delivered: true, response: encoded({ ok: true, status: 'pending' }) };
    const sent = vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValue(pending);
    await ask();
    const { requestGeneration } = (await joinState(agent, graph, address))!;
    const rejections = rejectionsTold(agent);
    const persist = agent.persistJoinApprovalStateStrict.bind(agent);
    const decide = agent.decideRequesterJoinRequest.bind(agent);
    let goOn!: () => void;
    const recorded = new Promise<void>((resolve) => {
      vi.spyOn(agent, 'decideRequesterJoinRequest').mockImplementationOnce(async (...args) => {
        const decision = await decide(...args);
        await new Promise<void>((release) => { goOn = release; resolve(); });
        return decision;
      });
    });
    const theRequestWaits = async () => {
      await vi.waitFor(() => expect(approvalLock.waiting).toBe(1), { timeout: 10_000 });
      await sleep(0); // By now it would have a lock that nobody holds.
      expect(approvalLock.waiting).toBe(1);
      expect(await joinState(agent, graph, address)).toMatchObject({ status: 'approved' });
      expect(answered).not.toHaveBeenCalled();
    };
    let finish!: () => void;
    const storing = vi.spyOn(agent, 'persistJoinApprovalStateStrict').mockImplementationOnce(async (...args) => {
      await new Promise<void>((resolve) => { finish = resolve; });
      if (then === 'cannot be stored') throw new Error('the disk is full');
      await persist(...args);
    });
    const approve = async () => {
      const approval = messengerOf(curator.agent).sendReliable(agent.peerId, PROTOCOL_JOIN_REQUEST, encoded({
        type: 'join-approved', contextGraphId: graph, agentAddress: address, requestGeneration,
      }));
      await recorded;
      return { approval };
    };
    let approved: Awaited<ReturnType<typeof approve>> | undefined;
    const isRefused = when === 'is refused, and';
    if (isRefused) {
      // The curator approves the request after its node has rejected it, and before that answer arrives.
      sent.mockImplementationOnce(async () => {
        approved = await approve();
        return { delivered: true, response: encoded({ ok: false, error: 'already rejected', rejectedGeneration: requestGeneration }) };
      });
    } else approved = await approve();
    const refused = vi.spyOn(agent, 'finalizeRequesterJoinRejection');
    sent.mockClear();

    const answered = vi.fn();
    const asking = ask().finally(answered);
    if (isRefused) expect(await answerOf(refused)).toBe(false);
    await theRequestWaits(); // The approval is on record.
    goOn();
    await vi.waitFor(() => expect(storing).toHaveBeenCalled());
    await theRequestWaits(); // What goes with it is being stored.
    finish();
    expect(await asking).toEqual(answer);
    expect(sent).toHaveBeenCalledTimes(isRefused || then === 'cannot be stored' ? 1 : 0);
    // The curator's node sends an approval again that was not taken, and the request is still open for it.
    expect(await approved!.approval).toMatchObject({ delivered: true });
    expect(storing).toHaveBeenCalledTimes(then === 'is stored' ? 1 : 2);
    expect(await joinState(agent, graph, address)).toMatchObject({ status: 'approved', requestGeneration });
    expect(rejections()).toEqual([]);
  }, 60_000);

  it.each([
    ['the user', 'anew while the approval is being stored', { reRequest: true }],
    ['the user', 'once more just before the approval arrives', {}],
    ['the node', 'once more just before the approval arrives', undefined],
  ] as const)('does not take an approval that cannot be stored for the state before a request: %s asks %s', async (_by, when, options) => {
    const chain = sharedChain();
    const [{ agent, address }, curator] = [await startNode('Member', chain, savedRows()), await startNode('Curator', chain)];
    await connect(curator.agent, agent);
    const { peerId } = curator.agent;
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    agent.setContextGraphSubscription(graph, { subscribed: true, synced: false });
    const ask = async () => (options === undefined ? agent.forwardAutomaticJoinRequest(graph, address, peerId, unconditionally)
      : agent.forwardJoinRequest(graph, await agent.signJoinRequest(graph, address), undefined, peerId, options));
    const sent = vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValue({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
    await ask();
    const first = (await joinState(agent, graph, address))!;
    const { promise: stored, reject: fail } = Promise.withResolvers<void>();
    stored.catch(() => {});
    const storing = vi.spyOn(agent, 'persistJoinApprovalStateStrict').mockImplementationOnce(() => stored);
    const approve = () => messengerOf(curator.agent).sendReliable(agent.peerId, PROTOCOL_JOIN_REQUEST, encoded({
      type: 'join-approved', contextGraphId: graph, agentAddress: address, requestGeneration: first.requestGeneration,
    }));
    let approval!: ReturnType<typeof approve>;
    // The curator's node sends the approval again that was not taken. For the node's request, which is the same one over
    // again, that is an approval once more, so it is held up until what is on record by then has been looked at.
    const { promise: mayDecideAgain, resolve: decideAgain } = Promise.withResolvers<void>();
    const decide = agent.decideRequesterJoinRequest.bind(agent);
    const decided = vi.spyOn(agent, 'decideRequesterJoinRequest').mockImplementation(async (...args) => {
      if (options === undefined && decided.mock.calls.length > 1) await mayDecideAgain;
      return decide(...args);
    });
    sent.mockClear();
    sent.mockImplementationOnce(async () => {
      if (options !== undefined) {
        fail(new Error('the disk is full'));
        await approval;
      } else {
        await vi.waitFor(() => expect(storing).toHaveBeenCalled(), { timeout: 10_000 });
      }
      return { delivered: true, response: encoded({ ok: false, error: 'not now' }) };
    });
    if (when === 'anew while the approval is being stored') {
      approval = approve();
      await vi.waitFor(() => expect(storing).toHaveBeenCalled(), { timeout: 10_000 });
    } else {
      const steps = agent as unknown as { startJoinRequest(...args: unknown[]): Promise<unknown> };
      const start = steps.startJoinRequest.bind(agent);
      vi.spyOn(steps, 'startJoinRequest').mockImplementationOnce(async (...args) => {
        approval = approve();
        await vi.waitFor(() => expect(approvalLock.waiting === 1 || storing.mock.calls.length > 0).toBe(true), { timeout: 10_000 });
        return start(...args);
      });
    }
    const asking = ask();
    if (when === 'anew while the approval is being stored') {
      await vi.waitFor(() => expect(approvalLock.waiting === 1 || sent.mock.calls.length > 0).toBe(true), { timeout: 10_000 });
      fail(new Error('the disk is full'));
    }
    if (options === undefined) {
      // It is refused while the approval is still being stored, and leaves what is on record alone until then.
      await vi.waitFor(() => expect(sent.mock.calls.length === 1 && approvalLock.waiting === 1).toBe(true), { timeout: 10_000 });
      expect(await joinState(agent, graph, address)).toMatchObject({ status: 'approved' });
      fail(new Error('the disk is full'));
    }

    expect(await asking).toEqual(options === undefined ? { kind: 'failed', reason: 'not now' }
      : { delivered: 0, errors: [expect.stringContaining('not now')], refusal: 'not now' });
    expect(sent).toHaveBeenCalledOnce();
    // The first request is open as before, and its approval counts when it is sent again.
    if (options === undefined) {
      expect(await storedJoinState(agent, graph, address)).toEqual(first);
      expect(storing).toHaveBeenCalledOnce();
      decideAgain();
    }
    expect(await approval).toMatchObject({ delivered: true });
    if (options !== undefined) {
      expect(await storedJoinState(agent, graph, address)).toEqual(first);
      storing.mockRestore();
      expect(await approve()).toMatchObject({ delivered: true });
    }
    expect(await joinState(agent, graph, address)).toMatchObject({ status: 'approved', requestGeneration: first.requestGeneration });
    expect(agent.getSubscribedContextGraphs().get(graph)).toMatchObject({ subscribed: true, pendingMeta: true });
  }, 60_000);

  it.each([
    ['refuses it for now', 'cannot be stored'], ['cannot be reached', 'cannot be stored'], ['refuses it for now', 'is stored'],
  ] as const)('leaves the user\'s request with the curator\'s node that has it when another one %s, while an approval is being stored that then %s', async (outcome, then) => {
    const chain = sharedChain();
    const [{ agent, address }, curator] = [await startNode('Member', chain, savedRows()), await startNode('Curator', chain)];
    await connect(curator.agent, agent);
    const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
    agent.setContextGraphSubscription(graph, { subscribed: true, synced: false });
    const sent = vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValueOnce({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
    await agent.forwardJoinRequest(graph, await agent.signJoinRequest(graph, address), undefined, curator.agent.peerId);
    const first = (await joinState(agent, graph, address))!;
    expect(first).toMatchObject({ status: 'pending', origin: 'manual', curatorPeerId: curator.agent.peerId });
    const persist = agent.persistJoinApprovalStateStrict.bind(agent);
    const { promise: mayStore, resolve: store } = Promise.withResolvers<void>();
    const storing = vi.spyOn(agent, 'persistJoinApprovalStateStrict').mockImplementationOnce(async (...args) => {
      await mayStore;
      if (then === 'cannot be stored') throw new Error('the disk is full');
      await persist(...args);
    });
    // The approval comes once more then, and is held up until what is on record by then has been looked at.
    const decide = agent.decideRequesterJoinRequest.bind(agent);
    const { promise: mayDecideAgain, resolve: decideAgain } = Promise.withResolvers<void>();
    const decided = vi.spyOn(agent, 'decideRequesterJoinRequest').mockImplementation(async (...args) => {
      if (decided.mock.calls.length > 1) await mayDecideAgain;
      return decide(...args);
    });
    aMinuteLater();
    let approval!: Promise<unknown>;
    sent.mockClear();
    sent.mockImplementationOnce(async () => {
      approval = messengerOf(curator.agent).sendReliable(agent.peerId, PROTOCOL_JOIN_REQUEST, encoded({
        type: 'join-approved', contextGraphId: graph, agentAddress: address, requestGeneration: first.requestGeneration,
      }));
      await vi.waitFor(() => expect(storing).toHaveBeenCalled(), { timeout: 10_000 });
      if (outcome === 'cannot be reached') throw new Error('out of reach');
      return { delivered: true, response: encoded({ ok: false, error: 'not now' }) };
    });

    const asking = agent.forwardAutomaticJoinRequest(graph, address, 'another node', unconditionally);
    await vi.waitFor(() => expect(sent.mock.settledResults[0]?.type).toMatch(/^(fulfilled|rejected)$/u), { timeout: 20_000 });
    await vi.waitFor(() => expect(approvalLock.waiting).toBe(1), { timeout: 10_000 });
    store();
    expect(await asking).toEqual({ kind: 'failed', reason: expect.stringContaining(outcome === 'cannot be reached' ? 'out of reach' : 'not now') });
    if (then === 'cannot be stored') {
      // Neither the other node nor the time of that attempt stays. That a leave counts does.
      expect(await storedJoinState(agent, graph, address)).toEqual({ ...first, origin: 'manual-retry' });
      expect(await decide(graph, address, first.requestGeneration, 'rejected', 'another node')).toEqual({ kind: 'stale' });
      decideAgain();
    }
    expect(await approval).toMatchObject({ delivered: true });
    expect(await joinState(agent, graph, address)).toMatchObject({ status: 'approved', origin: 'manual-retry', requestGeneration: first.requestGeneration });
    expect(storing).toHaveBeenCalledTimes(then === 'is stored' ? 1 : 2);
    expect(intentsOf(agent).get(graph)).toBe(address.toLowerCase());
  }, 60_000);
});
