// SPDX-License-Identifier: Apache-2.0
/**
 * What the user chose, across a join the node does by itself (#2862): another
 * agent, a rejection, another way to subscribe, or leaving the graph, at any
 * step of the join and after a restart.
 */
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import type { ContextGraphSubscriptionRecord } from '../src/index.js';
import {
  always, aMinuteLater, answerOf, connect, eventually, intentsOf, isApproved, joinMessagesOf, joinState,
  logOf, privateGraph, proofQuestionsOf, received, savedRows, share, sharedChain, sleep, startNode, subscribeAndLook,
  stopNodesAfterEach,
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
    // The curator cannot read its chain for a moment, so it leaves the decision to its user.
    const authority = vi.spyOn(curator.agent, 'resolveSwmRegisteredAuthority')
      .mockResolvedValue({ kind: 'unavailable', reason: 'chain-access-policy-unavailable', detail: 'busy' } as never);
    const onDemand = { onChainId, syncMode: 'on-demand' as const };
    const forwarded = vi.spyOn(member.agent, 'forwardAutomaticJoinRequest');
    member.agent.subscribeToContextGraph(contextGraphId, onDemand);
    expect(await answerOf(forwarded)).toMatchObject({ kind: 'delivery', delivered: 1 });
    expect(await joinState(member.agent, contextGraphId, member.address)).toMatchObject({ status: 'pending', origin: 'automatic' });
    expect(await curator.agent.listPendingJoinRequests(contextGraphId)).toHaveLength(1);
    authority.mockRestore();
    aMinuteLater();
    member.agent.subscribeToContextGraph(contextGraphId, onDemand);
    expect(await eventually(() => joinState(member.agent, contextGraphId, member.address), isApproved))
      .toMatchObject({ status: 'approved', origin: 'automatic' });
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
    // The curator's node cannot read its chain, so it leaves the decision to its user.
    vi.spyOn(curator.agent, 'resolveSwmRegisteredAuthority')
      .mockResolvedValue({ kind: 'unavailable', reason: 'chain-access-policy-unavailable', detail: 'busy' } as never);
    const state = () => joinState(member.agent, contextGraphId, member.address);
    const forwarded = vi.spyOn(member.agent, 'forwardAutomaticJoinRequest');
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await answerOf(forwarded)).toMatchObject({ kind: 'delivery', delivered: 1 });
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
        contextGraphId, await agent.signJoinRequest(contextGraphId, address), 'member', curator.agent.peerId,
        (known) => known.length === 0, always,
      );
      await reached;
      const byHand = agent.forwardJoinRequest(
        contextGraphId, await agent.signJoinRequest(contextGraphId, second), 'second', curator.agent.peerId,
      );
      await sleep(200);
      expect(await joinState(agent, contextGraphId, second), 'it waits for its turn').toBeNull();
      goOn();
      expect(await automatic).toMatchObject({ kind: 'delivery', delivered: 1 });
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
    // The curator's node cannot read its chain, so it leaves the decision to its user.
    const authority = vi.spyOn(curator.agent, 'resolveSwmRegisteredAuthority')
      .mockResolvedValue({ kind: 'unavailable', reason: 'chain-access-policy-unavailable', detail: 'busy' } as never);
    const forwarded = vi.spyOn(before.agent, 'forwardAutomaticJoinRequest');
    const start = Date.now();
    before.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    expect(await answerOf(forwarded)).toMatchObject({ kind: 'delivery', delivered: 1 });
    const asked = await joinState(before.agent, contextGraphId, before.address);
    expect(asked).toMatchObject({ status: 'pending', origin: 'automatic', sentAt: expect.any(Number) });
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

  it.each(['approved', 'rejected'] as const)(
    'judges a repeated request under the lock that records a decision: %s stands, except when the user asks', async (status) => {
      const { agent, address } = await startNode('Member', sharedChain());
      const graph = `${ethers.Wallet.createRandom().address.toLowerCase()}/foreign`;
      const generation = (digit: number) => `0x${String(digit).repeat(64)}`;
      const ask = (digit: number) => agent.startAutomaticJoinRequest(graph, address, generation(digit), 'curator', always);
      agent.setContextGraphSubscription(graph, { subscribed: true, synced: false });
      expect(await ask(1)).toEqual({ kind: 'started', previous: null });
      const [decision, repeated] = await Promise.all([
        agent.decideRequesterJoinRequest(graph, address, generation(1), status, 'curator'), ask(2),
      ]);
      expect(decision).toMatchObject({ kind: status });
      expect(repeated).toEqual({ kind: 'decided', status });
      const decided = await joinState(agent, graph, address);
      expect(decided).toMatchObject({ status, requestGeneration: generation(1) });
      expect(await agent.setRequesterJoinRequestPending(graph, address, generation(3), 'curator')).toEqual(decided);
      expect(await joinState(agent, graph, address)).toMatchObject({ status: 'pending', requestGeneration: generation(3) });
    }, 60_000);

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
    expect(await received(after.agent, contextGraphId, 'after')).toBe(1);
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
    const requestOf = async (agentAddress: string) => [
      contextGraphId, await agent.signJoinRequest(contextGraphId, agentAddress), 'member', curator.agent.peerId,
    ] as const;
    const [own, byHand] = [await requestOf(address), await requestOf(second)];
    const approvals = joinMessagesOf(curator.agent);
    const isPending = () => joinState(agent, contextGraphId, second).then((state) => state?.status === 'pending');
    let asked: Promise<unknown> | undefined;
    const run = (agent[step] as (...args: unknown[]) => Promise<unknown>).bind(agent);
    vi.spyOn(agent as unknown as Record<string, typeof run>, step).mockImplementationOnce(async (...args) => {
      asked = agent.forwardJoinRequest(...byHand);
      // While the node records its own request, the user's waits for its turn.
      if (step !== 'rememberJoinIntent') expect(await eventually(isPending, Boolean)).toBe(true);
      return run(...args);
    });
    await agent.forwardAutomaticJoinRequest(...own, always, always);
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
    const state = () => joinState(member.agent, contextGraphId, member.address);
    await member.agent.forwardAutomaticJoinRequest(...await request(), always, always);
    expect(await state()).toMatchObject({ status: 'pending', origin: 'automatic' });
    await member.agent.forwardJoinRequest(...await request());
    expect(await state()).toMatchObject({ status: 'pending', origin: 'manual' });
    // What the node sends for an on-demand subscription is still the user's request, which asks for more.
    member.agent.setContextGraphSubscription(contextGraphId, { subscribed: true, synced: false, syncMode: 'on-demand' });
    await member.agent.forwardAutomaticJoinRequest(...await request(), always, always);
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

  it.each([
    ['does not subscribe a graph again', 'the node sent again', true], ['still subscribes a graph', 'only the user sent', false],
  ])('%s after the user left it, for a request by hand that %s, also after a restart', async (_what, _who, again) => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    const before = await startNode('Member', chain, saved);
    await connect(before.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, {});
    const request = async () => [
      contextGraphId, await before.agent.signJoinRequest(contextGraphId), 'member', curator.agent.peerId,
    ] as const;
    await before.agent.forwardJoinRequest(...await request());
    before.agent.setContextGraphSubscription(contextGraphId, { subscribed: true, synced: false, onChainId });
    if (again) await before.agent.forwardAutomaticJoinRequest(...await request(), always, always);
    const sent = await joinState(before.agent, contextGraphId, before.address);
    expect(sent).toMatchObject({ status: 'pending', origin: again ? 'manual-retry' : 'manual' });
    before.agent.unsubscribeFromContextGraph(contextGraphId);
    await before.agent.enqueueContextGraphSubscriptionPersistWrite(contextGraphId, async () => {}); // What is queued.
    await before.agent.stop();

    // The curator decides after the restart.
    const after = await startNode('Member', chain, { wallet: before.wallet, dataDir: before.dataDir, ...saved });
    await connect(after.agent, curator.agent);
    const isSubscribed = () => after.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed === true;
    expect(isSubscribed()).toBe(false);
    const decided = vi.spyOn(after.agent, 'decideRequesterJoinRequest');
    const approvals = joinMessagesOf(curator.agent);
    await curator.agent.approveJoinRequest(contextGraphId, after.address, curator.address);
    expect(await answerOf(decided)).toMatchObject({ kind: again ? 'withdrawn' : 'approved' });
    expect(await eventually(approvals, ([first]) => first?.answer !== undefined)).toMatchObject([{
      message: { type: 'join-approved', contextGraphId, agentAddress: after.address },
      answer: { type: 'fulfilled', delivered: true, response: { ok: true, ...(again ? { skipped: true } : {}) } },
    }]);
    expect(isSubscribed()).toBe(!again);
    expect(saved.subscriptions.get(contextGraphId)?.subscribed === true).toBe(!again);
    expect([...saved.memberships.values()].filter(({ source }) => source === 'join-approved')).toHaveLength(again ? 0 : 1);
    expect(await joinState(after.agent, contextGraphId, after.address)).toEqual(
      again ? sent : expect.objectContaining({ status: 'approved' }),
    );
  }, 120_000);

  it.each([
    ['', false], [', although the curator approved the listed one before', true],
  ])('leaves the graph to the user who asked for an agent that is not listed%s', async (_when, approvedBefore) => {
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
      await member.agent.startAutomaticJoinRequest(...own, curator.agent.peerId, always);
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
      .toEqual({ agentAddress: second, status: 'pending', agentChosenByUser: true, sentAt: expect.any(Number) });
    const asked = proofQuestionsOf(member.agent);
    const recovered = vi.spyOn(member.agent, 'recoverPendingJoinApprovalMetadata');
    await subscribeAndLook(
      member.agent, contextGraphId, onChainId,
      { kind: 'listed', agents: [member.address] }, `Agent ${second} asked to join`,
    );
    expect(asked()).toEqual([]);
    expect(recovered).not.toHaveBeenCalled();
    expect(await joinState(member.agent, contextGraphId, member.address)).toEqual(before);
    expect(intentsOf(member.agent).get(contextGraphId)).toBe(second.toLowerCase());
  }, 60_000);
});
