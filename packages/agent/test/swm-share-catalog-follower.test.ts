import { expect, it, vi } from 'vitest';
import { answerRfc64CatalogHeadReplayRequestV1 } from '../src/internal/catalog-head-replay-peers.js';
import {
  parseRfc64PublicCatalogHeadReplayRequestV1,
  RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
} from '../src/rfc64/public-catalog-transport-v1.js';
import { sharedMemoryFollowersOf } from '../src/swm/shared-memory-followers.js';
import { agentWith, GRAPH, PEER_B } from './_helpers/swm-share-fanout-agent.js';

const policy = `0x${'ab'.repeat(32)}`;

it.each([
  ['accepted replay', policy, false, [PEER_B]],
  ['policy mismatch', `0x${'cd'.repeat(32)}`, false, []],
  ['missing policy', undefined, false, []],
  // It is the accepted request that establishes interest, even if serving it fails.
  ['accepted replay with a failed send', policy, true, [PEER_B]],
] as const)('delivers a subgraph share after a catalog request alone (%s)', async (
  _, acceptedPolicyDigest, failSend, expected,
) => {
  const { agent, share } = await agentWith({ subscribers: [], followers: [] });
  expect(await share('reports')).toEqual([]);
  const request = parseRfc64PublicCatalogHeadReplayRequestV1(new TextEncoder().encode(JSON.stringify({
    contextGraphId: GRAPH,
    kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
    networkId: 'otp:20430',
    policyDigest: policy,
  })));
  const log = { info: vi.fn(), warn: vi.fn() };
  answerRfc64CatalogHeadReplayRequestV1({
    request, remotePeerId: PEER_B, followers: sharedMemoryFollowersOf(agent), acceptedPolicyDigest, log,
    queue: () => ({
      status: 'admitted',
      newlyQueued: true,
      completion: failSend ? Promise.reject(new Error('send failed')) : Promise.resolve({ announced: 1 }),
    }),
  });
  expect(await share('reports')).toEqual(expected);
  expect(log.warn).toHaveBeenCalledTimes(failSend ? 1 : 0);
});
