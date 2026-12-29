// SPDX-License-Identifier: Apache-2.0
/**
 * The hash of a graph's name is public on chain. Who unsubscribes by it and may not
 * read the graph changes nothing about a join that somebody else of this node waits
 * for (#2862): the user has not left the graph with that, also not after a restart.
 */
import { createServer } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@origintrail-official/dkg-agent', () => import('../../agent/src/index.js'));

import type { DKGAgent } from '../../agent/src/index.js';
import {
  connect, joinState, privateGraph, queuedWrites, restartNode, savedRows, sharedChain, startNode, stopNodesAfterEach, unconditionally,
} from '../../agent/test/_helpers/listed-member-nodes.js';
import { handleContextGraphRoutes } from '../src/daemon/routes/context-graph.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

stopNodesAfterEach();
const closing: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closing.splice(0)) await close(); });

const STRANGER = '0x00000000000000000000000000000000000000a2';

async function unsubscribe(agent: DKGAgent, contextGraphId: string, by: 'a stranger' | 'the operator') {
  const authentication = requestAuthentication(by === 'the operator' ? { kind: 'nodeOperator' } : { kind: 'agent', agentAddress: STRANGER });
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    void handleContextGraphRoutes({
      req, res, agent, url, path: url.pathname, authentication, config: {}, requestAgentAddress: by === 'the operator' ? undefined : STRANGER,
    } as unknown as Parameters<typeof handleContextGraphRoutes>[0]);
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  closing.push(() => new Promise((resolve) => { server.close(() => resolve()); }));
  const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/context-graph/unsubscribe`, {
    method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ contextGraphId }),
  });
  await queuedWrites(agent);
  return { status: response.status, body: await response.json() };
}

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
    const answer = await unsubscribe(member.agent, hash, by);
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
