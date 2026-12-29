// SPDX-License-Identifier: Apache-2.0
/**
 * The daemon subscribes the configured and the network's default graphs at every
 * start. That is not the user coming back to a graph that they have left: what
 * they asked for before stays over until they subscribe it themselves (#2862).
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@origintrail-official/dkg-agent', () => import('../../agent/src/index.js'));

import type { DKGAgent } from '../../agent/src/index.js';
import {
  aMinuteLater, answerOf, connect, eventually, joinMessagesOf, joinState, privateGraph, restartNode, savedRows, sharedChain, startNode,
  stopNodesAfterEach, unconditionally, withoutChain,
} from '../../agent/test/_helpers/listed-member-nodes.js';
import { CONTEXT_GRAPH_READINESS_VERSION } from '../src/context-graph-readiness.js';
import { bootstrapConfiguredContextGraphs } from '../src/daemon/lifecycle.js';
import { daemonState } from '../src/daemon/state.js';
import type { CatchupJob } from '../src/daemon/types.js';
import { callContextGraphRoute } from './_helpers/context-graph-route-call.js';
import { emptyCatchupTracker } from './_helpers/readiness-subscribe-routes.js';

stopNodesAfterEach();

const subscribeAtStart = (agent: DKGAgent, graphs: { configured?: string[]; networkDefault?: string[] }) =>
  bootstrapConfiguredContextGraphs({
    agent,
    configuredContextGraphIds: graphs.configured ?? [],
    networkDefaultContextGraphIds: graphs.networkDefault ?? [],
    log: () => {},
  });

describe('a graph that the user has left, at the next start of the daemon', () => {
  it('stays left when the daemon subscribes it, in each of its ways, until the user subscribes it', async () => {
    const { agent } = await startNode('Member', sharedChain());
    const ensureLocal = agent.ensureContextGraphLocal.bind(agent);
    vi.spyOn(agent, 'ensureContextGraphLocal').mockImplementation(async (options) => {
      if (options.id === 'default-not-set-up') throw new Error('the store is busy');
      await ensureLocal(options);
    });
    const configured = ['configured'];
    const networkDefault = ['default', 'default-not-set-up'];
    const all = [...configured, ...networkDefault];
    const left = () => all.map((id) => agent.knownGraphLeft(id));
    const subscribed = () => all.map((id) => agent.subscribedContextGraphs.get(id)?.subscribed);

    await subscribeAtStart(agent, { configured, networkDefault });
    expect(subscribed()).toEqual([true, true, true]);
    expect(left()).toEqual([undefined, undefined, undefined]);
    for (const id of all) agent.unsubscribeFromContextGraph(id);
    expect(subscribed()).toEqual([false, false, false]);

    // The default graph exists now, which is another way.
    await subscribeAtStart(agent, { configured, networkDefault });
    expect(subscribed()).toEqual([true, true, true]);
    expect(left()).toEqual([true, true, true]);
    for (const id of all) agent.subscribeToContextGraph(id);
    expect(left()).toEqual([false, false, false]);
  }, 60_000);

  it.each<[string, { leaves: boolean; joins: boolean }]>([
    ['neither sends their request again nor joins with its late approval', { leaves: true, joins: false }],
    ['does both when they never left it', { leaves: false, joins: true }],
  ])('%s', async (_what, { leaves, joins }) => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    const before = await startNode('Member', chain, saved);
    await connect(before.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, {});
    const curatorPeer = curator.agent.peerId;
    // The user asks to join, and the node sends that request once more.
    await before.agent.forwardJoinRequest(contextGraphId, await before.agent.signJoinRequest(contextGraphId), 'member', curatorPeer);
    before.agent.subscribeToContextGraph(contextGraphId, { onChainId, syncMode: 'on-demand' });
    expect(await before.agent.forwardAutomaticJoinRequest(contextGraphId, before.address, curatorPeer, unconditionally)).toEqual({ kind: 'sent' });
    if (leaves) before.agent.unsubscribeFromContextGraph(contextGraphId);
    await before.agent.stop();

    const { agent, address } = await startNode('Member', chain, { wallet: before.wallet, dataDir: before.dataDir, ...saved });
    await subscribeAtStart(agent, { configured: [contextGraphId] });
    expect(agent.subscribedContextGraphs.get(contextGraphId)).toMatchObject({ subscribed: true, syncMode: 'always-on' });
    await connect(agent, curator.agent);
    expect(await agent.forwardAutomaticJoinRequest(contextGraphId, address, curatorPeer, unconditionally)).toEqual({ kind: joins ? 'sent' : 'left' });

    const decided = vi.spyOn(agent, 'decideRequesterJoinRequest');
    const approvals = joinMessagesOf(curator.agent);
    await curator.agent.approveJoinRequest(contextGraphId, address, curator.address);
    expect(await answerOf(decided)).toMatchObject({ kind: joins ? 'approved' : 'withdrawn' });
    await vi.waitFor(() => expect(approvals()[0]?.answer).toMatchObject({ response: { ok: true, ...(joins ? {} : { skipped: true }) } }), 20_000);
    expect(await joinState(agent, contextGraphId, address)).toMatchObject({ status: joins ? 'approved' : 'pending' });
    expect((await agent.readGraphWish(contextGraphId)).hasLeft({ wantedSince: 'never' })).toBe(!joins);
  }, 120_000);

  // The route begins a catch-up, hands back the one that runs, or has nothing to do.
  it.each([
    ['queued', 'sends their request again and joins'], ['running', 'sends their request again and joins'],
    // It has the graph's metadata already, so it needs no answer from the curator.
    ['done', 'joins, without sending their request again,'],
  ] as const)(
    'with a catch-up that is %s, it %s with its late approval once they subscribe it through the daemon',
    async (catchup) => {
      const chain = sharedChain();
      const curator = await startNode('Curator', chain);
      const saved = savedRows();
      let member = await startNode('Member', chain, saved);
      await connect(member.agent, curator.agent);
      const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, { allowedAgents: [member.address] });
      withoutChain(curator.agent); // So its user has to approve.
      const curatorPeer = curator.agent.peerId;
      await member.agent.forwardJoinRequest(contextGraphId, await member.agent.signJoinRequest(contextGraphId), 'member', curatorPeer);
      member.agent.subscribeToContextGraph(contextGraphId, { onChainId, syncMode: 'on-demand' });
      expect(await member.agent.forwardAutomaticJoinRequest(contextGraphId, member.address, curatorPeer, unconditionally)).toEqual({ kind: 'sent' });
      member.agent.unsubscribeFromContextGraph(contextGraphId);
      const asked = await joinState(member.agent, contextGraphId, member.address);

      member = await restartNode(member, chain, saved);
      const { agent, address } = member;
      await connect(agent, curator.agent);
      aMinuteLater();
      const forwarded = vi.spyOn(agent, 'forwardAutomaticJoinRequest');
      await subscribeAtStart(agent, { configured: [contextGraphId] });
      agent.bindSubscriptionOnChainId(contextGraphId, agent.subscribedContextGraphs.get(contextGraphId)!, onChainId);
      expect(await answerOf(forwarded)).toEqual({ kind: 'left' });

      const catchupTracker = emptyCatchupTracker();
      if (catchup === 'running') {
        catchupTracker.jobs.set('running', { jobId: 'running', contextGraphId, status: 'running', includeWorkspace: true } as CatchupJob);
        catchupTracker.latestByContextGraph.set(contextGraphId, 'running');
      }
      if (catchup === 'done') {
        agent.setContextGraphSubscription(contextGraphId, {
          ...agent.subscribedContextGraphs.get(contextGraphId)!, synced: true, sharedMemorySynced: true, metaSynced: true, pendingMeta: false,
        });
        vi.spyOn(agent, 'hasConfirmedMetaState').mockResolvedValue(true);
      }
      daemonState.catchupRunner = { run: () => new Promise(() => {}), close: async () => {} };
      const subscribes = vi.spyOn(agent, 'subscribeToContextGraph');
      const looks = vi.spyOn(agent, 'awaitsSubscribedMetadata');
      expect(await callContextGraphRoute(agent, 'subscribe', { contextGraphId }, {
        by: address as `0x${string}`,
        catchupTracker,
        dashDb: {
          getContextGraphReadinessProvenance: () => (catchup !== 'done' ? null : {
            version: CONTEXT_GRAPH_READINESS_VERSION, durableVerified: true, sharedMemoryVerified: true, updatedAt: 0,
          }),
        },
      })).toMatchObject({ status: 200, body: { subscribed: contextGraphId, syncMode: 'always-on', catchup: { status: catchup } } });
      expect(subscribes).toHaveBeenCalledTimes(catchup === 'queued' ? 1 : 0);

      if (catchup === 'done') {
        await vi.waitFor(() => expect(looks, 'the node looks at the graph again').toHaveReturnedWith(false), 20_000);
      } else {
        const again = await eventually(() => forwarded.mock.settledResults[1], (result) => (result?.type ?? 'incomplete') !== 'incomplete');
        expect(again).toEqual({ type: 'fulfilled', value: { kind: 'sent' } });
      }

      const decided = vi.spyOn(agent, 'decideRequesterJoinRequest');
      await curator.agent.approveJoinRequest(contextGraphId, address, curator.address);
      expect(await answerOf(decided)).toMatchObject({ kind: 'approved' });
      expect(await eventually(() => joinState(agent, contextGraphId, address), (state) => state?.status === 'approved'))
        .toMatchObject({ status: 'approved', requestGeneration: asked!.requestGeneration });
      expect(forwarded).toHaveBeenCalledTimes(catchup === 'done' ? 1 : 2);
      expect((await agent.readGraphWish(contextGraphId)).hasLeft({ wantedSince: 'never' })).toBe(false);
    },
    120_000,
  );
});
