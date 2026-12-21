import type { Digest32V1, ContextGraphIdV1 } from '@origintrail-official/dkg-core';
import { expect, it } from 'vitest';
import { answerRfc64CatalogHeadReplayRequestV1 } from '../src/internal/catalog-head-replay-peers.js';
import {
  encodeRfc64PublicCatalogHeadReplayRequestV1,
  parseRfc64PublicCatalogHeadReplayRequestV1,
  RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
} from '../src/rfc64/public-catalog-transport-v1.js';
import { sharedMemoryFollowersOf } from '../src/swm/shared-memory-followers.js';
import { agentWith, GRAPH, PEER_B } from './_helpers/swm-share-fanout-agent.js';

const policy = `0x${'ab'.repeat(32)}` as Digest32V1;
const request = parseRfc64PublicCatalogHeadReplayRequestV1(
  encodeRfc64PublicCatalogHeadReplayRequestV1({
    contextGraphId: GRAPH as ContextGraphIdV1,
    kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
    networkId: 'otp:20430',
    policyDigest: policy,
  }),
);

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
  let fail!: (error: Error) => void;
  const pending = new Promise<never>((_, reject) => { fail = reject; });
  const log = { info: () => {}, warn: () => {} };
  answerRfc64CatalogHeadReplayRequestV1({
    request, remotePeerId: PEER_B, followers: sharedMemoryFollowersOf(agent), acceptedPolicyDigest, log,
    queue: () => ({
      status: 'admitted',
      newlyQueued: true,
      completion: failSend ? pending : Promise.resolve({ announced: 1 }),
    }),
  });
  expect(await share('reports')).toEqual(expected);
  if (failSend) {
    fail(new Error('send failed'));
    await expect(pending).rejects.toThrow('send failed');
    expect(await share('reports')).toEqual([PEER_B]);
  }
});
