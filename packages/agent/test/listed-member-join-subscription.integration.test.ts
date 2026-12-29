// SPDX-License-Identifier: Apache-2.0
/**
 * The subscription that a join by the node itself is for (#2862): on demand or for
 * good, and what happens when the user leaves the graph at any step of the join
 * or after a restart.
 */
import { SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';
import { describe, expect, it, vi } from 'vitest';
import type { ContextGraphSubscriptionRecord } from '../src/index.js';
import {
  aMinuteLater, answerOf, connect, dialsBeforeSending, encoded, eventually, intentsOf, isApproved, joinMessagesOf, joinState, logOf, messengerOf, privateGraph,
  received, restartNode, savedRows, share, sharedChain, startNode, stopNodesAfterEach, unconditionally,
} from './_helpers/listed-member-nodes.js';

stopNodesAfterEach();

describe("the user's subscription, across a join the node does by itself", () => {
  it('does not take the graphs that a start subscribes for the user\'s own choice', async () => {
    const changes: unknown[][] = [];
    const { agent } = await startNode('Member', sharedChain(), {
      beforeStart: (started) => {
        vi.spyOn(started, 'noteUserGraphChange').mockImplementation(async (...change) => { changes.push(change); });
      },
    });
    for (const system of Object.values(SYSTEM_CONTEXT_GRAPHS)) {
      expect(agent.subscribedContextGraphs.get(system)).toMatchObject({ subscribed: true });
    }
    expect(changes).toEqual([]);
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
    expect(await received(after.agent, contextGraphId, 'after')).toEqual(['"after"']);
    expect(requests()).toEqual([]);
    expect(after.agent.subscribedContextGraphs.get(contextGraphId)).toMatchObject({ subscribed: true, syncMode: 'on-demand' });
    expect([...subscriptions.keys()]).not.toContain(contextGraphId);
  }, 150_000);

  it.each(['signJoinRequest', 'rememberJoinIntent', 'dialling the curator\'s node'] as const)(
    'sends nothing when the user unsubscribed while the node was at %s', async (step) => {
      const chain = sharedChain();
      const curator = await startNode('Curator', chain);
      const member = await startNode('Member', chain);
      await connect(member.agent, curator.agent);
      const { contextGraphId, onChainId } = await privateGraph(
        curator.agent, curator.address, { allowedAgents: [member.address] },
      );
      const holdAfter = (method: 'signJoinRequest' | 'rememberJoinIntent') => {
        const { promise: reached, resolve: reach } = Promise.withResolvers<void>();
        const { promise: released, resolve: goOn } = Promise.withResolvers<void>();
        const run = (member.agent[method] as (...args: unknown[]) => Promise<unknown>).bind(member.agent);
        vi.spyOn(member.agent as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>, method)
          .mockImplementationOnce(async (...args) => {
            const result = await run(...args);
            reach();
            await released;
            return result;
          });
        return { reached, goOn };
      };
      const { reached, goOn } = step === 'signJoinRequest' || step === 'rememberJoinIntent' ? holdAfter(step)
        : (({ isDialling, goOn: dial }) => ({ reached: isDialling, goOn: dial }))(dialsBeforeSending(member.agent, curator.agent));
      const requests = joinMessagesOf(member.agent);
      const joined = vi.spyOn(member.agent, 'sendListedMemberJoin');
      member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
      await reached;
      // At the later steps the request is on record already, and has to be taken back.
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

  it('leaves only the node\'s own subscription when the user leaves the graph while the approval of their request, which the node sent again, is stored', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const curatorPeer = curator.agent.peerId;
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    const { address } = member;
    await connect(member.agent, curator.agent);
    // Nobody is listed, so the curator's user approves.
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, {});
    await member.agent.forwardJoinRequest(contextGraphId, await member.agent.signJoinRequest(contextGraphId), 'member', curatorPeer);
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId });
    const sendAgain = () => member.agent.forwardAutomaticJoinRequest(contextGraphId, address, curatorPeer, unconditionally);
    expect(await sendAgain()).toEqual({ kind: 'sent' });
    const asked = await joinState(member.agent, contextGraphId, address);
    expect(asked).toMatchObject({ status: 'pending', origin: 'manual-retry' });

    const persist = member.agent.persistJoinApprovalStateStrict.bind(member.agent);
    const stored = vi.fn();
    vi.spyOn(member.agent, 'persistJoinApprovalStateStrict').mockImplementation(async (...args) => {
      const save = saved.subscriptions.set.bind(saved.subscriptions);
      saved.subscriptions.set = (id, row) => {
        saved.subscriptions.set = save;
        stored(id, row.subscribed);
        member.agent.unsubscribeFromContextGraph(contextGraphId);
        // As a Core does for a graph that it finds on chain.
        member.agent.startContextGraphSubscription(contextGraphId, { onChainId, syncMode: 'on-demand' });
        return save(id, row);
      };
      await persist(...args).finally(() => { saved.subscriptions.set = save; });
    });
    const approvals = joinMessagesOf(curator.agent);
    const decided = vi.spyOn(member.agent, 'decideRequesterJoinRequest');
    await curator.agent.approveJoinRequest(contextGraphId, address, curator.address);
    expect(await answerOf(decided)).toMatchObject({ kind: 'approved', subscription: { syncMode: 'always-on' } });
    expect(await eventually(approvals, ([first]) => first?.answer !== undefined))
      .toMatchObject([{ answer: { delivered: true, response: { ok: true, skipped: true } } }]);
    expect(stored.mock.calls).toEqual([[contextGraphId, true]]);
    const subscribed = () => member.agent.subscribedContextGraphs.get(contextGraphId);
    expect(subscribed()).toMatchObject({ subscribed: true, syncMode: 'on-demand' });

    for (const isRestarted of [false, true]) {
      if (isRestarted) {
        member = await restartNode(member, chain, saved);
        await connect(member.agent, curator.agent);
        expect(subscribed()?.subscribed).not.toBe(true);
      }
      await member.agent.enqueueContextGraphSubscriptionPersistWrite(contextGraphId, async () => {});
      expect(saved.subscriptions.get(contextGraphId)?.subscribed).not.toBe(true);
      expect([...saved.memberships.values()].filter(({ source }) => source === 'join-approved')).toEqual([]);
      expect(await joinState(member.agent, contextGraphId, address)).toMatchObject(asked!);
      expect(await sendAgain()).toEqual({ kind: 'left' });
    }
  }, 120_000);

  it.each<[string, { leaves: 'before' | 'while it dials'; comesBack: 'at once' | 'later' }]>([
    ['they had left it before, and come back later', { leaves: 'before', comesBack: 'later' }],
    ['they had left it before, and come back while the node still handles that', { leaves: 'before', comesBack: 'at once' }],
    ['they leave it while the node dials the curator\'s, and come back while it still handles that', { leaves: 'while it dials', comesBack: 'at once' }],
  ])('sends the user\'s request again only once they come back to a graph that they left, and that the node has subscribed since: %s', async (_when, { leaves, comesBack }) => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const { agent, address } = await startNode('Member', chain);
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, { allowedAgents: [address] });
    const { peerId } = curator.agent;
    vi.spyOn(messengerOf(agent), 'sendReliable').mockResolvedValueOnce({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
    await agent.forwardJoinRequest(contextGraphId, await agent.signJoinRequest(contextGraphId, address), undefined, peerId);
    const asked = await joinState(agent, contextGraphId, address);
    expect(asked).toMatchObject({ status: 'pending', origin: 'manual' });
    if (leaves === 'before') agent.unsubscribeFromContextGraph(contextGraphId);
    await connect(agent, curator.agent);
    aMinuteLater();
    const requests = joinMessagesOf(agent);
    const before = requests().length;
    const joined = vi.spyOn(agent, 'forwardAutomaticJoinRequest');
    const said = logOf(agent, contextGraphId);
    const { promise: cameBack, resolve: comeBack } = Promise.withResolvers<void>();
    const send = agent.sendListedMemberJoin.bind(agent);
    vi.spyOn(agent, 'sendListedMemberJoin').mockImplementationOnce(async (...args) => {
      const result = await send(...args);
      if (comesBack === 'at once') await cameBack;
      return result;
    });
    // As a Core does for a graph that it finds on chain.
    const nodeSubscribes = () => agent.startContextGraphSubscription(contextGraphId, { onChainId, syncMode: 'always-on' });
    if (leaves === 'while it dials') {
      const { isDialling, goOn } = dialsBeforeSending(agent, curator.agent);
      nodeSubscribes();
      await isDialling;
      expect(await joinState(agent, contextGraphId, address)).toMatchObject({ status: 'pending', origin: 'manual-retry' });
      agent.unsubscribeFromContextGraph(contextGraphId);
      nodeSubscribes();
      goOn();
    } else {
      nodeSubscribes();
    }
    expect(await answerOf(joined)).toEqual({ kind: 'left' });
    if (comesBack === 'later') {
      expect(await eventually(said, (messages) => messages.some((message) => message.includes('its user has left it since'))))
        .toContainEqual(expect.stringContaining('its user has left it since'));
    }
    expect(requests()).toHaveLength(before);
    // Once the node has begun to send it again, an approval of it goes by that leave.
    expect(await joinState(agent, contextGraphId, address)).toEqual(leaves === 'while it dials' ? { ...asked, origin: 'manual-retry' } : asked);

    agent.subscribeToContextGraph(contextGraphId, { onChainId });
    comeBack();
    expect(await eventually(() => joinState(agent, contextGraphId, address), isApproved, 40_000))
      .toMatchObject({ origin: 'manual-retry', requestGeneration: asked!.requestGeneration });
    expect(requests()).toHaveLength(before + 1);
  }, 90_000);

  it('sends its own request for a subscription that the node starts after the user has left the graph', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const { agent, address } = await startNode('Member', chain);
    await connect(agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, { allowedAgents: [address] });
    agent.unsubscribeFromContextGraph(contextGraphId);
    expect(agent.knownGraphLeft(contextGraphId)).toBe(true);
    agent.startContextGraphSubscription(contextGraphId, { onChainId, syncMode: 'always-on' });
    expect(await eventually(() => joinState(agent, contextGraphId, address), isApproved, 40_000)).toMatchObject({ origin: 'automatic' });
  }, 60_000);

  it('leaves a subscription alone that the node starts by itself after the user has left the graph beside an approval', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    const { agent, address } = await startNode('Member', chain, saved);
    await connect(agent, curator.agent);
    const { contextGraphId } = await privateGraph(curator.agent, curator.address, {});
    expect(await agent.forwardJoinRequest(
      contextGraphId, await agent.signJoinRequest(contextGraphId, address), undefined, curator.agent.peerId,
    )).toMatchObject({ delivered: 1 });
    agent.subscribeToContextGraph(contextGraphId, { syncMode: 'on-demand' });
    expect(await agent.forwardAutomaticJoinRequest(contextGraphId, address, curator.agent.peerId, unconditionally)).toEqual({ kind: 'sent' });
    const persist = agent.persistJoinApprovalStateStrict.bind(agent);
    vi.spyOn(agent, 'persistJoinApprovalStateStrict').mockImplementationOnce(async (...args) => {
      await persist(...args);
      agent.unsubscribeFromContextGraph(contextGraphId);
      agent.startContextGraphSubscription(contextGraphId, { syncMode: 'always-on' });
    });
    const sync = vi.spyOn(agent, 'runImmediatePostApprovalSync');
    const approvals = joinMessagesOf(curator.agent);
    await curator.agent.approveJoinRequest(contextGraphId, address, curator.address);
    expect(await eventually(approvals, ([first]) => first?.answer !== undefined))
      .toMatchObject([{ message: { type: 'join-approved' }, answer: { delivered: true, response: { ok: true, skipped: true } } }]);
    // The node runs it, so it isn't recorded as ended, and nothing goes on for the user.
    expect(agent.subscribedContextGraphs.get(contextGraphId)).toMatchObject({ subscribed: true, syncMode: 'always-on' });
    await agent.enqueueContextGraphSubscriptionPersistWrite(contextGraphId, async () => {}); // What is queued.
    expect(saved.subscriptions.get(contextGraphId)).toMatchObject({ subscribed: true });
    expect(sync).not.toHaveBeenCalled();
    expect((await agent.readGraphWish(contextGraphId)).hasLeft({})).toBe(true);
  }, 90_000);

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
    // That the node applied an approval says nothing about what the user wants.
    expect((await after.agent.readGraphWish(contextGraphId)).hasLeft({ wantedSince: 'never' })).toBe((last ?? steps.at(-1)) === 'leaves');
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
    // The approval itself takes back what it had stored: a stop, or the next start, may never come to it.
    await agent.enqueueContextGraphSubscriptionPersistWrite(contextGraphId, async () => {}); // What is queued.
    expect(saved.subscriptions.get(contextGraphId)?.subscribed).not.toBe(true);
    await restart();
    expect(saved.subscriptions.get(contextGraphId)?.subscribed).not.toBe(true);
    expect(member.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed).not.toBe(true);
  }, 120_000);
});
