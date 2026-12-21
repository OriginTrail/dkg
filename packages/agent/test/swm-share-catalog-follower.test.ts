// SPDX-License-Identifier: Apache-2.0
import { assertCanonicalDigest, assertContextGraphIdV1 } from '@origintrail-official/dkg-core';
import { expect, it, vi } from 'vitest';
import { answerRfc64CatalogHeadReplayRequestV1 } from '../src/internal/catalog-head-replay-peers.js';
import { createAppliedCatalogHeadsSnapshotV1 } from '../src/rfc64/inventory-v1/index.js';
import {
  RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
  type Rfc64PublicCatalogHeadReplayRequestV1,
} from '../src/rfc64/public-catalog-transport-v1.js';
import { sharedMemoryFollowersOf } from '../src/swm/shared-memory-followers.js';
import { NETWORK, readinessApplied, readinessHead } from './_helpers/private-catalog-readiness-fixture.js';
import { agentWith, GRAPH, PEER_B } from './_helpers/swm-share-fanout-agent.js';

const policy = `0x${'ab'.repeat(32)}`;
assertCanonicalDigest(policy);
assertContextGraphIdV1(GRAPH);
const request: Rfc64PublicCatalogHeadReplayRequestV1 = {
  contextGraphId: GRAPH,
  kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
  networkId: NETWORK,
  policyDigest: policy,
};
const log = { info: () => {}, warn: () => {} };

it.each([
  ['accepted replay', policy, [PEER_B]],
  ['policy mismatch', `0x${'cd'.repeat(32)}`, []],
  ['missing policy', undefined, []],
] as const)('delivers a subgraph share after a catalog request alone (%s)', async (
  _, acceptedPolicyDigest, expected,
) => {
  const { agent, share } = await agentWith({ subscribers: [], followers: [] });
  expect(await share('reports')).toEqual([]);
  answerRfc64CatalogHeadReplayRequestV1({
    request, remotePeerId: PEER_B, followers: sharedMemoryFollowersOf(agent), acceptedPolicyDigest, log,
    queue: () => ({ status: 'admitted', newlyQueued: true, completion: Promise.resolve({ announced: 1 }) }),
  });
  expect(await share('reports')).toEqual(expected);
});

it('keeps an admitted follower while a catalog announcement stalls and after its failure', async () => {
  const { agent, share } = await agentWith({ subscribers: [], followers: [] });
  const head = readinessHead({ contextGraphId: request.contextGraphId });
  const inventory = createAppliedCatalogHeadsSnapshotV1([readinessApplied(head)]);
  let fail!: (error: Error) => void;
  const pending = new Promise<never>((_, reject) => { fail = reject; });
  const announceCatalogHead = vi.fn(() => pending);
  // Supply one current head to the real queue, snapshot reader and delivery worker.
  Object.defineProperty(agent, 'rfc64PublicCatalogServiceV1', { value: {
    acceptedPolicySnapshot: () => ({ policyDigest: policy, policy: head.payload }),
    announceCatalogHead,
  } });
  Object.assign(agent, {
    resolveRfc64CatalogServingAuthorityV1: () => ({ track2Enabled: true }),
    rfc64PersistenceV1: {
      inventory: { readAppliedCatalogHeadsSnapshotV1: () => inventory },
      controlObjects: { getVerifiedObjectByDigest: async () => ({ envelope: head }) },
    },
  });
  expect(await share('reports')).toEqual([]);
  const admission = answerRfc64CatalogHeadReplayRequestV1({
    request, remotePeerId: PEER_B, followers: sharedMemoryFollowersOf(agent), acceptedPolicyDigest: policy, log,
    queue: () => agent.tryQueueRfc64CatalogHeadReplayV1(PEER_B, request),
  });
  if (admission.status !== 'admitted') throw new Error('expected replay admission');
  await vi.waitFor(() => expect(announceCatalogHead).toHaveBeenCalledWith(expect.objectContaining({ peers: [PEER_B] })));
  expect(await share('reports')).toEqual([PEER_B]);
  fail(new Error('peer unavailable'));
  await expect(admission.completion).resolves.toEqual({ announced: 0, failed: 1, manifest: [] });
  expect(await share('reports')).toEqual([PEER_B]);
});
