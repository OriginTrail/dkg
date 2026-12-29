// SPDX-License-Identifier: Apache-2.0
import { encodeRootlessWorkspaceRequest, rootlessSharedMemoryGraphFromWire } from '../../publisher/test/_helpers/rootless-workspace.js';
import { createResolveCurrentWorkspaceGossipPayload } from '@origintrail-official/dkg-publisher';
import { createOperationContext, contextGraphDataUri, assertCanonicalDigest, assertContextGraphIdV1, assertCanonicalEvmAddress } from '@origintrail-official/dkg-core';
import { liveReplayPair } from './_helpers/rfc64-live-replay-pair.js';
import type { Rfc64PublicCatalogServiceV1 } from '../src/rfc64/public-catalog-service-v1.js';
import type { DKGAgent } from '../src/index.js';
import { RFC64_ROLLOUT_NETWORK_ID as networkId,
  RFC64_ROLLOUT_CONTEXT_GRAPH_ID as contextGraphId, applyOpenReplayGenesis,
  rfc64RolloutActivation, rfc64RolloutPolicyEnvelope } from './_helpers/rfc64-rollout-agent-harness.js';
import { ethers } from 'ethers';
import { expect, it, vi } from 'vitest';
import { localGossipSigner } from '../src/external-author-signing.js';
import { answerRfc64CatalogHeadReplayRequestV1 } from '../src/internal/catalog-head-replay-peers.js';
import {
  RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_PROTOCOL_V1,
  RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
  type Rfc64PublicCatalogHeadReplayRequestV1,
} from '../src/rfc64/public-catalog-transport-v1.js';
import { sharedMemoryFollowersOf } from '../src/swm/shared-memory-followers.js';
import { agentWith, SHARE_PROTOCOL, GRAPH, PEER_B } from './_helpers/swm-share-fanout-agent.js';

const AUTHOR = new ethers.Wallet(`0x${'11'.repeat(32)}`);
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
    'acceptedPolicySnapshot' | 'requestCatalogHeadReplay'> }).rfc64PublicCatalogServiceV1;
}

async function waitForReplaySend(entered: Promise<void>, request: Promise<unknown>, timeoutMs = 5_000) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      entered,
      request.then(() => { throw new Error('replay completed before outbound send'); }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('outbound replay did not start')), timeoutMs);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

it('bounds the wait when neither replay nor send settles', async () => {
  const pending = new Promise<void>(() => {});
  const failure = new Error('early denial');
  await expect(waitForReplaySend(pending, Promise.reject(failure))).rejects.toBe(failure);
  await expect(waitForReplaySend(pending, pending, 10)).rejects.toThrow('outbound replay did not start');
  await expect(waitForReplaySend(pending, Promise.resolve())).rejects.toThrow('completed before outbound send');
});

const otherGraph = `${contextGraphId}-unrequested`;

it('configures the retry clock independently of the accepted policies', () => {
  expect(rfc64RolloutActivation('catalog').bootstrap?.retryIntervalMs).toBe(1_000);
  expect(rfc64RolloutActivation('catalog', false, {
    policies: [rfc64RolloutPolicyEnvelope()],
  }).bootstrap?.retryIntervalMs).toBe(1_000);
  expect(publicGraphs().bootstrap?.retryIntervalMs).toBe(30_000);
});

function publicGraphs() {
  assertContextGraphIdV1(otherGraph);
  return rfc64RolloutActivation('catalog', false, {
    policies: [rfc64RolloutPolicyEnvelope(), rfc64RolloutPolicyEnvelope(undefined, otherGraph)],
    retryIntervalMs: 30_000,
  });
}

async function reportPair(requesterActivation: ReturnType<typeof rfc64RolloutActivation>) {
  const { responder, requester, connect, beforeStop } = await liveReplayPair({ requesterActivation, responderActivation: publicGraphs() });
  for (const agent of [responder, requester]) {
    vi.spyOn(agent, 'prepareRfc64CatalogConnectionReplayV1').mockReturnValue(null);
  }
  await applyOpenReplayGenesis(responder);
  await connect();
  vi.spyOn(responder.gossip, 'getSubscribers').mockReturnValue([]);
  vi.spyOn(responder.gossip, 'publish').mockResolvedValue([]);
  const direct = vi.spyOn(responder.messenger, 'sendReliable');
  await vi.waitFor(async () => {
    expect(await responder.isPeerDialable(requester.peerId)).toBe(true);
  }, { timeout: 4000 });
  async function report(contextGraphId: string, id: number) {
    const subject = `urn:test:catalog-follower:report:${id}`;
    const subGraphName = 'reports';
    const shareOperationId = `report-${id}`;
    const bytes = encodeRootlessWorkspaceRequest({
      contextGraphId, subGraphName, publisherPeerId: responder.peerId,
      agentAddress: AUTHOR.address,
      shareOperationId, timestampMs: Date.now(),
      nquads: new TextEncoder().encode(
        `<${subject}> <http://schema.org/name> "Report ${id}" <${contextGraphDataUri(contextGraphId)}> .`),
    });
    const payload = createResolveCurrentWorkspaceGossipPayload(bytes, { kind: 'known', subGraphName });
    direct.mockClear();
    await responder.publishWorkspaceGossip(contextGraphId, payload, createOperationContext('share'), localGossipSigner(AUTHOR.address, AUTHOR.privateKey), shareOperationId);
    await responder.awaitInFlightSubstrateFanOuts();
    const recipients = direct.mock.calls.filter(([, protocol]) => protocol === SHARE_PROTOCOL).map(([peer]) => peer);
    const graph = rootlessSharedMemoryGraphFromWire(bytes);
    const applied = async () => {
      const result = await requester.store.query(`SELECT ?title WHERE { GRAPH <${graph}> {
        <${subject}> <http://schema.org/name> ?title } }`);
      if (result.type !== 'bindings') throw new Error('expected rows from requester');
      return result.bindings.map(row => row.title);
    };
    return { recipients, applied };
  }
  return { responder, requester, report, beforeStop };
}

it('keeps the requester out of direct reports after a remote policy denial and stops both agents', async () => {
  const owner = '0x0000000000000000000000000000000000000001';
  assertCanonicalEvmAddress(owner);
  const policyEnvelope = rfc64RolloutPolicyEnvelope(owner);
  const { responder, requester, report } = await reportPair(rfc64RolloutActivation('catalog', false, {
    policies: [policyEnvelope], retryIntervalMs: 30_000,
  }));
  const queue = vi.spyOn(responder, 'tryQueueRfc64CatalogHeadReplayV1');
  const digest = (agent: DKGAgent) => catalog(agent).acceptedPolicySnapshot(networkId, contextGraphId)?.policyDigest;
  expect(digest(requester)).toBeDefined();
  expect(digest(responder)).toBeDefined();
  expect(digest(responder)).not.toBe(digest(requester));
  const before = await report(contextGraphId, 1);
  expect(before.recipients).toEqual([]);
  expect(await before.applied()).toEqual([]);
  const replay = catalog(requester).requestCatalogHeadReplay({
    remotePeerId: responder.peerId, networkId, contextGraphId,
  });
  await expect(replay).rejects.toMatchObject({ code: 'catalog-transport-policy-denied' });
  await expect(replay).rejects.toThrow('remote peer denied the catalog-head replay request');
  expect(queue).not.toHaveBeenCalled();
  const denied = await report(contextGraphId, 2);
  expect(denied.recipients).toEqual([]);
  expect(await denied.applied()).toEqual([]);
}, 30_000);

async function stallReplay({ responder, requester, beforeStop }: Awaited<ReturnType<typeof reportPair>>) {
  const service = catalog(responder);
  const accepted = service.acceptedPolicySnapshot(networkId, contextGraphId);
  if (!accepted) throw new Error('missing open policy');
  const entered = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<void>();
  beforeStop(stalled.resolve);
  const send = responder.router.send.bind(responder.router);
  vi.spyOn(responder.router, 'send').mockImplementation(async (...args) => {
    if (args[0] !== requester.peerId || args[1] !== RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_PROTOCOL_V1) {
      return send(...args);
    }
    entered.resolve();
    await stalled.promise;
    throw new Error('peer unavailable');
  });
  const queue = responder.tryQueueRfc64CatalogHeadReplayV1.bind(responder);
  const selected = Promise.withResolvers<ReturnType<typeof queue>>();
  vi.spyOn(responder, 'tryQueueRfc64CatalogHeadReplayV1').mockImplementation((peer, scope) => {
    const result = queue(peer, scope);
    if (peer === requester.peerId && scope.networkId === networkId && scope.contextGraphId === contextGraphId
      && scope.policyDigest === accepted.policyDigest) selected.resolve(result);
    return result;
  });
  const replay = catalog(requester).requestCatalogHeadReplay({
    remotePeerId: responder.peerId, networkId, contextGraphId,
  });
  const requesterSettled = vi.fn();
  void replay.then(requesterSettled, requesterSettled);
  await waitForReplaySend(Promise.all([entered.promise, selected.promise]).then(() => {}), replay);
  const admission = await selected.promise;
  if (admission.status !== 'admitted') throw new Error('expected admitted replay');
  return { replay, requesterSettled, completion: admission.completion, release: stalled.resolve };
}

it('delivers reports while admitted catalog replay stalls and after its send fails', async () => {
  const pair = await reportPair(publicGraphs());
  const { requester, report } = pair;
  const before = await report(contextGraphId, 1);
  expect(before.recipients).toEqual([]);
  expect(await before.applied()).toEqual([]);
  const { replay, requesterSettled, completion, release } = await stallReplay(pair);
  try {
    const completionSettled = vi.fn();
    void completion.then(completionSettled, completionSettled);
    const during = await report(contextGraphId, 2);
    expect(during.recipients).toEqual([requester.peerId]);
    await vi.waitFor(async () => expect(await during.applied()).toEqual(['"Report 2"']), { timeout: 3000 });
    const unrelated = await report(otherGraph, 4);
    expect(unrelated.recipients).toEqual([]);
    expect(await unrelated.applied()).toEqual([]);
    expect(requesterSettled).not.toHaveBeenCalled();
    expect(completionSettled).not.toHaveBeenCalled();
    release();
    await expect(completion).resolves.toMatchObject({ announced: 0, failed: 1 });
    await expect(replay).rejects.toThrow('remote peer could not complete the catalog-head replay request');
    const after = await report(contextGraphId, 3);
    expect(after.recipients).toEqual([requester.peerId]);
    await vi.waitFor(async () => expect(await after.applied()).toEqual(['"Report 3"']), { timeout: 3000 });
  } finally { release(); }
}, 30_000);
