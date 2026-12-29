// SPDX-License-Identifier: Apache-2.0
/**
 * An agent of this node that has nothing to do with a graph can know its name, and the
 * name's hash is public on chain. An unsubscribe by such an agent changes nothing about
 * a join that somebody else of this node waits for (#2862): the user has not left the
 * graph with that, also not after a restart.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('@origintrail-official/dkg-agent', () => import('../../agent/src/index.js'));

import {
  connect, joinState, privateGraph, queuedWrites, restartNode, savedRows, sharedChain, startNode, stopNodesAfterEach, unconditionally,
} from '../../agent/test/_helpers/listed-member-nodes.js';
import { callContextGraphRoute } from './_helpers/context-graph-route-call.js';

stopNodesAfterEach();

const STRANGER = '0x00000000000000000000000000000000000000a2';

describe('an unsubscribe of a graph that a user asked to join', () => {
  it.each([
    ['a stranger', 'hash', 'which the node has resolved', { leaves: false }],
    ['a stranger', 'hash', 'which the node has not resolved, while the graph is subscribed', { leaves: false }],
    ['a stranger', 'hash', 'after the restart that ended the subscription', { leaves: false }],
    ['a stranger', 'name', 'while the graph is subscribed', { leaves: false }],
    ['a stranger', 'name', 'after the restart that ended the subscription', { leaves: false }],
    ['the agent that asked', 'name', 'while the graph is subscribed', { leaves: true }],
    ['the agent that asked', 'name', 'after the restart that ended the subscription', { leaves: true }],
    ['the operator', 'hash', 'which the node has resolved', { leaves: true }],
    ['the operator', 'hash', 'after the restart that ended the subscription', { leaves: true }],
    ['the operator', 'name', 'after the restart that ended the subscription', { leaves: true }],
  ] as const)('by %s, by its %s, %s', async (by, reference, when, { leaves }) => {
    const resolves = when === 'which the node has resolved';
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
    const id = reference === 'hash' ? hash : contextGraphId;
    const answer = await callContextGraphRoute(member.agent, 'unsubscribe', { contextGraphId: id }, {
      by: by === 'the operator' ? by : by === 'a stranger' ? STRANGER : member.address as `0x${string}`,
    });
    await queuedWrites(member.agent);
    expect(answer).toEqual({
      status: 200,
      body: { unsubscribed: id, subscribed: false, coreHosted: false, ...(resolves && leaves ? { unsubscribed: contextGraphId, requestedContextGraphId: hash } : {}) },
    });
    // By the name the subscription itself stops for anyone, as it always did.
    expect(isSubscribed()).toBe(!hasRestarted && !leaves && reference === 'hash');

    member = await restartNode(member, chain, saved);
    await connect(member.agent, curator.agent);
    const { requestGeneration, origin } = (await joinState(member.agent, contextGraphId, member.address))!;
    expect(origin).toBe('manual-retry');
    expect(await member.agent.forwardAutomaticJoinRequest(contextGraphId, member.address, curatorPeer, unconditionally)).toEqual({ kind: leaves ? 'left' : 'sent' });
    expect(await member.agent.decideRequesterJoinRequest(contextGraphId, member.address, requestGeneration, 'approved', curatorPeer))
      .toMatchObject({ kind: leaves ? 'withdrawn' : 'approved' });
  }, 120_000);

  it('is reported as done only once it is stored, and can be repeated after a write that failed', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    await connect(member.agent, curator.agent);
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, {});
    const curatorPeer = curator.agent.peerId;
    await member.agent.forwardJoinRequest(contextGraphId, await member.agent.signJoinRequest(contextGraphId), 'member', curatorPeer);
    member.agent.subscribeToContextGraph(contextGraphId, { onChainId, syncMode: 'on-demand' });
    expect(await member.agent.forwardAutomaticJoinRequest(contextGraphId, member.address, curatorPeer, unconditionally)).toEqual({ kind: 'sent' });
    await queuedWrites(member.agent);
    const unsubscribe = () => callContextGraphRoute(member.agent, 'unsubscribe', { contextGraphId }, { by: 'the operator' });
    const store = Reflect.get(member.agent, 'store') as { insert(quads: Array<{ object: string }>): Promise<void> };
    const insert = store.insert.bind(store);
    let isFull = true;
    vi.spyOn(store, 'insert').mockImplementation(async (quads) => {
      if (isFull && quads.some(({ object }) => object === '"left"')) throw new Error('the disk is full');
      await insert(quads);
    });
    expect(await unsubscribe()).toMatchObject({ status: 503, body: { code: 'CONTEXT_GRAPH_LEAVE_NOT_STORED', retryable: true, contextGraphId } });
    expect(member.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed).not.toBe(true);
    isFull = false;
    expect(await unsubscribe()).toMatchObject({ status: 200, body: { unsubscribed: contextGraphId, subscribed: false } });

    member = await restartNode(member, chain, saved);
    const { requestGeneration } = (await joinState(member.agent, contextGraphId, member.address))!;
    expect(await member.agent.decideRequesterJoinRequest(contextGraphId, member.address, requestGeneration, 'approved', curatorPeer))
      .toMatchObject({ kind: 'withdrawn' });
  }, 60_000);
});
