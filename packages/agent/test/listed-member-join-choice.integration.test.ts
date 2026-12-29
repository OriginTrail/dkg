// SPDX-License-Identifier: Apache-2.0
/**
 * Which agent joins when the user asks for one by hand, before or during a join
 * that the node does by itself (#2862): the last one they asked for.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  always, aMinuteLater, answerOf, connect, eventually, intentsOf, isApproved, joinMessagesOf, joinState, logOf,
  privateGraph, proofQuestionsOf, sharedChain, startAutomatic, startNode, stopNodesAfterEach,
  subscribeAndLook, unconditionally,
} from './_helpers/listed-member-nodes.js';
import { nextRequestOf } from './_helpers/graph-lock-watch.js';

vi.mock('../src/requester-join-locks.js', async (importOriginal) => (
  (await import('./_helpers/graph-lock-watch.js')).watchGraphLock(await importOriginal())));

stopNodesAfterEach();

describe('the agent the user chose, across a join the node does by itself', () => {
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
      expect(byUser.hasBegun(), 'it waits for its turn').toBe(false);
      goOn();
      expect(await automatic).toEqual({ kind: 'sent' });
      expect(await byHand).toMatchObject({ delivered: 1 });
      expect(requests()).toHaveLength(2);
      expect(intentsOf(agent).get(contextGraphId)).toBe(second.toLowerCase());
    }, 60_000,
  );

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
