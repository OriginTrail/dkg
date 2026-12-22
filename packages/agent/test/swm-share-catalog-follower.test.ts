// SPDX-License-Identifier: Apache-2.0
import { assertCanonicalDigest, assertContextGraphIdV1, assertNetworkIdV1, createOperationContext } from '@origintrail-official/dkg-core';
import { multiaddr } from '@multiformats/multiaddr';
import { createResolveCurrentWorkspaceGossipPayload } from '@origintrail-official/dkg-publisher';
import type { Rfc64PublicCatalogServiceV1 } from '../src/rfc64/public-catalog-service-v1.js';
import type { DKGAgent } from '../src/index.js';
import { createRfc64RolloutAgentHarness, RFC64_ROLLOUT_NETWORK_ID as networkId,
  RFC64_ROLLOUT_CONTEXT_GRAPH_ID as contextGraphId, RFC64_ROLLOUT_AUTHOR as authorAddress,
  rfc64RolloutActivation } from './_helpers/rfc64-rollout-agent-harness.js';
import { expect, it, vi } from 'vitest';
import { answerRfc64CatalogHeadReplayRequestV1 } from '../src/internal/catalog-head-replay-peers.js';
import { createAppliedCatalogHeadsSnapshotV1 } from '../src/rfc64/inventory-v1/index.js';
import {
  RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
  type Rfc64PublicCatalogHeadReplayRequestV1,
} from '../src/rfc64/public-catalog-transport-v1.js';
import { sharedMemoryFollowersOf } from '../src/swm/shared-memory-followers.js';
import { NETWORK, readinessApplied, readinessHead } from './_helpers/private-catalog-readiness-fixture.js';
import { agentWith, GRAPH, PEER_B, SHARE_PROTOCOL, DELIVERED } from './_helpers/swm-share-fanout-agent.js';

const policy = `0x${'ab'.repeat(32)}`;
assertCanonicalDigest(policy);
assertContextGraphIdV1(GRAPH);
assertNetworkIdV1(NETWORK);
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

// The rollout harness installs the open owner policy on both ends. The
// request service derives its digest from the requester's accepted policy.
function catalog(agent: DKGAgent) {
  return (agent as unknown as { rfc64PublicCatalogServiceV1: Pick<Rfc64PublicCatalogServiceV1,
    'acceptedPolicySnapshot' | 'announceCatalogHead' | 'requestCatalogHeadReplay'> }).rfc64PublicCatalogServiceV1;
}

it('keeps a requesting peer eligible for subgraph shares while replay stalls and after failure', async () => {
  const { startAgent, cleanup } = createRfc64RolloutAgentHarness();
  let reject!: (error: Error) => void;
  const send = new Promise<never>((_, fail) => { reject = fail; });
  void send.catch(() => {});
  let restore: (() => void) | undefined;
  let replay: Promise<unknown> | undefined;
  try {
    const activation = rfc64RolloutActivation('catalog');
    const responder = await startAgent({ name: 'share-responder', activation });
    const requester = await startAgent({ name: 'share-requester', activation });
    for (const agent of [responder, requester]) {
      vi.spyOn(agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      vi.spyOn(agent.networkAdmissionCoordinator, 'isRejectedPeer').mockReturnValue(false);
    }
    const address = responder.multiaddrs.find(value => value.includes('/tcp/'));
    if (!address) throw new Error('missing loopback address');
    await requester.node.libp2p.dial(multiaddr(address));
    const service = catalog(responder);
    const accepted = service.acceptedPolicySnapshot(networkId, contextGraphId);
    if (!accepted) throw new Error('missing open policy');
    const head = readinessHead({ contextGraphId, networkId, authorAddress, era: accepted.policy.era });
    const snapshot = createAppliedCatalogHeadsSnapshotV1([readinessApplied(head)]);
    const host = responder as unknown as { rfc64PersistenceV1: import('../src/rfc64/persistence-v1.js').Rfc64PersistenceV1 };
    const original = host.rfc64PersistenceV1;
    restore = () => { host.rfc64PersistenceV1 = original; };
    host.rfc64PersistenceV1 = {
      ...original,
      inventory: { ...original.inventory, readAppliedCatalogHeadsSnapshotV1: () => snapshot },
      controlObjects: Object.create(original.controlObjects, {
        getVerifiedObjectByDigest: { value: async () => ({ envelope: head }) },
      }),
    };
    const announce = vi.spyOn(service, 'announceCatalogHead').mockImplementation(() => send);
    const queue = vi.spyOn(responder, 'tryQueueRfc64CatalogHeadReplayV1');
    vi.spyOn(responder.gossip, 'getSubscribers').mockReturnValue([]);
    vi.spyOn(responder, 'isPeerDialable').mockResolvedValue(true);
    const deliveries = vi.spyOn(responder.messenger, 'sendReliable').mockResolvedValue(DELIVERED);
    let sequence = 0;
    const share = async () => {
      deliveries.mockClear();
      const payload = createResolveCurrentWorkspaceGossipPayload(new Uint8Array([1, 2, ++sequence]),
        { kind: 'known', subGraphName: 'reports' });
      await responder.publishWorkspaceGossip(contextGraphId, payload, createOperationContext('share'), null, 'reports-' + sequence);
      await responder.awaitInFlightSubstrateFanOuts();
      return deliveries.mock.calls.filter(([, protocol]) => protocol === SHARE_PROTOCOL).map(([peer]) => peer);
    };
    expect(await share()).not.toContain(requester.peerId);
    replay = catalog(requester).requestCatalogHeadReplay({ remotePeerId: responder.peerId, networkId, contextGraphId });
    void replay.catch(() => {});
    await vi.waitFor(() => expect(announce).toHaveBeenCalledWith(expect.objectContaining({ peers: [requester.peerId] })), { timeout: 4000 });
    expect(queue).toHaveBeenCalledWith(requester.peerId, expect.objectContaining({ policyDigest: accepted.policyDigest }));
    const admission = queue.mock.results.at(-1)?.value;
    if (admission?.status !== 'admitted') throw new Error('expected admitted replay');
    expect(await share()).toContain(requester.peerId);
    reject(new Error('peer unavailable'));
    await expect(admission.completion).resolves.toMatchObject({ announced: 0, failed: 1 });
    await replay.catch(() => {});
    expect(await share()).toContain(requester.peerId);
  } finally {
    reject(new Error('end of test'));
    restore?.();
    vi.restoreAllMocks();
    await cleanup();
  }
}, 30_000);
