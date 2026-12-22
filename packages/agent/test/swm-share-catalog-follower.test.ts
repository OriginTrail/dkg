// SPDX-License-Identifier: Apache-2.0
import { encodeRootlessWorkspaceRequest, rootlessSharedMemoryGraphFromWire } from '../../publisher/test/_helpers/rootless-workspace.js';
import { createResolveCurrentWorkspaceGossipPayload } from '@origintrail-official/dkg-publisher';
import { createOperationContext, contextGraphDataUri, assertCanonicalDigest, assertContextGraphIdV1, assertCanonicalEvmAddress } from '@origintrail-official/dkg-core';
import { multiaddr } from '@multiformats/multiaddr';
import type { Rfc64PublicCatalogServiceV1 } from '../src/rfc64/public-catalog-service-v1.js';
import type { DKGAgent } from '../src/index.js';
import { createRfc64RolloutAgentHarness, RFC64_ROLLOUT_NETWORK_ID as networkId,
  RFC64_ROLLOUT_CONTEXT_GRAPH_ID as contextGraphId, applyOpenReplayGenesis,
  rfc64RolloutActivation, rfc64RolloutPolicyEnvelope } from './_helpers/rfc64-rollout-agent-harness.js';
import { expect, it, vi } from 'vitest';
import { answerRfc64CatalogHeadReplayRequestV1 } from '../src/internal/catalog-head-replay-peers.js';
import {
  RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_PROTOCOL_V1,
  RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
  type Rfc64PublicCatalogHeadReplayRequestV1,
} from '../src/rfc64/public-catalog-transport-v1.js';
import { sharedMemoryFollowersOf } from '../src/swm/shared-memory-followers.js';
import { agentWith, SHARE_PROTOCOL, GRAPH, PEER_B } from './_helpers/swm-share-fanout-agent.js';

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

type LivePair = {
  responder: DKGAgent;
  requester: DKGAgent;
  report: (id: number, expected: boolean) => Promise<void>;
};

async function withLivePair(requesterActivation: ReturnType<typeof rfc64RolloutActivation>,
  run: (pair: LivePair) => Promise<void>) {
  const { startAgent, cleanup } = createRfc64RolloutAgentHarness();
  const nodes: DKGAgent['node']['libp2p'][] = [];
  try {
    const activation = rfc64RolloutActivation('catalog');
    const responder = await startAgent({ name: 'share-responder', activation });
    const requester = await startAgent({ name: 'share-requester', activation: requesterActivation });
    nodes.push(responder.node.libp2p, requester.node.libp2p);
    for (const agent of [responder, requester]) {
      vi.spyOn(agent, 'prepareRfc64CatalogConnectionReplayV1').mockReturnValue(null);
      vi.spyOn(agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
      vi.spyOn(agent.networkAdmissionCoordinator, 'isRejectedPeer').mockReturnValue(false);
    }
    await applyOpenReplayGenesis(responder);
    const address = responder.multiaddrs.find(value => value.includes('/tcp/'));
    if (!address) throw new Error('missing loopback address');
    await requester.node.libp2p.dial(multiaddr(address));
    vi.spyOn(responder.gossip, 'getSubscribers').mockReturnValue([]);
    vi.spyOn(responder.gossip, 'publish').mockResolvedValue([]);
    const direct = vi.spyOn(responder.messenger, 'sendReliable');
    await vi.waitFor(async () => {
      expect(await responder.isPeerDialable(requester.peerId)).toBe(true);
    }, { timeout: 4000 });
    async function report(id: number, expected: boolean) {
      const subject = `urn:test:catalog-follower:report:${id}`;
      const subGraphName = 'reports';
      const shareOperationId = `report-${id}`;
      const bytes = encodeRootlessWorkspaceRequest({
        contextGraphId, subGraphName, publisherPeerId: responder.peerId,
        shareOperationId, timestampMs: Date.now(),
        nquads: new TextEncoder().encode(
          `<${subject}> <http://schema.org/name> "Report ${id}" <${contextGraphDataUri(contextGraphId)}> .`),
      });
      const payload = createResolveCurrentWorkspaceGossipPayload(bytes, { kind: 'known', subGraphName });
      direct.mockClear();
      await responder.publishWorkspaceGossip(contextGraphId, payload, createOperationContext('share'), null, shareOperationId);
      await responder.awaitInFlightSubstrateFanOuts();
      const recipients = direct.mock.calls.filter(([, protocol]) => protocol === SHARE_PROTOCOL).map(([peer]) => peer);
      expect(recipients).toEqual(expected ? [requester.peerId] : []);
      const graph = rootlessSharedMemoryGraphFromWire(bytes);
      const applied = async () => {
        const result = await requester.store.query(`SELECT ?title WHERE { GRAPH <${graph}> {
          <${subject}> <http://schema.org/name> ?title } }`);
        if (result.type !== 'bindings') throw new Error('expected rows from requester');
        expect(result.bindings.map(row => row.title)).toEqual(expected ? [`"Report ${id}"`] : []);
      };
      if (expected) await vi.waitFor(applied, { timeout: 3000 });
      else await applied();
    }
    await run({ responder, requester, report });
  } finally {
    vi.restoreAllMocks();
    await cleanup();
    for (const node of nodes) expect(node.status).toBe('stopped');
  }
}

it('keeps the requester out of direct reports after a remote policy denial and stops both agents', async () => {
  const owner = '0x0000000000000000000000000000000000000001';
  assertCanonicalEvmAddress(owner);
  const policyEnvelope = rfc64RolloutPolicyEnvelope(owner);
  await withLivePair({
    ...rfc64RolloutActivation('catalog'), bootstrap: { acceptedPublicPolicies: [{ policyEnvelope, targets: [] }] },
  }, async ({ responder, requester, report }) => {
    const queue = vi.spyOn(responder, 'tryQueueRfc64CatalogHeadReplayV1');
    const digest = (agent: DKGAgent) => catalog(agent).acceptedPolicySnapshot(networkId, contextGraphId)?.policyDigest;
    expect(digest(requester)).toBeDefined();
    expect(digest(responder)).toBeDefined();
    expect(digest(responder)).not.toBe(digest(requester));
    await report(1, false);
    const replay = catalog(requester).requestCatalogHeadReplay({
      remotePeerId: responder.peerId, networkId, contextGraphId,
    });
    await expect(replay).rejects.toMatchObject({ code: 'catalog-transport-policy-denied' });
    await expect(replay).rejects.toThrow('remote peer denied the catalog-head replay request');
    expect(queue).not.toHaveBeenCalled();
    await report(2, false);
  });
}, 30_000);

it('delivers reports while admitted catalog replay stalls and after its send fails', async () => {
  await withLivePair(rfc64RolloutActivation('catalog'), async ({ responder, requester, report }) => {
    const service = catalog(responder);
    const accepted = service.acceptedPolicySnapshot(networkId, contextGraphId);
    if (!accepted) throw new Error('missing open policy');
    const entered = Promise.withResolvers<void>();
    let release!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    const announce = vi.spyOn(service, 'announceCatalogHead');
    const send = responder.router.send.bind(responder.router);
    vi.spyOn(responder.router, 'send').mockImplementation(async (...args) => {
      if (args[0] !== requester.peerId || args[1] !== RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_PROTOCOL_V1) {
        return send(...args);
      }
      entered.resolve();
      await stalled;
      throw new Error('peer unavailable');
    });
    const queue = vi.spyOn(responder, 'tryQueueRfc64CatalogHeadReplayV1');
    await report(1, false);
    try {
      const replay = catalog(requester).requestCatalogHeadReplay({
        remotePeerId: responder.peerId, networkId, contextGraphId,
      });
      const requesterSettled = vi.fn();
      void replay.then(requesterSettled, requesterSettled);
      await waitForReplaySend(entered.promise, replay);
      expect(announce).toHaveBeenCalledWith(expect.objectContaining({ peers: [requester.peerId] }));
      expect(queue).toHaveBeenCalledWith(requester.peerId, expect.objectContaining({ policyDigest: accepted.policyDigest }));
      const admission = queue.mock.results.at(-1)?.value;
      if (admission?.status !== 'admitted') throw new Error('expected admitted replay');
      const completionSettled = vi.fn();
      void admission.completion.then(completionSettled, completionSettled);
      await report(2, true);
      expect(requesterSettled).not.toHaveBeenCalled();
      expect(completionSettled).not.toHaveBeenCalled();
      release();
      await expect(admission.completion).resolves.toMatchObject({ announced: 0, failed: 1 });
      await expect(announce.mock.results.at(-1)?.value).resolves.toMatchObject({
        failedPeers: [{ peerId: requester.peerId }],
      });
      await expect(replay).rejects.toThrow('remote peer could not complete the catalog-head replay request');
      await report(3, true);
    } finally { release(); }
  });
}, 30_000);
