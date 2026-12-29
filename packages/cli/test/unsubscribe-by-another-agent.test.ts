// SPDX-License-Identifier: Apache-2.0
/**
 * An agent of this node that has nothing to do with a graph can know its name, and the
 * name's hash is public on chain. An unsubscribe by such an agent changes nothing about
 * a join that somebody else of this node waits for (#2862): the user has not left the
 * graph with that, also not after a restart.
 */
import { mkdir, readFile, rmdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@origintrail-official/dkg-agent', () => import('../../agent/src/index.js'));

import {
  connect, encoded, joinState, messengerOf, privateGraph, queuedWrites, restartNode, savedRows, sharedChain, startAutomatic, startNode, stopNodesAfterEach,
  storeAsEarlierVersion, unconditionally,
} from '../../agent/test/_helpers/listed-member-nodes.js';
import { nextRequestOf } from '../../agent/test/_helpers/graph-lock-watch.js';
import { callContextGraphRoute } from './_helpers/context-graph-route-call.js';

vi.mock('../../agent/src/requester-join-locks.js', async (importOriginal) => (
  (await import('../../agent/test/_helpers/graph-lock-watch.js')).watchGraphLock(await importOriginal())));

stopNodesAfterEach();

const STRANGER = '0x00000000000000000000000000000000000000a2';
/** A peer that isn't there. */
const NOBODY = '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6';

type TestNode = Awaited<ReturnType<typeof startNode>>;
const storeFileOf = (node: TestNode) => join(node.dataDir, 'store.nq');
const storeOnDisk = (node: TestNode) => readFile(storeFileOf(node));
/** The node ends without a last save, and starts again with `onDisk`: a stop would save what is still in memory. */
const crash = async (node: TestNode, onDisk: Buffer, chain: ReturnType<typeof sharedChain>, saved: ReturnType<typeof savedRows>) => {
  await node.agent.stop();
  await writeFile(storeFileOf(node), onDisk);
  return startNode('Member', chain, { wallet: node.wallet, dataDir: node.dataDir, ...saved });
};

describe('an unsubscribe of a graph that a user asked to join', () => {
  it.each([
    ['a stranger', 'hash', 'which the node has resolved', { leaves: false }],
    ['a stranger', 'hash', 'which the node has not resolved, while the graph is subscribed', { leaves: false }],
    ['a stranger', 'hash', 'after the restart that ended the subscription', { leaves: false }],
    ['a stranger', 'name', 'while the graph is subscribed', { leaves: false }],
    ['a stranger', 'name', 'after the restart that ended the subscription', { leaves: false }],
    ['a stranger with a request of its own', 'name', 'while the graph is subscribed', { leaves: false }],
    ['a stranger with a request of its own', 'name', 'after the restart that ended the subscription', { leaves: false }],
    ['a stranger with a request of its own', 'hash', 'which the node has resolved', { leaves: false }],
    ['a stranger with a request of its own by the hash', 'hash', 'which the node has not resolved, while the graph is subscribed', { leaves: false }],
    ['a stranger with a request of its own by the hash', 'name', 'while the graph is subscribed', { leaves: false }],
    ['the agent that asked', 'hash', 'which the node has resolved', { leaves: true }],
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
    let caller: string = by === 'the agent that asked' ? member.address : STRANGER;
    if (by.startsWith('a stranger with a request')) {
      // No curator has seen it: the peer it is sent to can't be reached.
      ({ agentAddress: caller } = await member.agent.registerAgent('stranger', { framework: 'test' }));
      const asked = by.endsWith('by the hash') ? hash : contextGraphId;
      await member.agent.forwardJoinRequest(asked, await member.agent.signJoinRequest(asked, caller), 'stranger', NOBODY).catch(() => undefined);
      expect(await joinState(member.agent, asked, caller)).toMatchObject({ status: 'pending' });
    }
    const answer = await callContextGraphRoute(member.agent, 'unsubscribe', { contextGraphId: id }, {
      by: by === 'the operator' ? by : caller as `0x${string}`,
    });
    await queuedWrites(member.agent);
    // Only who may read the graph is told its name.
    const isNamed = resolves && by === 'the operator';
    expect(answer).toEqual({
      status: 200,
      body: { unsubscribed: id, subscribed: false, coreHosted: false, ...(isNamed ? { unsubscribed: contextGraphId, requestedContextGraphId: hash } : {}) },
    });
    // By the name the subscription itself stops for anyone, as it always did, and by the hash only for who may read the graph.
    expect(isSubscribed()).toBe(!hasRestarted && reference === 'hash' && by !== 'the operator');

    member = await restartNode(member, chain, saved);
    await connect(member.agent, curator.agent);
    const { requestGeneration, origin } = (await joinState(member.agent, contextGraphId, member.address))!;
    expect(origin).toBe('manual-retry');
    expect(await member.agent.forwardAutomaticJoinRequest(contextGraphId, member.address, curatorPeer, unconditionally)).toEqual({ kind: leaves ? 'left' : 'sent' });
    expect(await member.agent.decideRequesterJoinRequest(contextGraphId, member.address, requestGeneration, 'approved', curatorPeer))
      .toMatchObject({ kind: leaves ? 'withdrawn' : 'approved' });
  }, 120_000);

  it.each([
    ['name', 'name'], ['name', 'hash'], ['hash', 'name'], ['hash', 'hash'],
  ] as const)('by the only agent that asked, by its %s, leaves a request alone that another agent makes by its %s after the node has looked for one', async (reference, asksBy) => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    await connect(member.agent, curator.agent);
    const curatorPeer = curator.agent.peerId;
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, {});
    const { agentAddress: second } = await member.agent.registerAgent('second', { framework: 'test' });
    const hash = member.agent.contextGraphWireId(contextGraphId);
    member.agent.setContextGraphSubscription(contextGraphId, {
      ...member.agent.subscribeToContextGraph(contextGraphId, { onChainId, syncMode: 'on-demand' }), onChainHash: hash,
    });
    const taken = vi.spyOn(messengerOf(member.agent), 'sendReliable').mockResolvedValue({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
    await member.agent.forwardJoinRequest(contextGraphId, await member.agent.signJoinRequest(contextGraphId), 'member', curatorPeer);
    await queuedWrites(member.agent);
    const asked = asksBy === 'hash' ? hash : contextGraphId;
    const delegation = await member.agent.signJoinRequest(asked, second);

    // The look finds no request of the second agent, and the unsubscribe goes on only once that has asked.
    const read = member.agent.readRequesterJoinRequestSummaries.bind(member.agent);
    const { promise: mayGoOn, resolve: goOn } = Promise.withResolvers<void>();
    let looks = 0;
    vi.spyOn(member.agent, 'readRequesterJoinRequestSummaries').mockImplementation(async (...args) => {
      const isLook = looks++ < 2; // For both ids of the graph.
      const found = await read(...args);
      if (isLook) await mayGoOn;
      return found;
    });
    const changes = vi.spyOn(member.agent, 'storeGraphLeft');
    const unsubscribed = callContextGraphRoute(member.agent, 'unsubscribe', { contextGraphId: reference === 'hash' ? hash : contextGraphId }, {
      by: member.address as `0x${string}`,
    });
    await vi.waitFor(() => expect(looks).toBe(2));
    const byUser = nextRequestOf(member.agent);
    const request = member.agent.forwardJoinRequest(asked, delegation, 'second', curatorPeer);
    try {
      await byUser.isWaiting;
      expect(byUser.hasBegun(), 'it waits for the look and the leave').toBe(false);
    } finally {
      goOn();
    }
    expect((await unsubscribed).status).toBe(200);
    expect(await request).toEqual({ delivered: 1, errors: [] });
    await queuedWrites(member.agent);
    // Not even for a moment: the second request would hide it.
    expect(changes.mock.calls.map(([, left]) => left)).toEqual([false]);
    taken.mockRestore();

    member = await restartNode(member, chain, saved);
    await connect(member.agent, curator.agent);
    const { requestGeneration } = (await joinState(member.agent, asked, second))!;
    expect((await member.agent.readGraphWish(asked)).hasLeft((await joinState(member.agent, asked, second))!)).toBe(false);
    vi.spyOn(messengerOf(member.agent), 'sendReliable').mockResolvedValue({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
    expect(await member.agent.forwardAutomaticJoinRequest(asked, second, curatorPeer, unconditionally)).toEqual({ kind: 'sent' });
    expect(await member.agent.decideRequesterJoinRequest(asked, second, requestGeneration, 'approved', curatorPeer)).toMatchObject({ kind: 'approved' });
  }, 60_000);

  it('by the hash of its name stops no subscription for an agent that only has a request of its own', async () => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    const { contextGraphId, onChainId } = await privateGraph(curator.agent, curator.address, {});
    // The node's user has the graph, and no request for it.
    const hash = member.agent.contextGraphWireId(contextGraphId);
    member.agent.setContextGraphSubscription(contextGraphId, {
      ...member.agent.subscribeToContextGraph(contextGraphId, { onChainId, syncMode: 'always-on' }), onChainHash: hash,
    }, { persist: true });
    expect(member.agent.resolveContextGraphIdAlias(hash)).toBe(contextGraphId);
    const isSubscribed = () => member.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed;
    const { agentAddress: caller } = await member.agent.registerAgent('stranger', { framework: 'test' });
    await member.agent.forwardJoinRequest(hash, await member.agent.signJoinRequest(hash, caller), 'stranger', NOBODY).catch(() => undefined);
    expect(await joinState(member.agent, hash, caller)).toMatchObject({ status: 'pending' });
    await queuedWrites(member.agent);
    const stored = saved.subscriptions.get(contextGraphId);
    expect(stored).toMatchObject({ subscribed: true });
    const unsubscribe = () => callContextGraphRoute(member.agent, 'unsubscribe', { contextGraphId: hash }, { by: caller as `0x${string}` });

    const store = Reflect.get(member.agent, 'store') as { insert(quads: Array<{ object: string }>): Promise<void> };
    const insert = store.insert.bind(store);
    const inserts = vi.spyOn(store, 'insert').mockImplementation(async (quads) => {
      if (quads.some(({ object }) => object === '"left"')) throw new Error('the disk is full');
      await insert(quads);
    });
    const failed = await unsubscribe();
    expect(failed).toMatchObject({ status: 503, body: { code: 'CONTEXT_GRAPH_LEAVE_NOT_STORED', contextGraphId: hash } });
    expect(JSON.stringify(failed.body)).not.toContain(contextGraphId);
    expect(failed.body.error).not.toContain('has stopped');
    expect(isSubscribed()).toBe(true);
    inserts.mockRestore();

    expect(await unsubscribe()).toEqual({ status: 200, body: { unsubscribed: hash, subscribed: false, coreHosted: false } });
    const onDisk = await storeOnDisk(member);
    expect(isSubscribed()).toBe(true);
    await queuedWrites(member.agent);
    expect(saved.subscriptions.get(contextGraphId), 'what the next start goes by').toEqual(stored);

    const hasLeft = async () => (await member.agent.readGraphWish(contextGraphId)).hasLeft({});
    expect(await hasLeft()).toBe(true);
    member = await crash(member, onDisk, chain, saved);
    expect(await hasLeft(), 'only the store tells that now').toBe(true);
    expect(saved.subscriptions.get(contextGraphId)).toEqual(stored);
  }, 60_000);

  it.each(['this version', 'an earlier version'])('by the name of the graph leaves the request alone that another agent made by the hash of it, with capitals, in %s', async (version) => {
    const chain = sharedChain();
    const curator = await startNode('Curator', chain);
    const saved = savedRows();
    let member = await startNode('Member', chain, saved);
    await connect(member.agent, curator.agent);
    const { contextGraphId } = await privateGraph(curator.agent, curator.address, {});
    const capitals = `0x${member.agent.contextGraphWireId(contextGraphId).slice(2).toUpperCase()}`;
    const curatorPeer = curator.agent.peerId;
    const generation = `0x${'1'.repeat(64)}`;
    if (version === 'this version') {
      // The user asked, and the node has sent that again.
      await member.agent.setRequesterJoinRequestPending(capitals, member.address, generation, curatorPeer);
      expect(await startAutomatic(member.agent, capitals, member.address, generation, curatorPeer)).toMatchObject({ kind: 'started' });
      expect(await joinState(member.agent, capitals, member.address)).toMatchObject({ status: 'pending', origin: 'manual-retry' });
    } else {
      // It is kept under the hash as it was typed.
      await storeAsEarlierVersion(member.agent, capitals, member.address, 'pending', generation, curatorPeer, 'manual-retry');
    }
    const { agentAddress: caller } = await member.agent.registerAgent('stranger', { framework: 'test' });
    vi.spyOn(messengerOf(member.agent), 'sendReliable').mockResolvedValue({ delivered: true, response: encoded({ ok: true, status: 'pending' }) });
    await member.agent.forwardJoinRequest(contextGraphId, await member.agent.signJoinRequest(contextGraphId, caller), 'stranger', curatorPeer);
    expect(await joinState(member.agent, contextGraphId, caller)).toMatchObject({ status: 'pending' });

    member = await restartNode(member, chain, saved); // Now it goes by the store alone.
    expect(await callContextGraphRoute(member.agent, 'unsubscribe', { contextGraphId }, { by: caller as `0x${string}` }))
      .toMatchObject({ status: 200, body: { unsubscribed: contextGraphId, subscribed: false } });

    member = await restartNode(member, chain, saved);
    const kept = (await joinState(member.agent, capitals, member.address))!;
    expect((await member.agent.readGraphWish(capitals)).hasLeft(kept)).toBe(false);
    expect(await startAutomatic(member.agent, capitals, member.address, generation, curatorPeer), 'the node repeats it').toMatchObject({ kind: 'started' });
    expect(await member.agent.decideRequesterJoinRequest(capitals, member.address, generation, 'approved', curatorPeer)).toMatchObject({ kind: 'approved' });
  }, 60_000);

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
    const unsubscribe = (options: { onAnswer?: (status: number) => void } = {}) => (
      callContextGraphRoute(member.agent, 'unsubscribe', { contextGraphId }, { by: 'the operator', ...options }));
    const store = Reflect.get(member.agent, 'store') as { insert(quads: Array<{ object: string }>): Promise<void>; flush(): Promise<void> };
    const notStored = { status: 503, body: { code: 'CONTEXT_GRAPH_LEAVE_NOT_STORED', retryable: true, contextGraphId } };
    const insert = store.insert.bind(store);
    const inserts = vi.spyOn(store, 'insert').mockImplementation(async (quads) => {
      if (quads.some(({ object }) => object === '"left"')) throw new Error('the disk is full');
      await insert(quads);
    });
    expect(await unsubscribe()).toMatchObject(notStored);
    expect(member.agent.subscribedContextGraphs.get(contextGraphId)?.subscribed).not.toBe(true);
    inserts.mockRestore();
    const file = storeFileOf(member);
    await mkdir(`${file}.tmp`); // The store writes this file first, and cannot now.
    expect(await unsubscribe()).toMatchObject(notStored);
    await rmdir(`${file}.tmp`);

    const flush = store.flush.bind(store);
    const steps: string[] = [];
    const { promise: mayBeSaved, resolve: goOn } = Promise.withResolvers<void>();
    vi.spyOn(store, 'flush').mockImplementation(async () => {
      steps.push('saving');
      await mayBeSaved;
      await flush();
      steps.push('saved');
    });
    const answer = unsubscribe({ onAnswer: (status) => { steps.push(`answered ${status}`); } });
    try {
      await vi.waitFor(() => expect(steps).toContain('saving'));
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    } finally {
      goOn();
    }
    expect(await answer).toMatchObject({ status: 200, body: { unsubscribed: contextGraphId, subscribed: false } });
    expect(steps).toEqual(['saving', 'saved', 'answered 200']);

    // The node crashes right then: what is on disk now is all there is.
    member = await crash(member, await storeOnDisk(member), chain, saved);
    const { requestGeneration } = (await joinState(member.agent, contextGraphId, member.address))!;
    expect(await member.agent.decideRequesterJoinRequest(contextGraphId, member.address, requestGeneration, 'approved', curatorPeer))
      .toMatchObject({ kind: 'withdrawn' });
  }, 60_000);
});
