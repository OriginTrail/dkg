// SPDX-License-Identifier: Apache-2.0
import { assertCanonicalDigest, assertContextGraphIdV1 } from '@origintrail-official/dkg-core';
import { multiaddr } from '@multiformats/multiaddr';
import type { Rfc64PublicCatalogServiceV1 } from '../src/rfc64/public-catalog-service-v1.js';
import type { DKGAgent } from '../src/index.js';
import { createRfc64RolloutAgentHarness, RFC64_ROLLOUT_NETWORK_ID as networkId,
  RFC64_ROLLOUT_CONTEXT_GRAPH_ID as contextGraphId, applyOpenReplayGenesis,
  rfc64RolloutActivation } from './_helpers/rfc64-rollout-agent-harness.js';
import { expect, it, vi } from 'vitest';
import { answerRfc64CatalogHeadReplayRequestV1 } from '../src/internal/catalog-head-replay-peers.js';
import {
  RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
  type Rfc64PublicCatalogHeadReplayRequestV1,
} from '../src/rfc64/public-catalog-transport-v1.js';
import { sharedMemoryFollowersOf } from '../src/swm/shared-memory-followers.js';
import { agentWith, shareDriver, GRAPH, PEER_B, SHARE_PROTOCOL, DELIVERED } from './_helpers/swm-share-fanout-agent.js';

const policy = `0x${'ab'.repeat(32)}`;
assertCanonicalDigest(policy);
assertContextGraphIdV1(GRAPH);
const request: Rfc64PublicCatalogHeadReplayRequestV1 = {
  contextGraphId: GRAPH,
  kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
  networkId,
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
  let release!: () => void;
  const stalled = new Promise<void>(resolve => { release = resolve; });
  try {
    const activation = rfc64RolloutActivation('catalog');
    const responder = await startAgent({ name: 'share-responder', activation });
    const requester = await startAgent({ name: 'share-requester', activation });
    for (const agent of [responder, requester]) {
      vi.spyOn(agent, 'prepareRfc64CatalogConnectionReplayV1').mockReturnValue(null);
      vi.spyOn(agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      vi.spyOn(agent.networkAdmissionCoordinator, 'isRejectedPeer').mockReturnValue(false);
    }
    await applyOpenReplayGenesis(responder);
    const address = responder.multiaddrs.find(value => value.includes('/tcp/'));
    if (!address) throw new Error('missing loopback address');
    await requester.node.libp2p.dial(multiaddr(address));
    const service = catalog(responder);
    const accepted = service.acceptedPolicySnapshot(networkId, contextGraphId);
    if (!accepted) throw new Error('missing open policy');
    const announce = vi.spyOn(service, 'announceCatalogHead').mockImplementation(async () => {
      await stalled;
      throw new Error('peer unavailable');
    });
    const queue = vi.spyOn(responder, 'tryQueueRfc64CatalogHeadReplayV1');
    vi.spyOn(responder.gossip, 'getSubscribers').mockReturnValue([]);
    vi.spyOn(responder, 'isPeerDialable').mockResolvedValue(true);
    const sent: string[] = [];
    vi.spyOn(responder.messenger, 'sendReliable').mockImplementation(async (peer, protocol) => {
      if (protocol === SHARE_PROTOCOL) sent.push(peer);
      return DELIVERED;
    });
    const share = shareDriver(responder, contextGraphId, sent);
    expect(await share('reports')).not.toContain(requester.peerId);
    const failedReplay = expect(catalog(requester).requestCatalogHeadReplay({
      remotePeerId: responder.peerId, networkId, contextGraphId,
    })).rejects.toThrow('remote peer could not complete the catalog-head replay request');
    await vi.waitFor(() => expect(announce).toHaveBeenCalledWith(expect.objectContaining({ peers: [requester.peerId] })), { timeout: 4000 });
    expect(queue).toHaveBeenCalledWith(requester.peerId, expect.objectContaining({ policyDigest: accepted.policyDigest }));
    const admission = queue.mock.results.at(-1)?.value;
    if (admission?.status !== 'admitted') throw new Error('expected admitted replay');
    expect(await share('reports')).toContain(requester.peerId);
    release();
    await expect(admission.completion).resolves.toMatchObject({ announced: 0, failed: 1 });
    await failedReplay;
    expect(await share('reports')).toContain(requester.peerId);
  } finally {
    release();
    vi.restoreAllMocks();
    await cleanup();
  }
}, 30_000);
