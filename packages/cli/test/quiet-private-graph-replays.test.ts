// SPDX-License-Identifier: Apache-2.0

import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import { DKGEvent, type SignedAuthorCatalogHeadEnvelopeV1 } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readinessApplied, readinessHead, readinessTarget } from '../../agent/test/_helpers/private-catalog-readiness-fixture.js';
import { CURATOR_PEER, GRAPH, MEMBER, startPrivateMember } from '../../agent/test/_helpers/private-member-agent.js';
import { RFC64_ROLLOUT_DEPLOYMENT, createRfc64RolloutAgentHarness } from '../../agent/test/_helpers/rfc64-rollout-agent-harness.js';
import type { Rfc64PersistenceV1 } from '../../agent/src/rfc64/persistence-v1.js';
import { Rfc64PeerRefusedReplayErrorV1 } from '../../agent/src/rfc64/public-catalog-transport-v1.js';
import { registerProjectSyncedReadinessPersistence, type ContextGraphReadinessStore } from '../src/context-graph-readiness.js';

// Use one agent module graph when CLI helpers import its public entry point.
vi.mock('@origintrail-official/dkg-agent', () => import('../../agent/src/index.js'));

/**
 * A node of an approved member of a private graph that is not registered on
 * chain: the started agent with its own catalog, authority refresh and replay
 * owners, and the daemon's reaction to their events. Only the other node's
 * answers and the chain's "no such name" are scripted.
 */

const OTHER_MEMBER_PEER = '12D3KooWCbanSuoj9F3KTrfescwN7dRvhkpvJzBYLzrZHKHhycdg';

const h = createRfc64RolloutAgentHarness();
afterEach(async () => { vi.restoreAllMocks(); await h.cleanup(); });

async function memberNode() {
  const { agent, member, lookups, follow } = await startPrivateMember(h);
  let provenance: ReturnType<ContextGraphReadinessStore['getContextGraphReadinessProvenance']> = null;
  registerProjectSyncedReadinessPersistence({
    agent, log: () => undefined,
    store: {
      getContextGraphReadinessProvenance: () => provenance,
      setContextGraphReadinessProvenance: (_id, next) => { provenance = { ...next, updatedAt: Date.now() }; },
    },
  });

  // Every node answers a request for its lists with `promised`, unless it refuses.
  const refusing = new Set<string>();
  const promised: ReturnType<typeof readinessTarget>[] = [];
  const service = Reflect.get(agent, 'rfc64PublicCatalogServiceV1');
  const persistence = Reflect.get(agent, 'rfc64PersistenceV1') as Rfc64PersistenceV1;
  const requests = vi.spyOn(service, 'requestCatalogHeadReplay').mockImplementation(async (input: { remotePeerId: string }) => {
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    if (refusing.has(input.remotePeerId)) {
      throw new Rfc64PeerRefusedReplayErrorV1('catalog-transport-policy-denied', 'not a member');
    }
    return { heads: [...promised] };
  });
  const peers: string[] = [];
  vi.spyOn(Reflect.get(agent, 'node').libp2p, 'getPeers').mockImplementation(() => [...peers]);

  /** The curator's list in this version: signed, promised, and not applied yet. */
  const curatorShares = async (version: string) => {
    const unsigned = readinessHead({
      networkId: RFC64_ROLLOUT_DEPLOYMENT.networkId, contextGraphId: GRAPH as never, authorAddress: member as never, version,
    });
    const head = { ...unsigned, signature: await MEMBER.signMessage(ethers.getBytes(unsigned.objectDigest)) } as SignedAuthorCatalogHeadEnvelopeV1;
    const staged = await persistence.controlObjects.stageVerifiedObjects([{
      envelope: head, issuerSignature: await verifyControlEnvelopeIssuerSignatureV1(head),
    }]);
    const accepted = service.acceptedPolicySnapshot(RFC64_ROLLOUT_DEPLOYMENT.networkId, GRAPH);
    promised.splice(0, promised.length, {
      ...readinessTarget(head), policyDigest: accepted.policyDigest,
      signatureVariantDigest: staged.objects[0].signatureVariantDigest,
    });
    return head;
  };
  /** The member's node has fetched and stored it. */
  const applies = (head: SignedAuthorCatalogHeadEnvelopeV1, previous: SignedAuthorCatalogHeadEnvelopeV1 | null = null) => {
    persistence.inventory.compareAndSwapAppliedCatalogHeadV1({
      ...readinessApplied(head), expectedCurrentCatalogHeadDigest: previous?.objectDigest ?? null,
    } as never);
  };
  await follow();
  const row = () => agent.getSubscribedContextGraphs().get(GRAPH);
  const askedOf = (peer: string) => requests.mock.calls.filter(([input]) => (input as { remotePeerId: string }).remotePeerId === peer).length;
  return { agent, peers, refusing, requests, askedOf, lookups, curatorShares, applies, row, provenance: () => provenance };
}

const seconds = (count: number) => new Promise((resolve) => { setTimeout(resolve, count * 1_000); });
const READY = { synced: true, sharedMemorySynced: true, metaSynced: true, pendingMeta: false };
/**
 * A node that has joined asks at once and then after 0.25, 1, 4, 15 and 30 seconds. On a slow
 * machine the short pauses are over before a test has the other node's list ready.
 */
const NEXT_ROUND_MS = 35_000;

/** Four seconds in which nobody shares anything: at most one round of requests may still end. */
async function expectQuiet(node: Awaited<ReturnType<typeof memberNode>>) {
  await seconds(1);
  node.requests.mockClear();
  node.lookups.mockClear();
  await seconds(4);
  expect(node.requests.mock.calls.length).toBeLessThanOrEqual(node.peers.length);
  expect(node.lookups.mock.calls.length).toBeLessThanOrEqual(10);
}

describe('a member of a private graph that is not registered, while nobody shares anything', () => {
  it('asks the other nodes for their lists a few times and stops once it has all of them', async () => {
    const node = await memberNode();
    node.applies(await node.curatorShares('1'));
    node.peers.push(CURATOR_PEER);
    await vi.waitFor(() => expect(node.row()).toMatchObject(READY), 20_000);
    expect(node.provenance()).toMatchObject({ sharedMemoryVerified: true });
    await expectQuiet(node);
  });

  it('keeps asking while a promised list is missing, and stops when it is there', async () => {
    const node = await memberNode();
    const head = await node.curatorShares('1');
    node.peers.push(CURATOR_PEER);
    await vi.waitFor(() => expect(node.requests.mock.calls.length).toBeGreaterThanOrEqual(2), NEXT_ROUND_MS);
    expect(node.row()).not.toMatchObject(READY);
    node.applies(head);
    await vi.waitFor(() => expect(node.row()).toMatchObject(READY), NEXT_ROUND_MS);
    await expectQuiet(node);
  });

  it('asks a member again that does not know this node yet, although the curator has answered', async () => {
    const node = await memberNode();
    node.applies(await node.curatorShares('1'));
    node.refusing.add(OTHER_MEMBER_PEER);
    node.peers.push(CURATOR_PEER, OTHER_MEMBER_PEER);
    await vi.waitFor(() => expect(node.row()).toMatchObject(READY), 20_000);
    await seconds(2);
    node.refusing.delete(OTHER_MEMBER_PEER);
    const before = node.askedOf(OTHER_MEMBER_PEER);
    await vi.waitFor(() => expect(node.askedOf(OTHER_MEMBER_PEER)).toBeGreaterThan(before), NEXT_ROUND_MS);
    await expectQuiet(node);
  });

  it('fetches a list whose announcement was lost with the next pass that refreshes the authority', async () => {
    const node = await memberNode();
    const first = await node.curatorShares('1');
    node.applies(first);
    node.peers.push(CURATOR_PEER);
    await vi.waitFor(() => expect(node.row()).toMatchObject(READY), 20_000);
    await expectQuiet(node);
    const second = await node.curatorShares('2');
    node.requests.mockClear();
    // What the timer of the refresh loop does every five minutes.
    Reflect.get(node.agent, 'rfc64PublicCatalogOwnerV1').requestAuthorityRefresh();
    // Asked for again while it is missing.
    await vi.waitFor(() => expect(node.askedOf(CURATOR_PEER)).toBeGreaterThanOrEqual(2), 10_000);
    expect(node.requests.mock.calls.length).toBe(node.askedOf(CURATOR_PEER));
    node.applies(second, first);
    await seconds(5);
    await expectQuiet(node);
  });

  it('marks the graph as ready again after its row was reset', async () => {
    const node = await memberNode();
    node.applies(await node.curatorShares('1'));
    node.peers.push(CURATOR_PEER);
    await vi.waitFor(() => expect(node.row()).toMatchObject(READY), 20_000);
    await seconds(1);
    for (const patch of [{ synced: false }, { sharedMemorySynced: false }, { pendingMeta: true }]) {
      node.agent.markContextGraphSubscriptionState(GRAPH, patch);
      node.agent.eventBus.emit(DKGEvent.CATALOG_READINESS_CHECK_REQUESTED, { contextGraphId: GRAPH });
      await vi.waitFor(() => expect(node.row()).toMatchObject(READY), 5_000);
    }
    await expectQuiet(node);
  });
});
