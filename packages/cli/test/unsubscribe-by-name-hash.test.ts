// SPDX-License-Identifier: Apache-2.0
/**
 * The hash of a graph's name is public on chain. Who unsubscribes by it and may not
 * read the graph changes nothing about a join that somebody else of this node waits
 * for (#2862): the user has not left the graph with that, also not after a restart.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@origintrail-official/dkg-agent', () => import('../../agent/src/index.js'));

import {
  connect, joinState, privateGraph, queuedWrites, restartNode, savedRows, sharedChain, startNode, stopNodesAfterEach, unconditionally,
} from '../../agent/test/_helpers/listed-member-nodes.js';
import { callContextGraphRoute } from './_helpers/context-graph-route-call.js';

stopNodesAfterEach();

const STRANGER = '0x00000000000000000000000000000000000000a2';

describe('an unsubscribe by the hash of the name of a graph that a user asked to join', () => {
  it.each([
    ['a stranger', 'that the node has resolved', { leaves: false }],
    ['a stranger', 'of a subscribed graph that the node has not resolved it to', { leaves: false }],
    ['a stranger', 'after the restart that ended the subscription', { leaves: false }],
    ['the operator', 'that the node has resolved', { leaves: true }],
    ['the operator', 'after the restart that ended the subscription', { leaves: true }],
  ] as const)('by %s, %s', async (by, when, { leaves }) => {
    const resolves = when === 'that the node has resolved';
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, {});
    const curatorPeer = curator.agent.peerId;
    // The user asks to join, and the node sends that request once more.
    await member.agent.forwardJoinRequest(contextGraphId, await member.agent.signJoinRequest(contextGraphId), 'member', curatorPeer);
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId, syncMode: 'on-demand' });
    expect(await member.agent.forwardAutomaticJoinRequest(contextGraphId, member.address, curatorPeer, unconditionally)).toEqual({ kind: 'sent' });
    const isSubscribed = () => member.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed === true;
    const hash = member.agent.contextGraphWireId(contextGraphId);
    if (resolves) {
      member.agent.setContextGraphSubscription(contextGraphId, { ...member.agent.subscribedContextGraphs.get(contextGraphId)!, onChainHash: hash });
    }
    const hasRestarted = when === 'after the restart that ended the subscription';
    if (hasRestarted) member = await restartNode(member, chain, saved);
    expect(isSubscribed()).toBe(!hasRestarted);

    expect(member.agent.resolveContextGraphIdAlias(hash)).toBe(resolves ? contextGraphId : null);
    const answer = await callContextGraphRoute(member.agent, 'unsubscribe', { contextGraphId: hash }, { by: by === 'the operator' ? by : STRANGER });
    await queuedWrites(member.agent);
    expect(answer).toEqual({
      status: 200,
      body: { unsubscribed: hash, subscribed: false, coreHosted: false, ...(resolves && leaves ? { unsubscribed: contextGraphId, requestedContextGraphId: hash } : {}) },
    });
    expect(isSubscribed()).toBe(!hasRestarted && !leaves);

    member = await restartNode(member, chain, saved);
    await connect(member.agent, curator.agent);
    const { requestGeneration, origin } = (await joinState(member.agent, contextGraphId, member.address))!;
    expect(origin).toBe('manual-retry');
    expect(await member.agent.forwardAutomaticJoinRequest(contextGraphId, member.address, curatorPeer, unconditionally)).toEqual({ kind: leaves ? 'left' : 'sent' });
    expect(await member.agent.decideRequesterJoinRequest(contextGraphId, member.address, requestGeneration, 'approved', curatorPeer))
      .toMatchObject({ kind: leaves ? 'withdrawn' : 'approved' });
  }, 120_000);
});
