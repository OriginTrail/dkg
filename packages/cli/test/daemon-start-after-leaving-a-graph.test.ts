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
  answerOf, connect, joinMessagesOf, joinState, privateGraph, savedRows, sharedChain, startNode, stopNodesAfterEach, unconditionally,
} from '../../agent/test/_helpers/listed-member-nodes.js';
import { bootstrapConfiguredContextGraphs } from '../src/daemon/lifecycle.js';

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

  it.each<[string, { leaves: boolean; comesBack?: true; joins: boolean }]>([
    ['neither sends their request again nor joins with its late approval', { leaves: true, joins: false }],
    ['does both once they subscribe the graph again', { leaves: true, comesBack: true, joins: true }],
    ['does both when they never left it', { leaves: false, joins: true }],
  ])('%s', async (_what, { leaves, comesBack, joins }) => {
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
    if (comesBack) agent.subscribeToContextGraph(contextGraphId, { onChainId, syncMode: 'on-demand' });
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
});
