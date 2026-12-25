import { buildOpenOwnerContextGraphPolicyV1, unsignedOpenContextGraphPolicyEnvelopeV1 } from '../src/rfc64/open-catalog-policy-v1.js';
// SPDX-License-Identifier: Apache-2.0

import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

import { multiaddr } from '@multiformats/multiaddr';
import {
  assertCanonicalGraphScopedAuthorSealV1,
  buildAssertionSealQuads,
  buildAuthorAttestationTypedData,
  computeAuthorCatalogScopeDigestV1,
  computeSwmAuthorInventoryScopeDigestV1,
  contextGraphAssertionUri,
  contextGraphDataGraphUri,
  contextGraphSharedMemoryMetaUri,
  contextGraphMetaUri,
  createOperationContext,
  DKG_ONTOLOGY,
  deriveCanonicalGraphScopedAuthorSealPlacementV1,
  encodeCanonicalCgSharedPublicRootProjectionV1,
  projectCanonicalGraphScopedAuthorSealRowsV1,
  SYSTEM_CONTEXT_GRAPHS,
  type AssertionSeal,
  type AuthorCatalogScopeV1,
  type CanonicalGraphScopedAuthorSealV1,
  type ContextGraphIdV1,
  type Digest32V1,
  type EvmAddressV1,
  type TimestampMsV1,
} from '@origintrail-official/dkg-core';
import {
  GraphManager,
  OxigraphStore,
  type Quad,
  type TripleStore,
} from '@origintrail-official/dkg-storage';
import {
  isRfc64TransientAuthorityRefreshFailureV1,
  RFC64_AUTHORITY_FACTS_MOVED_RETRY_DELAYS_MS_V1,
} from '../src/dkg-agent-rfc64-catalog.js';
import {
  computeFlatKCRootV10,
  storeKnowledgeAssetOperationPublicQuads,
  storeKnowledgeAssetWorkspaceHead,
} from '@origintrail-official/dkg-publisher';
import {
  NoChainAdapter,
  activeRpcRequestAbortSignal,
  activeRpcRequestContext,
  createRpcRequestProvider,
  RpcRequestGovernor,
  RpcEndpointsExhaustedError,
  withRpcRequestContext,
  type ChainAdapter,
  type ContextGraphAuthorityReadOptions,
  type ContextGraphAuthorityIndexId,
  type ContextGraphAuthoritySnapshot,
} from '@origintrail-official/dkg-chain';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DKGAgent, agentFromPrivateKey } from '../src/index.js';
import { peekFinalizedAuthorityColdResolution } from '../src/finalized-authority-cold-resolution.js';
import {
  createLoopbackJsonRpcTestHarness,
  sendJsonRpcError,
  sendJsonRpcResult,
} from '../../chain/test/loopback-rpc-harness.js';
import { Rfc64PublicCatalogSuccessorProducerV1 } from
  '../src/rfc64/public-catalog-successor-producer-v1.js';
import { Rfc64BackgroundWorkDispatcherV1 } from '../src/rfc64/background-work-dispatcher-v1.js';
import { Rfc64CatalogReplayConnectionRuntimeV1 } from '../src/rfc64/catalog-replay-connection-runtime-v1.js';
import { Rfc64CatalogReplayRecoveryRuntimeV1 } from
  '../src/rfc64/catalog-replay-recovery-runtime-v1.js';
import { RFC64_CATALOG_AUTHORITY_REFRESH_POLICY_V1 } from
  '../src/rfc64/catalog-authority-config-v1.js';
import {
  isRfc64AuthorityRpcCircuitOpenErrorV1,
  Rfc64AuthorityRpcCircuitOpenErrorV1,
} from
  '../src/rfc64/authority-rpc-circuit-breaker-v1.js';
import { VmReconcileQueueClosedError } from '../src/vm-reconcile-service.js';
import type { Rfc64CatalogRuntimeV1 } from '../src/rfc64/catalog-runtime-v1.js';
import { deriveRfc64PublicSwmGraphV1 } from
  '../src/rfc64/catalog-semantic-authority-transition-v1.js';
import { computeRfc64AppliedInventoryDigestV1 } from
  '../src/rfc64/public-catalog-inventory-completeness-v1.js';
import { maintainRfc64SwmAuthorInventoryV1 } from
  '../src/rfc64/swm-author-inventory-producer-v1.js';
import {
  RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_KIND_V1,
  RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_PROTOCOL_V1,
  RFC64_PUBLIC_CATALOG_HEAD_REPLAY_COMPLETION_KIND_V2,
  RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
  Rfc64PublicCatalogTransportErrorV1,
  encodeRfc64PublicCatalogHeadReplayCompletionV2,
  parseRfc64PublicCatalogHeadAnnouncementV1,
  type Rfc64PublicCatalogHeadAnnouncementV1,
  type Rfc64PublicCatalogHeadReplayRequestV1,
} from '../src/rfc64/public-catalog-transport-v1.js';
import {
  composeRfc64FinalizedCatalogAuthorityV1,
  composeRfc64UnregisteredCatalogAuthorityV1,
  parseRfc64AuthoritySnapshotV1,
} from '../src/rfc64/release-native-catalog-authority-v1.js';
import {
  commitPreparedRfc64AppliedCatalogAuthorityDeactivationsV1,
  prepareRfc64AppliedCatalogAuthorityDeactivationV1,
} from '../src/rfc64/applied-catalog-authority-transition-v1.js';
import {
  RFC64_UNREGISTERED_REPLICA_AUTHORITY_PREDICATE_V1,
  mintRfc64UnregisteredReplicaAuthorityEvidenceV1,
} from '../src/rfc64/unregistered-replica-authority-v1.js';
import {
  createRfc64RolloutAgentHarness,
  RFC64_ROLLOUT_AUTHOR as AUTHOR,
  RFC64_ROLLOUT_AUTHOR_WALLET as AUTHOR_WALLET,
  RFC64_ROLLOUT_CONTEXT_GRAPH_ID as CONTEXT_GRAPH_ID,
  RFC64_ROLLOUT_DEPLOYMENT as DEPLOYMENT,
  RFC64_ROLLOUT_KAV10 as KAV10,
  RFC64_ROLLOUT_NETWORK_ID as NETWORK_ID,
  rfc64RolloutActivation as activation,
  rfc64RolloutPolicyEnvelope as policyEnvelope,
} from './_helpers/rfc64-rollout-agent-harness.js';
import { createFinalizedVmLoopbackRpcV1 } from
  './support/rfc64-finalized-vm-loopback-fixture.js';

const MEMBER = '0x2222222222222222222222222222222222222222' as EvmAddressV1;
const NONMEMBER = '0x3333333333333333333333333333333333333333' as EvmAddressV1;
const AUTHOR_CHAIN_CONFIG = Object.freeze({
  rpcUrl: 'http://127.0.0.1:1',
  hubAddress: '0x3333333333333333333333333333333333333333',
  operationalKeys: Object.freeze([AUTHOR_WALLET.privateKey]),
});

function custodialAuthorConfig(chainAdapter: ChainAdapter = new NoChainAdapter()) {
  return { chainAdapter, chainConfig: AUTHOR_CHAIN_CONFIG };
}

const PROJECTION_QUADS: readonly Quad[] = Object.freeze([
  Object.freeze({
    subject: 'https://example.org/alice',
    predicate: 'https://schema.org/age',
    object: '"42"^^<http://www.w3.org/2001/XMLSchema#integer>',
    graph: '',
  }),
  Object.freeze({
    subject: 'https://example.org/alice',
    predicate: 'https://schema.org/name',
    object: '"Alice"',
    graph: '',
  }),
]);
const {
  createDataDir,
  startAgent,
  restartAgent,
  cleanup,
} = createRfc64RolloutAgentHarness();
const finalizedRpcHarness = createLoopbackJsonRpcTestHarness();

function finalizedAuthoritySnapshot(
  contextGraphId: string,
  participantAgents: readonly string[],
  rosterVersion: string,
): ContextGraphAuthoritySnapshot {
  return Object.freeze({
    chainId: '20430',
    governanceContract: '0x3333333333333333333333333333333333333333',
    contextGraphId: '9',
    owner: AUTHOR,
    active: true,
    accessPolicy: 1,
    publishPolicy: 0,
    publishAuthority: AUTHOR,
    publishAuthorityAccountId: '0',
    participantAgents: Object.freeze([...participantAgents]),
    nameHash: ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase(),
    ownershipEra: '0',
    policyVersion: '0',
    rosterVersion,
    sourceBlockNumber: '42',
    sourceBlockHash: `0x${'44'.repeat(32)}`,
  });
}

function chainWithFinalizedAuthority(
  snapshot: ContextGraphAuthoritySnapshot,
): ChainAdapter {
  return Object.assign(new NoChainAdapter(), {
    getContextGraphAuthoritySnapshot: vi.fn(async () => snapshot),
  });
}

function replaySuccess(
  request: Readonly<Rfc64PublicCatalogHeadReplayRequestV1>,
): Readonly<{
  announced: number;
  failed: number;
  manifest: readonly Rfc64PublicCatalogHeadAnnouncementV1[];
}> {
  const head = Object.freeze({
    kind: RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_KIND_V1,
    networkId: request.networkId,
    contextGraphId: request.contextGraphId,
    subGraphName: null,
    authorAddress: AUTHOR,
    catalogEra: '0',
    catalogVersion: '0',
    policyDigest: request.policyDigest,
    catalogHeadObjectDigest: `0x${'a1'.repeat(32)}`,
    signatureVariantDigest: `0x${'a2'.repeat(32)}`,
  }) as Rfc64PublicCatalogHeadAnnouncementV1;
  return Object.freeze({
    announced: 1,
    failed: 0,
    manifest: Object.freeze([head]),
  });
}

async function startAppliedOpenReplayProvider(name: string, activationInput?: ReturnType<typeof activation>) {
  const provider = await startAgent({
    name, activation: activationInput,
    config: activationInput ? {} : { rfc64CatalogDeploymentProfile: DEPLOYMENT },
  });
  const signer = Object.freeze({
    address: AUTHOR,
    signMessage: (digest: Uint8Array) => AUTHOR_WALLET.signMessage(digest),
  });
  const publication = await provider.publishOpenAuthorCatalogGenesisV1({
    networkId: NETWORK_ID,
    contextGraphId: CONTEXT_GRAPH_ID,
    author: signer,
    peers: [],
    issuedAt: '1773900000000' as TimestampMsV1,
    catalogIssuerDelegationEffectiveAt: '1773899999000' as TimestampMsV1,
    catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
  });
  const scope = Object.freeze({
    networkId: NETWORK_ID,
    contextGraphId: CONTEXT_GRAPH_ID,
    governanceChainId: null,
    governanceContractAddress: null,
    ownershipTransitionDigest: null,
    subGraphName: null,
    authorAddress: AUTHOR,
    era: '0',
    bucketCount: '1',
  }) as AuthorCatalogScopeV1;
  const catalogScopeDigest = computeAuthorCatalogScopeDigestV1(scope);
  const persistence = (provider as any).rfc64PersistenceV1;
  if (persistence === undefined) throw new Error('test provider has no RFC-64 persistence');
  const applied = persistence.inventory.compareAndSwapAppliedCatalogHeadV1({
    catalogScopeDigest,
    authorAddress: AUTHOR,
    expectedCurrentCatalogHeadDigest: null,
    currentCatalogHeadDigest: publication.headObjectDigest,
    appliedInventoryDigest: computeRfc64AppliedInventoryDigestV1({
      catalogScopeDigest,
      rows: [],
    }),
    catalogVersion: publication.announcement.catalogVersion,
    inventoryRowCount: '0',
  }).snapshot;
  return Object.freeze({ provider, persistence, publication, scope, applied });
}

afterEach(async () => {
  await cleanup();
  await finalizedRpcHarness.stopAll();
  vi.restoreAllMocks();
});

describe('RFC-64 rollout authority integration', () => {
  it('preserves the caller lane for authority reads and lets foreground bypass cold-start jitter', async () => {
    let hits = 0;
    const rpc = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        hits += 1;
        if (hits === 1) {
          res.writeHead(429, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            error: { code: -32005, message: 'rate limited' },
          }));
          return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x10' }));
      });
    });
    await new Promise<void>((resolve) => rpc.listen(0, '127.0.0.1', resolve));
    const address = rpc.address() as AddressInfo;
    const governor = new RpcRequestGovernor({
      maxRequestsPerSecond: 100,
      foregroundReservePercent: 50,
      burstRequests: 100,
      maxQueueSize: 8,
      startupJitterMs: 60_000,
    }, {
      clock: {
        now: () => Date.now(),
        random: () => 1,
        setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
        clearTimeout: (timer) => clearTimeout(timer),
      },
    });
    const provider = createRpcRequestProvider(
      `http://127.0.0.1:${address.port}`,
      {
        maxRetries: 1,
        providerOptions: { batchMaxCount: 1 },
        admission: governor,
      },
    );
    const edge = await startAgent({ name: 'authority-transport-background-lane' });
    vi.spyOn(edge, 'getContextGraphOnChainId').mockImplementation(async () => {
      await provider._send({
        id: 1,
        jsonrpc: '2.0',
        method: 'eth_blockNumber',
        params: [],
      });
      return null;
    });
    vi.spyOn(edge, 'getContextGraphOwner').mockResolvedValue(`did:dkg:agent:${AUTHOR}`);
    try {
      await expect(edge.readRfc64CurrentCuratorAuthorityBindingV1(CONTEXT_GRAPH_ID))
        .resolves.toMatchObject({ agentAddress: AUTHOR });
      expect(hits).toBe(2);
      expect(governor.snapshot()).toMatchObject({
        backgroundAdmitted: 0,
        foregroundAdmitted: 2,
        backgroundQueued: 0,
      });
    } finally {
      provider.destroy();
      await new Promise<void>((resolve, reject) => {
        rpc.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it('runs the production scheduled authority revision read in the background lane with its owner signal', async () => {
    const governor = new RpcRequestGovernor({
      maxRequestsPerSecond: 100,
      foregroundReservePercent: 50,
      burstRequests: 100,
      maxQueueSize: 8,
      startupJitterMs: 0,
    });
    let observedSignal: AbortSignal | undefined;
    let observedProjectionEvidence = false;
    const readRevisions = vi.fn(async (
      _contextGraphIds: readonly string[],
      options: ContextGraphAuthorityReadOptions = {},
    ) => {
      observedSignal = options.signal;
      await governor.acquireActiveRequest();
      options.onContextGraphAuthorityProjectionServed?.({
        source: 'scan',
        ageMs: 0,
      });
      observedProjectionEvidence = true;
      return new Map([['9', `0x${'ab'.repeat(32)}`]]);
    });
    const { edge, runtime } = await prepareAuthorityRefreshLifecycle(readRevisions);
    const subscription = edge.getSubscribedContextGraphs().get(CONTEXT_GRAPH_ID);
    expect(subscription).toBeDefined();
    (edge as any).bindSubscriptionOnChainId(CONTEXT_GRAPH_ID, subscription, '9');
    try {
      runtime.start(createOperationContext('system'));
      await runtime.whenIdle();
      // Scheduled responsibility batching settles before the refresh owner starts,
      // so startup needs only the owner's initial revision read.
      expect(readRevisions).toHaveBeenCalledOnce();
      expect(readRevisions).toHaveBeenCalledWith(['9'], {
        onContextGraphAuthorityProjectionServed: expect.any(Function),
        signal: expect.any(AbortSignal),
      });
      expect(observedSignal?.aborted).toBe(false);
      expect(observedProjectionEvidence).toBe(true);
      expect(governor.snapshot()).toMatchObject({
        backgroundAdmitted: 1,
        foregroundAdmitted: 0,
      });
    } finally {
      await runtime.close();
    }
  });

  it('keeps the shared circuit half-open when the scheduled revision read uses stale cache', async () => {
    const realNow = Date.now.bind(Date);
    let clockOffsetMs = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs);
    const readRevisions = vi.fn(async (
      _contextGraphIds: readonly string[],
      options: ContextGraphAuthorityReadOptions = {},
    ) => {
      options.onContextGraphAuthorityProjectionServed?.({
        source: 'stale-cache',
        ageMs: 18_000,
      });
      return new Map([['9', `0x${'ab'.repeat(32)}`]]);
    });
    const { edge, runtime } = await prepareAuthorityRefreshLifecycle(readRevisions);
    const subscription = edge.getSubscribedContextGraphs().get(CONTEXT_GRAPH_ID);
    expect(subscription).toBeDefined();

    try {
      runtime.start(createOperationContext('system'));
      await runtime.whenIdle();
      expect(readRevisions).not.toHaveBeenCalled();
      // Isolate the scheduled revision probe: a subsequent point-authority
      // refresh has its own production evidence-path coverage below and may
      // legitimately prove pool recovery after this stale projection.
      vi.spyOn(edge, 'reconcileRfc64CatalogAccessAuthorityV1')
        .mockResolvedValue(finalizedAuthoritySnapshot(CONTEXT_GRAPH_ID, [AUTHOR], '0'));
      await openSharedAuthorityCircuit(edge);
      clockOffsetMs = RFC64_CATALOG_AUTHORITY_REFRESH_POLICY_V1.rpcCircuitMaxBackoffMs
        + 60_000;
      // The responsibility owner used during construction is intentionally
      // closed by the lifecycle helper. Seed the same durable binding and
      // explicitly nudge the production refresh owner for this second pass.
      (edge as any).contextGraphBindingState.bindAuthoritative(
        CONTEXT_GRAPH_ID,
        subscription,
        '9',
      );
      (edge as any).rfc64PublicCatalogOwnerV1.requestAuthorityRefresh();
      await runtime.whenIdle();
      expect(readRevisions).toHaveBeenCalledOnce();
      expect(edge.readRfc64AuthorityRpcCircuitSnapshotV1()).toMatchObject({
        state: 'half-open',
        consecutiveExhaustions: 1,
      });
    } finally {
      await runtime.close();
    }
  });

  it('cancels a queued auto-publish authority read at the observer boundary without HTTP or warnings', async () => {
    let hits = 0;
    const rpc = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        hits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x10' }));
      });
    });
    await new Promise<void>((resolve) => rpc.listen(0, '127.0.0.1', resolve));
    const address = rpc.address() as AddressInfo;
    const governor = new RpcRequestGovernor({
      maxRequestsPerSecond: 1,
      foregroundReservePercent: 50,
      burstRequests: 1,
      maxQueueSize: 8,
      startupJitterMs: 60_000,
    }, {
      clock: {
        now: () => Date.now(),
        random: () => 1,
        setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
        clearTimeout: (timer) => clearTimeout(timer),
      },
    });
    const provider = createRpcRequestProvider(
      `http://127.0.0.1:${address.port}`,
      {
        maxRetries: 0,
        providerOptions: { batchMaxCount: 1 },
        admission: governor,
      },
    );
    const edge = await startAgent({
      name: 'auto-publish-observer-local-cancellation',
    });
    await edge.createContextGraph({
      id: CONTEXT_GRAPH_ID,
      name: 'Auto-publish observer local cancellation',
      callerAgentAddress: AUTHOR,
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    const warn = vi.spyOn((edge as any).log, 'warn');
    vi.spyOn(edge, 'recordRfc64SwmAuthorInventoryShadowV1').mockResolvedValue({
      status: 'dormant',
      action: 'upsert',
      attempts: 0,
      headObjectDigest: null,
      error: null,
      dormantReason: 'inactive-lane',
    });
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue('public');
    vi.spyOn(edge, 'resolveRfc64AcceptedCompatibilityAuthorityV1').mockReturnValue(null);
    let observedSignal: AbortSignal | undefined;
    vi.spyOn(edge, 'reconcileRfc64CatalogAccessAuthorityV1')
      .mockImplementation(async (_contextGraphId, signal) => {
        observedSignal = signal;
        await provider._send({
          id: 1,
          jsonrpc: '2.0',
          method: 'eth_blockNumber',
          params: [],
        });
        return null;
      });

    try {
      const observer = edge.observeRfc64DurableSwmPromotionV1({
        contextGraphId: CONTEXT_GRAPH_ID,
        assertionCoordinate: 'observer-local-cancellation',
        lifecycleAgentAddress: AUTHOR,
        shareOperationId: 'observer-local-cancellation-operation',
        ctx: createOperationContext('share'),
      });
      await vi.waitFor(() => {
        expect(governor.snapshot()).toMatchObject({
          backgroundQueued: 1,
          foregroundQueued: 0,
          foregroundAdmitted: 0,
          backgroundAdmitted: 0,
        });
      });
      expect(observedSignal?.aborted).toBe(false);

      await edge.closeRfc64SwmInventoryObserversV1();
      await expect(observer).resolves.toBeUndefined();

      expect(observedSignal?.aborted).toBe(true);
      expect(governor.snapshot()).toMatchObject({
        backgroundQueued: 0,
        cancelled: 1,
        foregroundAdmitted: 0,
        backgroundAdmitted: 0,
      });
      expect(hits).toBe(0);
      expect(warn).not.toHaveBeenCalled();
      expect((edge as any).rfc64BackgroundWorkDispatcherV1.shutdownSignal.aborted)
        .toBe(false);
      await expect((edge as any).rfc64BackgroundWorkDispatcherV1.runAwaited(
        async () => 'still-open',
      )).resolves.toBe('still-open');
    } finally {
      provider.destroy();
      await edge.stop();
      await new Promise<void>((resolve, reject) => {
        rpc.close((error) => error ? reject(error) : resolve());
      });
    }
  });

  it('cancels and drains queued scheduled responsibility RPC admission on agent shutdown', async () => {
    const governor = new RpcRequestGovernor({
      maxRequestsPerSecond: 1,
      foregroundReservePercent: 50,
      burstRequests: 1,
      maxQueueSize: 8,
      startupJitterMs: 60_000,
    }, {
      clock: {
        now: () => Date.now(),
        random: () => 1,
        setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
        clearTimeout: (timer) => clearTimeout(timer),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-responsibility-shutdown-drain',
      activation: activation('catalog'),
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockImplementation(async () => {
      await governor.acquireActiveRequest();
      return 'public';
    });

    // Keep a real active subscription in the batch. A missing subscription is
    // terminal local state and is intentionally removed synchronously before
    // any RPC admission, which would make this shutdown test a false pass.
    edge.subscribeToContextGraph(CONTEXT_GRAPH_ID);
    await vi.waitFor(() => {
      expect(governor.snapshot().backgroundQueued).toBe(1);
    });
    await expect(edge.stop()).resolves.toBeUndefined();
    expect(governor.snapshot()).toMatchObject({
      backgroundQueued: 0,
      cancelled: 1,
      backgroundAdmitted: 0,
    });
  });

  it('keeps awaited responsibility reconciliation in the foreground lane at cold start', async () => {
    const governor = new RpcRequestGovernor({
      maxRequestsPerSecond: 100,
      foregroundReservePercent: 50,
      burstRequests: 100,
      maxQueueSize: 8,
      startupJitterMs: 60_000,
    }, {
      clock: {
        now: () => Date.now(),
        random: () => 1,
        setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
        clearTimeout: (timer) => clearTimeout(timer),
      },
    });
    const edge = await startAgent({
      name: 'foreground-responsibility-reconcile',
      activation: activation('catalog'),
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockImplementation(async () => {
      await governor.acquireActiveRequest();
      return 'public';
    });

    await expect(edge.reconcileRfc64CatalogResponsibilityV1(CONTEXT_GRAPH_ID))
      .resolves.toMatchObject({ contextGraphId: CONTEXT_GRAPH_ID });
    expect(governor.snapshot()).toMatchObject({
      foregroundAdmitted: 1,
      backgroundAdmitted: 0,
      backgroundQueued: 0,
    });
  });

  it('coalesces duplicate inbound catalog replay requests behind a bounded queue', async () => {
    const edge = await startAgent({ name: 'bounded-replay-queue' });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const replay = vi.spyOn(edge, 'reannounceRfc64CatalogHeadsToPeerV1')
      .mockImplementation(async (_peerId, requestedScope) => {
        entered();
        await gate;
        if (requestedScope === undefined) throw new Error('missing replay scope');
        return replaySuccess(requestedScope);
      });
    const request = Object.freeze({
      kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
      networkId: NETWORK_ID,
      contextGraphId: CONTEXT_GRAPH_ID,
      policyDigest: `0x${'11'.repeat(32)}` as Digest32V1,
    });

    const admissions = Array.from({ length: 32 }, () => (
      edge.tryQueueRfc64CatalogHeadReplayV1('12D3KooWReplayFloodPeer', request)
    ));
    expect(admissions.map((admission) => (
      admission.status === 'admitted' && admission.newlyQueued
    ))).toEqual([true, ...Array.from({ length: 31 }, () => false)]);
    const attempts = admissions.map((admission) => {
      if (admission.status === 'busy') throw new Error('duplicate replay was not coalesced');
      return admission.completion;
    });
    await started;
    expect(replay).toHaveBeenCalledOnce();
    release();
    await expect(Promise.all(attempts)).resolves.toEqual(
      Array.from({ length: 32 }, () => replaySuccess(request)),
    );
  });

  it('bounds replay work per peer and restores full capacity after success and failure', async () => {
    const edge = await startAgent({ name: 'bounded-replay-per-peer' });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let calls = 0;
    const replay = vi.spyOn(edge, 'reannounceRfc64CatalogHeadsToPeerV1')
      .mockImplementation(async (_peerId, requestedScope) => {
        calls += 1;
        if (calls === 1) {
          entered();
          await gate;
        }
        if (requestedScope === undefined) throw new Error('missing replay scope');
        return replaySuccess(requestedScope);
      });
    const peerId = '12D3KooWReplayPerPeerLimit';
    const request = (ordinal: number) => Object.freeze({
      kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
      networkId: NETWORK_ID,
      contextGraphId: CONTEXT_GRAPH_ID,
      policyDigest: `0x${ordinal.toString(16).padStart(64, '0')}` as Digest32V1,
    });

    const admitted = Array.from({ length: 4 }, (_, index) => (
      edge.queueRfc64CatalogHeadReplayV1(peerId, request(index + 1))
    ));
    await started;
    const overflow = edge.queueRfc64CatalogHeadReplayV1(peerId, request(5));
    release();
    await expect(overflow).rejects.toThrow(/replay queue is full/u);
    await expect(Promise.all(admitted)).resolves.toHaveLength(4);

    replay.mockRejectedValueOnce(new Error('injected replay failure'));
    await expect(edge.queueRfc64CatalogHeadReplayV1(peerId, request(6)))
      .rejects.toThrow(/injected replay failure/u);
    let releaseAfterFailure!: () => void;
    let enteredAfterFailure!: () => void;
    const gateAfterFailure = new Promise<void>((resolve) => { releaseAfterFailure = resolve; });
    const startedAfterFailure = new Promise<void>((resolve) => { enteredAfterFailure = resolve; });
    let postFailureCalls = 0;
    replay.mockImplementation(async (_peerId, requestedScope) => {
      postFailureCalls += 1;
      if (postFailureCalls === 1) {
        enteredAfterFailure();
        await gateAfterFailure;
      }
      if (requestedScope === undefined) throw new Error('missing replay scope');
      return replaySuccess(requestedScope);
    });
    const readmitted = Array.from({ length: 4 }, (_, index) => (
      edge.queueRfc64CatalogHeadReplayV1(peerId, request(index + 7))
    ));
    await startedAfterFailure;
    const overflowAfterFailure = edge.queueRfc64CatalogHeadReplayV1(peerId, request(11));
    releaseAfterFailure();
    await expect(overflowAfterFailure).rejects.toThrow(/replay queue is full/u);
    await expect(Promise.all(readmitted)).resolves.toHaveLength(4);
  });

  it('bounds replay work globally and restores full capacity after success and failure', async () => {
    const edge = await startAgent({ name: 'bounded-replay-global' });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let calls = 0;
    const replay = vi.spyOn(edge, 'reannounceRfc64CatalogHeadsToPeerV1')
      .mockImplementation(async (_peerId, requestedScope) => {
        calls += 1;
        if (calls === 1) {
          entered();
          await gate;
        }
        if (requestedScope === undefined) throw new Error('missing replay scope');
        return replaySuccess(requestedScope);
      });
    const request = Object.freeze({
      kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
      networkId: NETWORK_ID,
      contextGraphId: CONTEXT_GRAPH_ID,
      policyDigest: `0x${'22'.repeat(32)}` as Digest32V1,
    });

    const admitted = Array.from({ length: 64 }, (_, index) => (
      edge.queueRfc64CatalogHeadReplayV1(`12D3KooWReplayGlobal${index}`, request)
    ));
    await started;
    const overflow = edge.queueRfc64CatalogHeadReplayV1(
      '12D3KooWReplayGlobalOverflow',
      request,
    );
    release();
    await expect(overflow).rejects.toThrow(/replay queue is full/u);
    await expect(Promise.all(admitted)).resolves.toHaveLength(64);
    replay.mockRejectedValueOnce(new Error('injected global replay failure'));
    await expect(edge.queueRfc64CatalogHeadReplayV1(
      '12D3KooWReplayGlobalFailure',
      request,
    )).rejects.toThrow(/injected global replay failure/u);

    let releaseAfterFailure!: () => void;
    let enteredAfterFailure!: () => void;
    const gateAfterFailure = new Promise<void>((resolve) => { releaseAfterFailure = resolve; });
    const startedAfterFailure = new Promise<void>((resolve) => { enteredAfterFailure = resolve; });
    let postFailureCalls = 0;
    replay.mockImplementation(async (_peerId, requestedScope) => {
      postFailureCalls += 1;
      if (postFailureCalls === 1) {
        enteredAfterFailure();
        await gateAfterFailure;
      }
      if (requestedScope === undefined) throw new Error('missing replay scope');
      return replaySuccess(requestedScope);
    });
    const readmitted = Array.from({ length: 64 }, (_, index) => (
      edge.queueRfc64CatalogHeadReplayV1(
        `12D3KooWReplayGlobalAfterFailure${index}`,
        request,
      )
    ));
    await startedAfterFailure;
    const overflowAfterFailure = edge.queueRfc64CatalogHeadReplayV1(
      '12D3KooWReplayGlobalOverflowAfterFailure',
      request,
    );
    releaseAfterFailure();
    await expect(overflowAfterFailure).rejects.toThrow(/replay queue is full/u);
    await expect(Promise.all(readmitted)).resolves.toHaveLength(64);
  });

  it('returns replay busy across the production transport until real queue capacity recovers', async () => {
    const provider = await startAgent({
      name: 'replay-wire-capacity-provider',
      activation: activation('catalog'),
    });
    const requester = await startAgent({
      name: 'replay-wire-capacity-requester',
      activation: activation('catalog'),
    });
    await connectBothWays(provider, requester);
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let calls = 0;
    vi.spyOn(provider, 'reannounceRfc64CatalogHeadsToPeerV1')
      .mockImplementation(async () => {
        calls += 1;
        if (calls === 1) {
          entered();
          await gate;
        }
        return Object.freeze({
          announced: 0,
          failed: 0,
          manifest: Object.freeze([]),
        });
      });
    const queued = Array.from({ length: 4 }, (_, index) => (
      provider.queueRfc64CatalogHeadReplayV1(requester.peerId, Object.freeze({
        kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
        networkId: NETWORK_ID,
        contextGraphId: CONTEXT_GRAPH_ID,
        policyDigest: `0x${(index + 1).toString(16).padStart(64, '0')}` as Digest32V1,
      }))
    ));
    await started;
    const tryQueue = vi.spyOn(provider, 'tryQueueRfc64CatalogHeadReplayV1');
    const replayRequest = (requester as any).rfc64PublicCatalogServiceV1
      .requestCatalogHeadReplay({
        remotePeerId: provider.peerId,
        networkId: NETWORK_ID,
        contextGraphId: CONTEXT_GRAPH_ID,
      });
    await vi.waitFor(() => {
      expect(tryQueue.mock.results.some(
        ({ value }) => value?.status === 'busy',
      )).toBe(true);
    });
    release();

    await expect(replayRequest).resolves.toEqual({
      kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_COMPLETION_KIND_V2,
      heads: [],
    });
    await expect(Promise.all(queued)).resolves.toHaveLength(4);
    expect(tryQueue.mock.results.some(
      ({ value }) => value?.status === 'admitted',
    )).toBe(true);
  }, 30_000);

  it('observes one completion for concurrently admitted production replay requests', async () => {
    const provider = await startAgent({
      name: 'replay-wire-coalesced-provider',
      activation: activation('catalog'),
    });
    const requester = await startAgent({
      name: 'replay-wire-coalesced-requester',
      activation: activation('catalog'),
    });
    await connectBothWays(provider, requester);
    // Drain the connection-triggered replays before observing the explicit
    // production-wire batch below. Otherwise scheduler speed can make that
    // unrelated lifecycle request appear in this test's admission count.
    await Promise.all([
      provider.requestRfc64CatalogHeadReplaysFromConnectedPeersV1(CONTEXT_GRAPH_ID),
      requester.requestRfc64CatalogHeadReplaysFromConnectedPeersV1(CONTEXT_GRAPH_ID),
    ]);
    await vi.waitFor(() => {
      for (const agent of [provider, requester]) {
        expect(agent.readRfc64CatalogRuntimeSelectionV1().connectionReplay?.pendingScopes).toBe(0);
        expect(agent.readRfc64CatalogRuntimeSelectionV1().connectionReplay?.activePeers).toBe(0);
      }
    });
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const replay = vi.spyOn(provider, 'reannounceRfc64CatalogHeadsToPeerV1')
      .mockImplementation(async (_peerId, requestedScope) => {
        entered();
        await gate;
        if (requestedScope === undefined) throw new Error('missing replay scope');
        return replaySuccess(requestedScope);
      });
    const tryQueue = vi.spyOn(provider, 'tryQueueRfc64CatalogHeadReplayV1');
    const info = vi.spyOn((provider as any).log, 'info');
    const service = (requester as any).rfc64PublicCatalogServiceV1;
    const requests = Array.from({ length: 4 }, () => service.requestCatalogHeadReplay({
      remotePeerId: provider.peerId,
      networkId: NETWORK_ID,
      contextGraphId: CONTEXT_GRAPH_ID,
    }));

    try {
      await started;
      let completed = false;
      const completion = Promise.all(requests).then((values) => { completed = true; return values; });
      void completion.catch(() => undefined);
      await vi.waitFor(() => {
        expect(tryQueue).toHaveBeenCalledTimes(requests.length);
      });
      expect(tryQueue.mock.results.filter(
        ({ value }) => value?.status === 'admitted' && value.newlyQueued,
      )).toHaveLength(1);
      expect(tryQueue.mock.results.filter(
        ({ value }) => value?.status === 'admitted' && !value.newlyQueued,
      )).toHaveLength(requests.length - 1);
      expect(completed).toBe(false);
      release();
      await expect(completion).resolves.toHaveLength(requests.length);
      expect(replay).toHaveBeenCalled();
      await vi.waitFor(() => {
        expect(info.mock.calls.filter(([, message]: unknown[]) => (
          typeof message === 'string'
          && message.includes('Replayed 1 RFC-64 catalog head(s)')
        ))).toHaveLength(1);
      });
    } finally {
      release();
      await Promise.allSettled(requests);
    }
  }, 30_000);

  it('reruns a coalesced receiver replay for demand added while an earlier peer is in flight', async () => {
    const edge = await startAgent({
      name: 'replay-dirty-peer-fence',
      activation: activation('catalog'),
    });
    const peerA = '12D3KooWReplayDirtyPeerA';
    const peerB = '12D3KooWReplayDirtyPeerB';
    let connectedPeers = [peerA];
    vi.spyOn(edge.node.libp2p, 'getPeers').mockImplementation(() => (
      connectedPeers.map((peerId) => ({ toString: () => peerId })) as never
    ));
    let releaseA!: () => void;
    let releaseB!: () => void;
    let enteredA!: () => void;
    let enteredB!: () => void;
    const gateA = new Promise<void>((resolve) => { releaseA = resolve; });
    const gateB = new Promise<void>((resolve) => { releaseB = resolve; });
    const startedA = new Promise<void>((resolve) => { enteredA = resolve; });
    const startedB = new Promise<void>((resolve) => { enteredB = resolve; });
    const service = (edge as any).rfc64PublicCatalogServiceV1;
    const requestReplay = vi.spyOn(service, 'requestCatalogHeadReplay')
      .mockImplementation(async ({ remotePeerId }: { remotePeerId: string }) => {
        if (remotePeerId === peerA) {
          enteredA();
          await gateA;
        } else if (remotePeerId === peerB) {
          enteredB();
          await gateB;
        }
        return Object.freeze({
          kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_COMPLETION_KIND_V2,
          heads: Object.freeze([]),
        });
      });

    const replay = edge.requestRfc64CatalogHeadReplaysFromConnectedPeersV1(
      CONTEXT_GRAPH_ID,
    );
    let settled = false;
    void replay.then(() => { settled = true; });
    await startedA;
    await expect(edge.readRfc64CatalogOperationalStatusV1()).resolves.toContainEqual(
      expect.objectContaining({ contextGraphId: CONTEXT_GRAPH_ID, phase: 'applying' }),
    );

    connectedPeers = [peerA, peerB];
    edge.markRfc64CatalogReplayPeerPendingV1(CONTEXT_GRAPH_ID, peerB);
    releaseA();
    await startedB;
    expect(settled).toBe(false);
    await expect(edge.readRfc64CatalogOperationalStatusV1()).resolves.toContainEqual(
      expect.objectContaining({ contextGraphId: CONTEXT_GRAPH_ID, phase: 'applying' }),
    );

    releaseB();
    await expect(replay).resolves.toEqual({ requested: 2, failed: 0 });
    expect(requestReplay.mock.calls.map(([{ remotePeerId }]: [{ remotePeerId: string }]) => (
      remotePeerId
    ))).toEqual([peerA, peerB]);
  });


  it('treats replay policy denial as negative provider discovery without hiding wire failure', async () => {
    const edge = await startAgent({
      name: 'replay-provider-discovery-boundary',
      activation: activation('catalog'),
    });
    const deniedPeer = '12D3KooWReplayDeniedNonProvider';
    const providerPeer = '12D3KooWReplayCompletionProvider';
    vi.spyOn(edge.node.libp2p, 'getPeers').mockReturnValue([
      { toString: () => deniedPeer },
      { toString: () => providerPeer },
    ] as never);
    const service = (edge as any).rfc64PublicCatalogServiceV1;
    const requestReplay = vi.spyOn(service, 'requestCatalogHeadReplay')
      .mockImplementation(async ({ remotePeerId }: { remotePeerId: string }) => {
        if (remotePeerId === deniedPeer) {
          throw new Rfc64PublicCatalogTransportErrorV1(
            'catalog-transport-policy-denied',
            'peer does not hold this Context Graph',
          );
        }
        return Object.freeze({
          kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_COMPLETION_KIND_V2,
          heads: Object.freeze([]),
        });
      });

    await expect(edge.requestRfc64CatalogHeadReplaysFromConnectedPeersV1(
      CONTEXT_GRAPH_ID,
    )).resolves.toEqual({ requested: 1, failed: 0 });
    expect(requestReplay.mock.calls.filter(
      ([{ remotePeerId }]: [{ remotePeerId: string }]) => remotePeerId === deniedPeer,
    )).toHaveLength(1);
    const [discoveryStatus] = await edge.readRfc64CatalogOperationalStatusV1();
    expect(discoveryStatus).toMatchObject({
      contextGraphId: CONTEXT_GRAPH_ID,
      phase: 'bootstrapping',
    });
    expect(discoveryStatus?.stableReason).not.toBe('catalog-replay-incomplete');

    requestReplay.mockImplementation(async () => {
      throw new Rfc64PublicCatalogTransportErrorV1(
        'catalog-transport-wire',
        'legacy admission-only acknowledgement',
      );
    });
    await expect(edge.requestRfc64CatalogHeadReplaysFromConnectedPeersV1(
      CONTEXT_GRAPH_ID,
    )).resolves.toEqual({ requested: 0, failed: 2 });
    // Unreachable providers say nothing about this node's applied rows: they
    // stay visible as retried provider failures, never as CG incompleteness.
    await expect(edge.readRfc64CatalogOperationalStatusV1()).resolves.toContainEqual(
      expect.objectContaining({
        contextGraphId: CONTEXT_GRAPH_ID,
        phase: 'bootstrapping',
        stableReason: null,
        providerHealth: expect.objectContaining({ unresolvedReplayPeers: 2 }),
      }),
    );
  });

  it('retries an unresolved provider during a later scoped peer replay', async () => {
    const edge = await startAgent({
      name: 'replay-preserves-unresolved-provider',
      activation: activation('catalog'),
    });
    const failedPeer = '12D3KooWReplayPreviouslyFailedProvider';
    const newPeer = '12D3KooWReplayLaterConnectedProvider';
    vi.spyOn(edge.node.libp2p, 'getPeers').mockReturnValue([
      { toString: () => failedPeer },
    ] as never);
    const service = (edge as any).rfc64PublicCatalogServiceV1;
    const requestReplay = vi.spyOn(service, 'requestCatalogHeadReplay')
      .mockRejectedValue(new Rfc64PublicCatalogTransportErrorV1(
        'catalog-transport-wire',
        'provider temporarily unreachable',
      ));

    await expect(edge.requestRfc64CatalogHeadReplaysFromConnectedPeersV1(
      CONTEXT_GRAPH_ID,
    )).resolves.toEqual({ requested: 0, failed: 1 });
    await expect(edge.readRfc64CatalogOperationalStatusV1()).resolves.toContainEqual(
      expect.objectContaining({
        contextGraphId: CONTEXT_GRAPH_ID,
        phase: 'bootstrapping',
        stableReason: null,
        providerHealth: expect.objectContaining({ unresolvedReplayPeers: 1 }),
      }),
    );

    requestReplay.mockClear();
    requestReplay.mockResolvedValue(Object.freeze({
      kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_COMPLETION_KIND_V2,
      heads: Object.freeze([]),
    }));
    expect(edge.markRfc64CatalogReplayPeerPendingV1(
      CONTEXT_GRAPH_ID,
      newPeer,
    )).not.toBeNull();

    await expect(edge.continueRfc64CatalogHeadReplayRecoveryV1(
      CONTEXT_GRAPH_ID,
    )).resolves.toEqual({ requested: 2, failed: 0 });
    expect(new Set(requestReplay.mock.calls.map(
      ([{ remotePeerId }]: [{ remotePeerId: string }]) => remotePeerId,
    ))).toEqual(new Set([failedPeer, newPeer]));
    const [recoveredStatus] = await edge.readRfc64CatalogOperationalStatusV1();
    expect(recoveredStatus?.stableReason).not.toBe('catalog-replay-incomplete');
    expect(recoveredStatus?.providerHealth.unresolvedReplayPeers).toBe(0);
  });

  it('bounds unresolved provider attribution and retains an aggregate churn witness', async () => {
    const edge = await startAgent({
      name: 'replay-bounded-unresolved-provider-churn',
      activation: activation('catalog'),
    });
    vi.spyOn(edge.node.libp2p, 'getPeers').mockReturnValue([] as never);
    const service = (edge as any).rfc64PublicCatalogServiceV1;
    const requestReplay = vi.spyOn(service, 'requestCatalogHeadReplay')
      .mockRejectedValue(new Rfc64PublicCatalogTransportErrorV1(
        'catalog-transport-wire',
        'provider unreachable during churn',
      ));
    const queueGeneration = (generation: number): void => {
      for (let index = 0; index < 64; index += 1) {
        expect(edge.markRfc64CatalogReplayPeerPendingV1(
          CONTEXT_GRAPH_ID,
          `12D3KooWReplayFailedGeneration${generation}Peer${index}`,
        )).not.toBeNull();
      }
    };

    queueGeneration(0);
    await expect(edge.continueRfc64CatalogHeadReplayRecoveryV1(
      CONTEXT_GRAPH_ID,
    )).resolves.toEqual({ requested: 0, failed: 64 });
    queueGeneration(1);
    await expect(edge.continueRfc64CatalogHeadReplayRecoveryV1(
      CONTEXT_GRAPH_ID,
    )).resolves.toEqual({ requested: 0, failed: 64 });

    requestReplay.mockClear();
    requestReplay.mockResolvedValue(Object.freeze({
      kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_COMPLETION_KIND_V2,
      heads: Object.freeze([]),
    }));
    expect(edge.markRfc64CatalogReplayPeerPendingV1(
      CONTEXT_GRAPH_ID,
      '12D3KooWReplayFailedGenerationRecoveryPeer',
    )).not.toBeNull();
    await expect(edge.continueRfc64CatalogHeadReplayRecoveryV1(
      CONTEXT_GRAPH_ID,
    )).resolves.toEqual({ requested: 64, failed: 0 });
    expect(requestReplay).toHaveBeenCalledTimes(64);
    await expect(edge.readRfc64CatalogOperationalStatusV1()).resolves.toContainEqual(
      expect.objectContaining({
        contextGraphId: CONTEXT_GRAPH_ID,
        phase: 'blocked',
        stableReason: 'catalog-replay-incomplete',
      }),
    );
  });

  it('marks then clears the synchronous connection replay fence when admission denies the peer', async () => {
    const peer = await startAgent({ name: 'replay-denied-connection-peer' });
    const edge = await startAgent({
      name: 'replay-denied-connection-edge',
      activation: activation('catalog'),
    });
    const admission = vi.spyOn(
      (edge as any).networkAdmissionCoordinator,
      'ensureAdmitted',
    ).mockImplementation(async (peerId: string) => peerId !== peer.peerId);
    const markPending = vi.spyOn(Rfc64CatalogReplayRecoveryRuntimeV1.prototype, 'reservePeer');
    const service = (edge as any).rfc64PublicCatalogServiceV1;
    const requestReplay = vi.spyOn(service, 'requestCatalogHeadReplay');
    edge.node.libp2p.dispatchEvent(new CustomEvent('connection:open', {
      detail: {
        remotePeer: peer.node.libp2p.peerId,
        remoteAddr: { toString: () => '/ip4/127.0.0.1/tcp/1' },
        direction: 'inbound',
        timeline: { open: Date.now() },
      },
    } as any));
    expect(markPending).toHaveBeenCalledWith(CONTEXT_GRAPH_ID, expect.any(String), peer.peerId);
    expect(markPending.mock.invocationCallOrder[0]).toBeLessThan(
      admission.mock.invocationCallOrder[0]!,
    );
    await vi.waitFor(async () => {
      await expect(edge.readRfc64CatalogOperationalStatusV1()).resolves.toContainEqual(
        expect.objectContaining({ contextGraphId: CONTEXT_GRAPH_ID, phase: 'bootstrapping' }),
      );
    });
    expect(requestReplay).not.toHaveBeenCalled();
  }, 15_000);

  it('clears the matching connection replay generation when admission probing fails', async () => {
    const peer = await startAgent({ name: 'replay-failed-admission-peer' });
    const edge = await startAgent({
      name: 'replay-failed-admission-edge',
      activation: activation('catalog'),
    });
    vi.spyOn(
      (edge as any).networkAdmissionCoordinator,
      'ensureAdmitted',
    ).mockRejectedValue(new Error('admission transport unavailable'));
    const markPending = vi.spyOn(Rfc64CatalogReplayRecoveryRuntimeV1.prototype, 'reservePeer');
    edge.node.libp2p.dispatchEvent(new CustomEvent('connection:open', {
      detail: {
        remotePeer: peer.node.libp2p.peerId,
        remoteAddr: { toString: () => '/ip4/127.0.0.1/tcp/1' },
        direction: 'inbound',
        timeline: { open: Date.now() },
      },
    } as any));
    expect(markPending).toHaveBeenCalledWith(CONTEXT_GRAPH_ID, expect.any(String), peer.peerId);
    await vi.waitFor(async () => {
      await expect(edge.readRfc64CatalogOperationalStatusV1()).resolves.toContainEqual(
        expect.objectContaining({ contextGraphId: CONTEXT_GRAPH_ID, phase: 'bootstrapping' }),
      );
    });
  }, 15_000);

  it('retries replay immediately when an admission failure is followed by reconnect', async () => {
    const peer = await startAgent({ name: 'replay-admission-retry-peer' });
    const edge = await startAgent({
      name: 'replay-admission-retry-edge',
      activation: activation('catalog'),
    });
    const admission = vi.spyOn(
      (edge as any).networkAdmissionCoordinator,
      'ensureAdmitted',
    )
      .mockRejectedValueOnce(new Error('admission transport unavailable'))
      .mockResolvedValue(true);
    vi.spyOn(edge as any, 'enrichPeerStoreFromInboundCircuit')
      .mockResolvedValue(undefined);
    vi.spyOn(edge as any, 'drainPendingSenderKeyForPeer')
      .mockResolvedValue(0);
    const warn = vi.spyOn((edge as any).log, 'warn');
    const markPending = vi.spyOn(Rfc64CatalogReplayRecoveryRuntimeV1.prototype, 'reservePeer');
    const replay = vi.spyOn(Rfc64CatalogReplayRecoveryRuntimeV1.prototype, 'request')
      .mockResolvedValue(Object.freeze({ requested: 1, failed: 0 }));
    vi.spyOn(edge, 'reannounceRfc64CatalogHeadsToPeerV1')
      .mockResolvedValue(Object.freeze({ announced: 0, failed: 0, manifest: Object.freeze([]) }));
    const event = () => new CustomEvent('connection:open', {
      detail: {
        remotePeer: peer.node.libp2p.peerId,
        remoteAddr: { toString: () => '/ip4/127.0.0.1/tcp/1' },
        direction: 'inbound',
        timeline: { open: Date.now() },
      },
    } as any);

    edge.node.libp2p.dispatchEvent(event());
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('Network admission probe failed'),
    ));
    edge.node.libp2p.dispatchEvent(event());

    await vi.waitFor(() => expect(replay).toHaveBeenCalledOnce());
    expect(admission).toHaveBeenCalledTimes(2);
    expect(markPending).toHaveBeenCalledTimes(2);
  }, 15_000);

  it('coalesces protocol-dial connection churn into one scoped replay pass', async () => {
    const edge = await startAgent({
      name: 'replay-protocol-dial-connection-debounce',
      activation: activation('catalog'),
    });
    const peerId = '12D3KooWReplayProtocolDialConnectionPeer';
    const remotePeer = { toString: () => peerId };
    vi.spyOn(
      (edge as any).networkAdmissionCoordinator,
      'ensureAdmitted',
    ).mockResolvedValue(true);
    vi.spyOn(edge as any, 'enrichPeerStoreFromInboundCircuit')
      .mockResolvedValue(undefined);
    vi.spyOn(edge as any, 'drainPendingSenderKeyForPeer')
      .mockResolvedValue(0);
    const markPending = vi.spyOn(Rfc64CatalogReplayRecoveryRuntimeV1.prototype, 'reservePeer');
    const replay = vi.spyOn(Rfc64CatalogReplayRecoveryRuntimeV1.prototype, 'request')
      .mockResolvedValue(Object.freeze({ requested: 1, failed: 0 }));
    const reannounce = vi.spyOn(edge, 'reannounceRfc64CatalogHeadsToPeerV1')
      .mockResolvedValue(Object.freeze({ announced: 0, failed: 0, manifest: Object.freeze([]) }));
    const event = () => new CustomEvent('connection:open', {
      detail: {
        remotePeer,
        remoteAddr: { toString: () => '/ip4/127.0.0.1/tcp/1' },
        direction: 'outbound',
        timeline: { open: Date.now() },
      },
    } as any);

    edge.node.libp2p.dispatchEvent(event());
    edge.node.libp2p.dispatchEvent(event());

    await vi.waitFor(() => expect(replay).toHaveBeenCalledTimes(1));
    expect(markPending).toHaveBeenCalledTimes(1);
    expect(markPending).toHaveBeenCalledWith(CONTEXT_GRAPH_ID, expect.any(String), peerId);
    expect(replay).toHaveBeenCalledWith(expect.objectContaining({
      contextGraphId: CONTEXT_GRAPH_ID,
      kind: 'connection-demand',
      demand: expect.objectContaining({
        peerId,
        generation: expect.any(Number),
      }),
    }));
    expect(reannounce).toHaveBeenCalledTimes(1);
    const command = replay.mock.lastCall![0];
    if (command.kind !== 'connection-demand') throw new Error('expected connection demand');
    expect(command.demand.handle).toBe(markPending.mock.results[0].value!.handle);
    expect(command.demand).toMatchObject({ peerId: markPending.mock.results[0].value!.peerId, generation: markPending.mock.results[0].value!.generation });
    expect(command.executionOwner?.signal).toBe(reannounce.mock.lastCall![2]);
  }, 15_000);

  it('constructs recovery commands at the accepted agent boundary without eagerly enumerating peers', async () => {
    const edge = await startAgent({ name: 'replay-command-boundary', activation: activation('catalog') });
    // Startup metadata bootstrap owns an independent peer scan; keep this
    // command-boundary assertion focused on the replay owner's enumeration.
    vi.spyOn(edge, 'resolveRfc64UnregisteredAuthoritySeedPeersV1').mockReturnValue([]);
    const peers = vi.spyOn(edge.node.libp2p, 'getPeers').mockReturnValue([{ toString: () => 'connected-peer' }] as never);
    const owner = vi.spyOn(Rfc64CatalogReplayRecoveryRuntimeV1.prototype, 'request')
      .mockResolvedValue(Object.freeze({ requested: 1, failed: 0 }));
    const signal = new AbortController().signal;
    await edge.continueRfc64CatalogHeadReplayRecoveryV1(CONTEXT_GRAPH_ID, signal);
    expect(owner.mock.lastCall![0]).toMatchObject({ kind: 'pending-recovery', contextGraphId: CONTEXT_GRAPH_ID });
    expect(owner.mock.lastCall![0].executionOwner?.signal).toBe(signal); expect(peers).not.toHaveBeenCalled();
    await edge.requestRfc64CatalogHeadReplaysFromConnectedPeersV1(CONTEXT_GRAPH_ID, signal);
    expect(owner.mock.lastCall![0]).toMatchObject({ kind: 'full-connected-peers', connectedPeerIds: ['connected-peer'] });
    expect(owner.mock.lastCall![0].executionOwner?.signal).toBe(signal); expect(peers).toHaveBeenCalledTimes(1);
  });

  it('retains a short reconnect and catches the newer head at the cooldown deadline', async () => {
    const edge = await startAgent({
      name: 'replay-connection-debounce-expiry',
      activation: activation('catalog'),
    });
    const peerId = '12D3KooWReplayDebounceBoundaryPeer';
    const remotePeer = { toString: () => peerId };
    const admission = vi.spyOn(
      (edge as any).networkAdmissionCoordinator,
      'ensureAdmitted',
    ).mockResolvedValue(true);
    vi.spyOn(edge as any, 'enrichPeerStoreFromInboundCircuit')
      .mockResolvedValue(undefined);
    vi.spyOn(edge as any, 'drainPendingSenderKeyForPeer')
      .mockResolvedValue(0);
    const markPending = vi.spyOn(Rfc64CatalogReplayRecoveryRuntimeV1.prototype, 'reservePeer');
    let providerHead = 'head-v1';
    const replayedHeads: string[] = [];
    const replay = vi.spyOn(Rfc64CatalogReplayRecoveryRuntimeV1.prototype, 'request')
      .mockImplementation(async () => {
        replayedHeads.push(providerHead);
        return Object.freeze({ requested: 1, failed: 0 });
      });
    vi.spyOn(edge, 'reannounceRfc64CatalogHeadsToPeerV1')
      .mockResolvedValue(Object.freeze({ announced: 0, failed: 0, manifest: Object.freeze([]) }));
    const now = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    const event = () => new CustomEvent('connection:open', {
      detail: {
        remotePeer,
        remoteAddr: { toString: () => '/ip4/127.0.0.1/tcp/1' },
        direction: 'outbound',
        timeline: { open: Date.now() },
      },
    } as any);

    edge.node.libp2p.dispatchEvent(event());
    await vi.waitFor(() => expect(replay).toHaveBeenCalledTimes(1));

    now.mockRestore();
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(109_999);
    edge.node.libp2p.dispatchEvent(event());
    await vi.waitFor(() => expect(admission).toHaveBeenCalledTimes(2));
    expect(replay).toHaveBeenCalledTimes(1);

    vi.spyOn(edge.node.libp2p, 'getPeers').mockReturnValue([] as never);
    vi.setSystemTime(110_000);
    edge.node.libp2p.dispatchEvent(new CustomEvent('connection:close', {
      detail: {
        remotePeer,
        remoteAddr: { toString: () => '/ip4/127.0.0.1/tcp/1' },
        timeline: { open: 100_000, close: 110_000 },
      },
    } as any));
    providerHead = 'head-v2';
    vi.setSystemTime(110_001);
    edge.node.libp2p.dispatchEvent(event());
    await vi.waitFor(() => expect(admission).toHaveBeenCalledTimes(3));
    expect(replay).toHaveBeenCalledTimes(1);
    vi.setSystemTime(159_000);
    try {
      await vi.advanceTimersByTimeAsync(999);
      expect(replay).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(replay).toHaveBeenCalledTimes(2);
      expect(markPending).toHaveBeenCalledTimes(2);
      expect(replayedHeads).toEqual(['head-v1', 'head-v2']);
    } finally { vi.useRealTimers(); }
  }, 15_000);

  it('the actual connection listener keeps a cooling peer fenced while another peer recovers', async () => {
    const edge = await startAgent({ name: 'connection-staged-cooling-custody', activation: activation('catalog') });
    vi.spyOn((edge as any).networkAdmissionCoordinator, 'ensureAdmitted').mockResolvedValue(true);
    vi.spyOn(edge as any, 'enrichPeerStoreFromInboundCircuit').mockResolvedValue(undefined);
    vi.spyOn(edge as any, 'drainPendingSenderKeyForPeer').mockResolvedValue(0);
    vi.spyOn(edge, 'reannounceRfc64CatalogHeadsToPeerV1').mockResolvedValue({ announced: 0, failed: 0, manifest: [] });
    const service = (edge as any).rfc64PublicCatalogServiceV1;
    const pull = vi.spyOn(service, 'requestCatalogHeadReplay').mockResolvedValue({
      kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_COMPLETION_KIND_V2, heads: [],
    });
    let now = 10_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const a = '12D3KooWCoolingCatalogReplayPeerA';
    const b = '12D3KooWIndependentCatalogReplayPeerB';
    const open = (peer: string) => edge.node.libp2p.dispatchEvent(new CustomEvent('connection:open', {
      detail: { remotePeer: { toString: () => peer }, remoteAddr: { toString: () => '/ip4/127.0.0.1/tcp/1' },
        direction: 'outbound', timeline: { open: now } },
    } as any));
    const peers = () => pull.mock.calls.map(([request]: any) => request.remotePeerId);
    const recovery = () => (edge as any).rfc64CatalogReplayRecoveryRuntimeV1().status(CONTEXT_GRAPH_ID,
      edge.readAcceptedRfc64CatalogAccessSnapshotV1(CONTEXT_GRAPH_ID)!.policyDigest);
    try {
      open(a); await vi.waitFor(() => expect(peers()).toEqual([a]));
      await vi.waitFor(() => expect(recovery().active).toBe(false));
      now = 11_000; open(a);
      now = 12_000; open(b);
      await vi.waitFor(() => expect(peers()).toContain(b));
      expect(peers()).toEqual([a, b]);
      expect(recovery().active).toBe(true);
      expect((await edge.readRfc64CatalogOperationalStatusV1()).find(row => row.contextGraphId === CONTEXT_GRAPH_ID)?.phase).not.toBe('complete');
      now = 70_000;
      await vi.waitFor(() => expect(peers()).toEqual([a, b, a]), { timeout: 3_000 });
      await vi.waitFor(() => expect(recovery().active).toBe(false));
    } finally { clock.mockRestore(); }
  });

  it('connection replay sends public and authorized private heads without disclosing private metadata to a nonmember', async () => {
    const privateContextGraphId = `${AUTHOR}/private-connection-replay` as ContextGraphIdV1;
    const memberPeerId = '12D3KooWConnectionReplayMember';
    const nonmemberPeerId = '12D3KooWConnectionReplayNonmember';
    const remoteAgents = new Map<string, EvmAddressV1>([
      [memberPeerId, MEMBER],
      [nonmemberPeerId, NONMEMBER],
    ]);
    const author = await startAgent({
      name: 'connection-replay-access-boundary',
      config: {
        rfc64CatalogDeploymentProfile: DEPLOYMENT,
        rfc64CatalogAccessPolicyAuthority: {
          localAgentAddress: AUTHOR,
          resolveRemoteAgentAddress: async (peerId) => remoteAgents.get(peerId) ?? null,
        },
      },
    });
    const signer = Object.freeze({
      address: AUTHOR,
      signMessage: (digest: Uint8Array) => AUTHOR_WALLET.signMessage(digest),
    });
    const issuedAt = '1773900000000' as TimestampMsV1;
    const delegationEffectiveAt = '1773899999000' as TimestampMsV1;
    const delegationExpiresAt = '1893456000000' as TimestampMsV1;

    const publicGenesis = await author.publishOpenAuthorCatalogGenesisV1({
      networkId: NETWORK_ID,
      contextGraphId: CONTEXT_GRAPH_ID,
      author: signer,
      peers: [],
      issuedAt,
      catalogIssuerDelegationEffectiveAt: delegationEffectiveAt,
      catalogIssuerDelegationExpiresAt: delegationExpiresAt,
    });
    const privateAuthority = composeRfc64UnregisteredCatalogAuthorityV1({
      networkId: NETWORK_ID,
      contextGraphId: privateContextGraphId,
      ownerAddress: AUTHOR,
      accessPolicy: 1,
      publishPolicy: 0,
      publishAuthorityAccountId: '0',
      memberAddresses: [AUTHOR, MEMBER],
      rosterVersion: '0',
    });
    author.acceptRfc64CatalogAccessSnapshotV1({
      policy: privateAuthority.policy,
      policyDigest: privateAuthority.policyDigest,
      roster: privateAuthority.roster,
    });
    const privateScope = Object.freeze({
      networkId: NETWORK_ID,
      contextGraphId: privateContextGraphId,
      governanceChainId: null,
      governanceContractAddress: null,
      ownershipTransitionDigest: null,
      subGraphName: null,
      authorAddress: AUTHOR,
      era: '0',
      bucketCount: '1',
    }) as AuthorCatalogScopeV1;
    const privateGenesis = await author.publishAuthorCatalogGenesisV1({
      scope: privateScope,
      author: signer,
      peers: [],
      issuedAt,
      catalogIssuerDelegationEffectiveAt: delegationEffectiveAt,
      catalogIssuerDelegationExpiresAt: delegationExpiresAt,
    });

    const persistence = (author as any).rfc64PersistenceV1;
    expect(persistence).toBeDefined();
    for (const [scope, publication] of [
      [{
        networkId: NETWORK_ID,
        contextGraphId: CONTEXT_GRAPH_ID,
        governanceChainId: null,
        governanceContractAddress: null,
        ownershipTransitionDigest: null,
        subGraphName: null,
        authorAddress: AUTHOR,
        era: '0',
        bucketCount: '1',
      } as AuthorCatalogScopeV1, publicGenesis],
      [privateScope, privateGenesis],
    ] as const) {
      const catalogScopeDigest = computeAuthorCatalogScopeDigestV1(scope);
      persistence.inventory.compareAndSwapAppliedCatalogHeadV1({
        catalogScopeDigest,
        authorAddress: AUTHOR,
        expectedCurrentCatalogHeadDigest: null,
        currentCatalogHeadDigest: publication.headObjectDigest,
        appliedInventoryDigest: computeRfc64AppliedInventoryDigestV1({
          catalogScopeDigest,
          rows: [],
        }),
        catalogVersion: publication.announcement.catalogVersion,
        inventoryRowCount: '0',
      });
    }

    const send = vi.spyOn((author as any).router, 'send')
      .mockResolvedValue(Uint8Array.of(1));
    const announcementContextGraphs = () => send.mock.calls
      .filter(([, protocolId]) => (
        protocolId === RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_PROTOCOL_V1
      ))
      .map(([, , data]) => (
        parseRfc64PublicCatalogHeadAnnouncementV1(data).contextGraphId
      ));

    const nonmemberReplay = await author.reannounceRfc64CatalogHeadsToPeerV1(nonmemberPeerId);
    expect(nonmemberReplay).toMatchObject({ announced: 1, failed: 1 });
    expect(nonmemberReplay.manifest.map(({ contextGraphId }) => contextGraphId))
      .toEqual([CONTEXT_GRAPH_ID]);
    expect(announcementContextGraphs()).toEqual([CONTEXT_GRAPH_ID]);

    send.mockClear();
    const memberReplay = await author.reannounceRfc64CatalogHeadsToPeerV1(memberPeerId);
    expect(memberReplay).toMatchObject({ announced: 2, failed: 0 });
    expect(memberReplay.manifest.map(({ contextGraphId }) => contextGraphId).sort())
      .toEqual([CONTEXT_GRAPH_ID, privateContextGraphId].sort());
    expect(announcementContextGraphs().sort())
      .toEqual([CONTEXT_GRAPH_ID, privateContextGraphId].sort());
  });

  it('replays only the accepted generation when one CG holds both generations\' heads', async () => {
    // The devnet failure this guards: a CG authored before its registration
    // keeps its owner-signed durable head alongside the finalized-chain head
    // published afterwards. Both are current for their own catalog scope and
    // both collapse to one wire scope, so replaying both makes the V2
    // completion unencodable and every receiver sits at
    // catalog-replay-incomplete.
    const { provider, persistence, publication, scope } =
      await startAppliedOpenReplayProvider('replay-two-generations');
    const signer = Object.freeze({
      address: AUTHOR,
      signMessage: (digest: Uint8Array) => AUTHOR_WALLET.signMessage(digest),
    });
    const finalized = composeRfc64FinalizedCatalogAuthorityV1({
      networkId: NETWORK_ID,
      contextGraphId: CONTEXT_GRAPH_ID,
      snapshot: parseRfc64AuthoritySnapshotV1(
        { ...finalizedAuthoritySnapshot(CONTEXT_GRAPH_ID, [], '0'), accessPolicy: 0 },
        9n,
      ),
    });
    // Registration is the one-way promotion the authority reconciler performs
    // once the CG is on chain: the owner-signed seed stays durable, the
    // finalized generation becomes the accepted one.
    (provider as any).rfc64PublicCatalogServiceV1.acceptAuthoritativePolicySnapshot({
      policy: finalized.policy,
      policyDigest: finalized.policyDigest,
      roster: finalized.roster,
    });
    const governedScope = Object.freeze({
      ...scope,
      governanceChainId: finalized.policy.governanceChainId,
      governanceContractAddress: finalized.policy.governanceContractAddress,
      ownershipTransitionDigest: finalized.policy.ownershipTransitionDigest,
      era: finalized.policy.era,
    }) as AuthorCatalogScopeV1;
    const governedGenesis = await provider.publishAuthorCatalogGenesisV1({
      scope: governedScope,
      author: signer,
      peers: [],
      issuedAt: '1773900000002' as TimestampMsV1,
      catalogIssuerDelegationEffectiveAt: '1773899999000' as TimestampMsV1,
      catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
    });
    const governedScopeDigest = computeAuthorCatalogScopeDigestV1(governedScope);
    persistence.inventory.compareAndSwapAppliedCatalogHeadV1({
      catalogScopeDigest: governedScopeDigest,
      authorAddress: AUTHOR,
      expectedCurrentCatalogHeadDigest: null,
      currentCatalogHeadDigest: governedGenesis.headObjectDigest,
      appliedInventoryDigest: computeRfc64AppliedInventoryDigestV1({
        catalogScopeDigest: governedScopeDigest,
        rows: [],
      }),
      catalogVersion: governedGenesis.announcement.catalogVersion,
      inventoryRowCount: '0',
    });
    // Both generations are durable and applied for this one CG.
    expect(persistence.inventory.listAppliedCatalogHeadsV1().filter(
      (row: { authorAddress: string }) => row.authorAddress === AUTHOR,
    )).toHaveLength(2);
    vi.spyOn((provider as any).router, 'send').mockResolvedValue(Uint8Array.of(1));

    const replay = await provider.reannounceRfc64CatalogHeadsToPeerV1(
      '12D3KooWReplayTwoGenerationsPeer',
    );

    expect(replay).toMatchObject({ announced: 1, failed: 0 });
    expect(replay.manifest).toHaveLength(1);
    expect(replay.manifest[0]).toMatchObject({
      contextGraphId: CONTEXT_GRAPH_ID,
      catalogHeadObjectDigest: governedGenesis.headObjectDigest,
      policyDigest: finalized.policyDigest,
    });
    expect(replay.manifest[0]?.catalogHeadObjectDigest)
      .not.toBe(publication.headObjectDigest);
    // The superseded head must not merely be dropped from delivery: the
    // completion this manifest becomes has to encode.
    expect(() => encodeRfc64PublicCatalogHeadReplayCompletionV2({
      kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_COMPLETION_KIND_V2,
      heads: replay.manifest,
    })).not.toThrow();
  }, 30_000);

  it.each([
    ['after shares were only added', false],
    ['after a share was taken off the list again', true],
  ])('promotes an owner-signed SWM inventory after late finalized authority and converges without reconnect, %s', async (
    _case, tookOneOff,
  ) => {
    // Live-testnet ordering: the author has already produced a valid
    // owner-signed inventory/catalog generation while the finalized authority
    // index still reports absence. Registration becomes visible only to the
    // scheduled finality retry. No new SWM write, reconnect, resubscribe, or
    // operator-triggered replay occurs after that transition, so accepting the
    // finalized policy must itself promote the durable author inventory and
    // make a current-generation head replayable to the connected receiver.
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(CONTEXT_GRAPH_ID)).toLowerCase();
    const finalizedSnapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(CONTEXT_GRAPH_ID, [], '0'),
      accessPolicy: 0 as const,
      nameHash,
    });
    const finalizedRpc = createFinalizedVmLoopbackRpcV1({
      accessPolicy: 0,
      active: true,
      assertedAtChainId: finalizedSnapshot.chainId,
      assertedAtKav10Address: KAV10,
      knowledgeAssetStorageAddress: `0x${'55'.repeat(20)}`,
      assets: [],
      blockHash: finalizedSnapshot.sourceBlockHash,
      blockNumberQuantity: ethers.toQuantity(BigInt(finalizedSnapshot.sourceBlockNumber)),
      contextGraphStorageAddress: finalizedSnapshot.governanceContract,
      nameHash,
      networkId: NETWORK_ID,
      onChainContextGraphId: finalizedSnapshot.contextGraphId,
      ownerAddress: AUTHOR,
      publishPolicy: finalizedSnapshot.publishPolicy,
    });
    const finalizedRpcServer = await finalizedRpcHarness.start((call, response) => {
      try {
        sendJsonRpcResult(
          response,
          call,
          finalizedRpc.respond(call.method, call.params),
        );
      } catch (cause) {
        sendJsonRpcError(
          response,
          call,
          -32602,
          cause instanceof Error ? cause.message : String(cause),
        );
      }
    });
    let finalized = false;
    const makeChainAdapter = () => {
      const readSnapshots = vi.fn(async (onChainIds: readonly string[]) => new Map(
        finalized && onChainIds.includes(finalizedSnapshot.contextGraphId)
          ? [[finalizedSnapshot.contextGraphId, finalizedSnapshot]]
          : [],
      ));
      const resolveSnapshots = vi.fn(async (nameHashes: readonly string[]) => new Map(
        finalized && nameHashes.includes(nameHash)
          ? [[nameHash, finalizedSnapshot]]
          : [],
      ));
      return Object.freeze({
        adapter: Object.assign(new NoChainAdapter(), {
          getEvmChainId: vi.fn(async () => BigInt(finalizedSnapshot.chainId)),
          contextGraphAuthorityIndexRevisionReader: {
            resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
            readContextGraphAuthorityIndexSnapshots: readSnapshots,
            readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
            whenIdle: vi.fn(async () => undefined),
          },
        }),
        readSnapshots,
      });
    };
    const publisherChain = makeChainAdapter();
    const receiverChain = makeChainAdapter();
    const publisher = await startAgent({
      name: 'late-finalized-authority-publisher',
      config: {
        ...custodialAuthorConfig(publisherChain.adapter),
        chainConfig: {
          ...AUTHOR_CHAIN_CONFIG,
          rpcUrl: finalizedRpcServer.url,
        },
        rfc64CatalogDeploymentProfile: DEPLOYMENT,
      },
    });
    const receiver = await startAgent({
      name: 'late-finalized-authority-receiver',
      config: {
        chainAdapter: receiverChain.adapter,
        chainConfig: {
          rpcUrl: finalizedRpcServer.url,
          hubAddress: AUTHOR_CHAIN_CONFIG.hubAddress,
          operationalKeys: [],
        },
        rfc64CatalogDeploymentProfile: DEPLOYMENT,
      },
    });
    for (const agent of [publisher, receiver]) {
      await installRfc64UnregisteredAuthorityEvidenceV1(agent);
      await expect(agent.reconcileRfc64CatalogAccessAuthorityV1(
        CONTEXT_GRAPH_ID,
        undefined,
        { kind: 'finalized-absence' },
      )).resolves.toMatchObject({ source: 'owner-signed-unregistered' });
      agent.subscribeToContextGraph(CONTEXT_GRAPH_ID);
      await agent.whenRfc64CatalogResponsibilitiesIdleV1();
    }
    await connectBothWays(publisher, receiver);

    const assertionCoordinate = 'late-finalized-authority-asset';
    const shareOperationId = 'late-finalized-authority-operation';
    await seedRfc64SwmWorkspaceV1(publisher, {
      assertionCoordinate,
      shareOperationId,
      kaNumber: 91n,
    });
    await publisher.afterDurableSwmPromotionV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      assertionCoordinate,
      lifecycleAgentAddress: AUTHOR,
      shareOperationId,
      ctx: createOperationContext('share'),
    });
    await publisher.awaitInFlightRfc64SwmInventoryObserversV1();
    await publisher.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    await publisher.whenRfc64CatalogHeadDeliveryIdleV1();
    await receiver.whenRfc64PublicCatalogReceiverIdleV1();

    const ownerInventoryScopeDigest = computeSwmAuthorInventoryScopeDigestV1({
      networkId: NETWORK_ID,
      contextGraphId: CONTEXT_GRAPH_ID,
      governanceChainId: null,
      governanceContractAddress: null,
      ownershipTransitionDigest: null,
      subGraphName: null,
      authorAddress: AUTHOR,
      era: '0',
    });
    const ownerApplied = publisher.readRfc64AppliedCatalogHeadV1({
      catalogScopeDigest: catalogScopeDigest(),
      authorAddress: AUTHOR,
    });
    expect(publisher.readRfc64SwmAuthorInventorySnapshotV1({
      inventoryScopeDigest: ownerInventoryScopeDigest,
      authorAddress: AUTHOR,
    })).toMatchObject({
      head: { payload: { totalRows: '1' } },
      rows: [{ assertionCoordinate, shareOperationId }],
    });
    expect(ownerApplied).toMatchObject({ catalogVersion: '1', inventoryRowCount: '1' });
    expect(receiver.readRfc64AppliedCatalogHeadV1({
      catalogScopeDigest: catalogScopeDigest(),
      authorAddress: AUTHOR,
    })).toMatchObject({
      currentCatalogHeadDigest: ownerApplied?.currentCatalogHeadDigest,
      inventoryRowCount: '1',
    });

    if (tookOneOff) {
      const settle = async () => {
        await publisher.awaitInFlightRfc64SwmInventoryObserversV1();
        await publisher.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
        await publisher.whenRfc64CatalogHeadDeliveryIdleV1();
        await receiver.whenRfc64PublicCatalogReceiverIdleV1();
      };
      const receiverRows = () => receiver.readRfc64AppliedCatalogHeadV1({
        catalogScopeDigest: catalogScopeDigest(),
        authorAddress: AUTHOR,
      })?.inventoryRowCount;
      await seedRfc64SwmWorkspaceV1(publisher, LATE_AUTHORITY_SECOND_SHARE);
      await publisher.afterDurableSwmPromotionV1({
        contextGraphId: CONTEXT_GRAPH_ID,
        assertionCoordinate: LATE_AUTHORITY_SECOND_SHARE.assertionCoordinate,
        lifecycleAgentAddress: AUTHOR,
        shareOperationId: LATE_AUTHORITY_SECOND_SHARE.shareOperationId,
        ctx: createOperationContext('share'),
      });
      await settle();
      expect(receiverRows()).toBe('2');
      const { scope, row } = await (publisher as any).prepareRfc64SwmAuthorInventoryRowV1({
        contextGraphId: CONTEXT_GRAPH_ID,
        assertionCoordinate: LATE_AUTHORITY_SECOND_SHARE.assertionCoordinate,
        lifecycleAgentAddress: AUTHOR,
        shareOperationId: LATE_AUTHORITY_SECOND_SHARE.shareOperationId,
      });
      await publisher.removeRfc64SwmAuthorInventoryConfirmedRowV1({
        scope,
        expectedRow: { kaUal: row.kaUal, assertionVersion: row.assertionVersion, sealDigest: row.sealDigest },
      });
      publisher.requestRfc64SwmCatalogProjectionV1({
        contextGraphId: CONTEXT_GRAPH_ID as ContextGraphIdV1,
        authorAddress: AUTHOR,
      });
      await settle();
      expect(receiverRows()).toBe('1');
    }

    vi.useFakeTimers();
    try {
      // Bind both existing subscriptions while the finalized projection still
      // reports absence. This arms the production retry instead of manually
      // reconciling authority or requesting replay in the test.
      for (const agent of [publisher, receiver]) {
        agent.recordDiscoveredContextGraph(CONTEXT_GRAPH_ID, {
          name: CONTEXT_GRAPH_ID,
          onChainId: finalizedSnapshot.contextGraphId,
          onChainHash: nameHash,
        });
      }
      await vi.advanceTimersByTimeAsync(100);
      expect(publisherChain.readSnapshots).toHaveBeenCalled();
      expect(receiverChain.readSnapshots).toHaveBeenCalled();

      finalized = true;
      await vi.advanceTimersByTimeAsync(30_100);
      await Promise.all([
        publisher.whenRfc64CatalogResponsibilitiesIdleV1(),
        receiver.whenRfc64CatalogResponsibilitiesIdleV1(),
      ]);
    } finally {
      vi.useRealTimers();
    }

    await publisher.awaitInFlightRfc64SwmInventoryObserversV1();
    await publisher.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    await publisher.whenRfc64CatalogHeadDeliveryIdleV1();
    await receiver.whenRfc64PublicCatalogReceiverIdleV1();
    expect((publisher as any).rfc64PublicCatalogServiceV1.acceptedPolicySnapshot(
      NETWORK_ID,
      CONTEXT_GRAPH_ID,
    )).toMatchObject({ policy: { source: { kind: 'finalized-chain' } } });
    expect((receiver as any).rfc64PublicCatalogServiceV1.acceptedPolicySnapshot(
      NETWORK_ID,
      CONTEXT_GRAPH_ID,
    )).toMatchObject({ policy: { source: { kind: 'finalized-chain' } } });

    const finalizedAuthority = composeRfc64FinalizedCatalogAuthorityV1({
      networkId: NETWORK_ID,
      contextGraphId: CONTEXT_GRAPH_ID,
      snapshot: parseRfc64AuthoritySnapshotV1(finalizedSnapshot, 9n),
    });
    const finalizedInventoryScopeDigest = computeSwmAuthorInventoryScopeDigestV1({
      networkId: NETWORK_ID,
      contextGraphId: CONTEXT_GRAPH_ID,
      governanceChainId: finalizedAuthority.policy.governanceChainId,
      governanceContractAddress: finalizedAuthority.policy.governanceContractAddress,
      ownershipTransitionDigest: finalizedAuthority.policy.ownershipTransitionDigest,
      subGraphName: null,
      authorAddress: AUTHOR,
      era: finalizedAuthority.policy.era,
    });
    const finalizedCatalogScopeDigest = computeAuthorCatalogScopeDigestV1({
      networkId: NETWORK_ID,
      contextGraphId: CONTEXT_GRAPH_ID,
      governanceChainId: finalizedAuthority.policy.governanceChainId,
      governanceContractAddress: finalizedAuthority.policy.governanceContractAddress,
      ownershipTransitionDigest: finalizedAuthority.policy.ownershipTransitionDigest,
      subGraphName: null,
      authorAddress: AUTHOR,
      era: finalizedAuthority.policy.era,
      bucketCount: '1',
    });
    expect(publisher.readRfc64SwmAuthorInventorySnapshotV1({
      inventoryScopeDigest: finalizedInventoryScopeDigest,
      authorAddress: AUTHOR,
    })).toMatchObject({
      head: { payload: { totalRows: '1' } },
      rows: [{ assertionCoordinate, shareOperationId }],
    });
    const finalizedApplied = publisher.readRfc64AppliedCatalogHeadV1({
      catalogScopeDigest: finalizedCatalogScopeDigest,
      authorAddress: AUTHOR,
    });
    expect(finalizedApplied).toMatchObject({
      catalogVersion: '1',
      inventoryRowCount: '1',
    });
    expect(receiver.readRfc64AppliedCatalogHeadV1({
      catalogScopeDigest: finalizedCatalogScopeDigest,
      authorAddress: AUTHOR,
    })).toMatchObject({
      currentCatalogHeadDigest: finalizedApplied?.currentCatalogHeadDigest,
      inventoryRowCount: '1',
    });
    expect(publisher.readRfc64SwmAuthorInventorySnapshotV1({
      inventoryScopeDigest: ownerInventoryScopeDigest,
      authorAddress: AUTHOR,
    })).toBeNull();
  }, 60_000);

  it('leaves a share that has gone since behind when the graph is registered', async () => {
    const fixture = await prepareLateAuthorityPromotionFixtureV1({
      name: 'late-authority-gone-share',
      assertionCoordinate: 'late-authority-gone-share',
      shareOperationId: 'late-authority-gone-share-operation',
      kaNumber: 93n,
    });
    await seedRfc64SwmWorkspaceV1(fixture.agent, LATE_AUTHORITY_SECOND_SHARE);
    await addToOwnerSignedListV1(fixture, LATE_AUTHORITY_SECOND_SHARE);

    await (fixture.agent as any).publisher.clearPublishedKnowledgeAssetSwm(
      CONTEXT_GRAPH_ID,
      {
        kind: 'named-lifecycle',
        identity: { agentAddress: AUTHOR, kaNumber: fixture.kaNumber },
      },
      undefined,
      createOperationContext('publish'),
      fixture.kaUal,
    );

    await expect(fixture.agent.promoteRfc64OwnerSignedSwmInventoriesV1(
      CONTEXT_GRAPH_ID,
    )).resolves.toMatchObject({ authors: 1, rows: 1 });
    expectCarriedOverV1(fixture, [LATE_AUTHORITY_SECOND_SHARE.assertionCoordinate]);
  });

  it('carries a share over whose head names the copy that this node stored to sign for it', async () => {
    const fixture = await prepareLateAuthorityPromotionFixtureV1({
      name: 'late-authority-signed-copy',
      assertionCoordinate: 'late-authority-signed-copy',
      shareOperationId: 'late-authority-signed-copy-operation',
      kaNumber: 93n,
    });
    await seedRfc64SwmWorkspaceV1(fixture.agent, LATE_AUTHORITY_SECOND_SHARE);
    await addToOwnerSignedListV1(fixture, LATE_AUTHORITY_SECOND_SHARE);
    const sourceRow = readOwnerSignedListV1(fixture)!.rows.find(({ kaUal }) => kaUal === fixture.kaUal);
    // Another node published the asset and the chain refused it: same content, another operation.
    await moveHeadToOtherOperationV1(fixture, 'late-authority-copy-to-sign', PROJECTION_QUADS);

    await expect(fixture.agent.promoteRfc64OwnerSignedSwmInventoriesV1(
      CONTEXT_GRAPH_ID,
    )).resolves.toMatchObject({ authors: 1, rows: 2 });
    expectCarriedOverV1(fixture, [
      fixture.assertionCoordinate, LATE_AUTHORITY_SECOND_SHARE.assertionCoordinate,
    ]);
    expect(fixture.agent.readRfc64SwmAuthorInventorySnapshotV1({
      inventoryScopeDigest: fixture.targetScopeDigest,
      authorAddress: AUTHOR,
    })?.rows).toContainEqual(sourceRow);
  });

  it('stops without a change while the head of a listed share names other content of the same version', async () => {
    const fixture = await prepareLateAuthorityPromotionFixtureV1({
      name: 'late-authority-other-content',
      assertionCoordinate: 'late-authority-other-content',
      shareOperationId: 'late-authority-other-content-operation',
      kaNumber: 93n,
    });
    const sourceBefore = readOwnerSignedListV1(fixture);
    await moveHeadToOtherOperationV1(fixture, 'late-authority-other-content-second',
      PROJECTION_QUADS.map((quad) => (quad.object === '"Alice"' ? { ...quad, object: '"Bob"' } : quad)));

    await expect(fixture.agent.promoteRfc64OwnerSignedSwmInventoriesV1(
      CONTEXT_GRAPH_ID,
    )).rejects.toThrow(/1 share\(s\) are not on this node as .*, first "late-authority-other-content"\. Share it again/u);
    expect(readOwnerSignedListV1(fixture)?.head.objectDigest).toBe(sourceBefore?.head.objectDigest);
    expect(fixture.agent.readRfc64SwmAuthorInventorySnapshotV1({
      inventoryScopeDigest: fixture.targetScopeDigest,
      authorAddress: AUTHOR,
    })).toBeNull();
  });

  it('clears content away that an old list brought back, but only once the time of its share is up', async () => {
    const fixture = await prepareLateAuthorityPromotionFixtureV1({
      name: 'late-authority-returned-content',
      assertionCoordinate: 'late-authority-returned-content',
      shareOperationId: 'late-authority-returned-content-operation',
      kaNumber: 93n,
    });
    await seedRfc64SwmWorkspaceV1(fixture.agent, LATE_AUTHORITY_SECOND_SHARE);
    await addToOwnerSignedListV1(fixture, LATE_AUTHORITY_SECOND_SHARE);
    const { store } = fixture.agent;
    // The clean-up took the head and the operation, and an old list brought the content back with its seal.
    const meta = contextGraphSharedMemoryMetaUri(CONTEXT_GRAPH_ID);
    const operations = await store.query(`SELECT DISTINCT ?s WHERE { GRAPH <${meta}> {
      ?s <http://dkg.io/ontology/kaUal> ?ual FILTER(STR(?ual) = "${fixture.kaUal}") } }`);
    if (operations.type !== 'bindings') throw new Error('operations query was not bindings');
    for (const subject of [...operations.bindings.map(({ s }) => s!), `${fixture.kaUal}#dkg-swm-head`]) {
      await store.deleteByPattern({ graph: meta, subject });
    }
    const graph = `did:dkg:context-graph:${CONTEXT_GRAPH_ID}/_shared_memory/${AUTHOR}/${fixture.kaNumber}`;
    await store.insert([
      ...PROJECTION_QUADS.map((quad) => ({ ...quad, graph })),
      ...projectCanonicalGraphScopedAuthorSealRowsV1(await authorSeal(fixture.kaNumber), {
        contextGraphId: CONTEXT_GRAPH_ID, subGraphName: null, authorAddress: AUTHOR,
        assertionCoordinate: fixture.assertionCoordinate as never,
      }).map((quad) => ({ ...quad })),
    ]);
    const { config } = fixture.agent as unknown as { config: { sharedMemoryTtlMs?: number } };

    // Not expired: it may be a share that was cut short.
    config.sharedMemoryTtlMs = Date.now();
    await expect(fixture.agent.promoteRfc64OwnerSignedSwmInventoriesV1(
      CONTEXT_GRAPH_ID,
    )).rejects.toThrow(/late-authority-returned-content/u);
    await expect(store.countQuads(graph)).resolves.toBe(PROJECTION_QUADS.length);

    config.sharedMemoryTtlMs = 60_000;
    await expect(fixture.agent.promoteRfc64OwnerSignedSwmInventoriesV1(
      CONTEXT_GRAPH_ID,
    )).resolves.toMatchObject({ authors: 1, rows: 1 });
    await expect(store.hasGraph(graph)).resolves.toBe(false);
    expectCarriedOverV1(fixture, [LATE_AUTHORITY_SECOND_SHARE.assertionCoordinate]);
  });

  it('stops without a change while a listed share is only half here', async () => {
    const fixture = await prepareLateAuthorityPromotionFixtureV1({
      name: 'late-authority-half-share',
      assertionCoordinate: 'late-authority-half-share',
      shareOperationId: 'late-authority-half-share-operation',
      kaNumber: 93n,
    });
    const sourceBefore = readOwnerSignedListV1(fixture);
    // The head has gone, the operation that made the share is still recorded.
    await fixture.agent.store.deleteByPattern({
      graph: contextGraphSharedMemoryMetaUri(CONTEXT_GRAPH_ID),
      subject: `${fixture.kaUal}#dkg-swm-head`,
    });

    await expect(fixture.agent.promoteRfc64OwnerSignedSwmInventoriesV1(
      CONTEXT_GRAPH_ID,
    )).rejects.toThrow(/1 share\(s\) are not on this node as .*, first "late-authority-half-share"\. Share it again/u);
    expect(readOwnerSignedListV1(fixture)?.head.objectDigest).toBe(sourceBefore?.head.objectDigest);
    expect(fixture.agent.readRfc64SwmAuthorInventorySnapshotV1({
      inventoryScopeDigest: fixture.targetScopeDigest,
      authorAddress: AUTHOR,
    })).toBeNull();
  });

  it('carries over what the owner-signed catalog had no time to name', async () => {
    const fixture = await prepareLateAuthorityPromotionFixtureV1({
      name: 'late-authority-owner-catalog-lag',
      assertionCoordinate: 'late-authority-owner-catalog-lag',
      shareOperationId: 'late-authority-owner-catalog-lag-operation',
      kaNumber: 96n,
      projectOwnerCatalog: true,
      deferFinalizedAuthority: true,
    });
    await seedRfc64SwmWorkspaceV1(fixture.agent, LATE_AUTHORITY_SECOND_SHARE);
    await addToOwnerSignedListV1(fixture, LATE_AUTHORITY_SECOND_SHARE);
    expect(fixture.agent.readRfc64AppliedCatalogHeadV1({
      catalogScopeDigest: catalogScopeDigest(),
      authorAddress: AUTHOR,
    })).toMatchObject({ catalogVersion: '1', inventoryRowCount: '1' });

    fixture.acceptFinalizedAuthority();
    await expect(fixture.agent.promoteRfc64OwnerSignedSwmInventoriesV1(
      CONTEXT_GRAPH_ID,
    )).resolves.toMatchObject({ authors: 1, rows: 2 });
    expectCarriedOverV1(fixture, [
      fixture.assertionCoordinate, LATE_AUTHORITY_SECOND_SHARE.assertionCoordinate,
    ]);
  });

  it('carries the other shares over after one was taken off the owner-signed list', async () => {
    const fixture = await prepareLateAuthorityPromotionFixtureV1({
      name: 'late-authority-owner-removal-lineage',
      assertionCoordinate: 'late-authority-owner-removal-lineage',
      shareOperationId: 'late-authority-owner-removal-lineage-operation',
      kaNumber: 97n,
      projectOwnerCatalog: true,
      deferFinalizedAuthority: true,
    });
    await seedRfc64SwmWorkspaceV1(fixture.agent, LATE_AUTHORITY_SECOND_SHARE);
    await addToOwnerSignedListV1(fixture, LATE_AUTHORITY_SECOND_SHARE);
    const sourceRow = readOwnerSignedListV1(fixture)!.rows
      .find(({ kaUal }) => kaUal === fixture.kaUal)!;
    await fixture.agent.removeRfc64SwmAuthorInventoryConfirmedRowV1({
      scope: fixture.ownerScope,
      expectedRow: {
        kaUal: sourceRow.kaUal,
        assertionVersion: sourceRow.assertionVersion,
        sealDigest: sourceRow.sealDigest,
      },
    });
    await fixture.agent.reconcileRfc64PublicCatalogFromSwmInventoryV1({
      contextGraphId: CONTEXT_GRAPH_ID as ContextGraphIdV1,
      authorAddress: AUTHOR,
    });
    expect(readOwnerSignedListV1(fixture)).toMatchObject({
      head: { payload: { version: '2', totalRows: '1' } },
    });

    fixture.acceptFinalizedAuthority();
    await expect(fixture.agent.promoteRfc64OwnerSignedSwmInventoriesV1(
      CONTEXT_GRAPH_ID,
    )).resolves.toMatchObject({ authors: 1, rows: 1 });
    expectCarriedOverV1(fixture, [LATE_AUTHORITY_SECOND_SHARE.assertionCoordinate]);
  });

  it('carries a share over that was replaced before the registration, in its latest version', async () => {
    const fixture = await prepareLateAuthorityPromotionFixtureV1({
      name: 'late-authority-replaced-share',
      assertionCoordinate: 'late-authority-replaced-share',
      shareOperationId: 'late-authority-replaced-share-first',
      kaNumber: 99n,
      projectOwnerCatalog: true,
      deferFinalizedAuthority: true,
    });
    const again = {
      assertionCoordinate: fixture.assertionCoordinate,
      shareOperationId: 'late-authority-replaced-share-second',
      kaNumber: fixture.kaNumber,
    };
    await seedRfc64SwmWorkspaceV1(fixture.agent, again, '2');
    await addToOwnerSignedListV1(fixture, again);
    expect(readOwnerSignedListV1(fixture)).toMatchObject({
      head: { payload: { version: '1', totalRows: '1' } },
      rows: [{ assertionVersion: '2' }],
    });

    fixture.acceptFinalizedAuthority();
    await expect(fixture.agent.promoteRfc64OwnerSignedSwmInventoriesV1(
      CONTEXT_GRAPH_ID,
    )).resolves.toMatchObject({ authors: 1, rows: 1 });
    expectCarriedOverV1(fixture, [fixture.assertionCoordinate]);
    expect(fixture.agent.readRfc64SwmAuthorInventorySnapshotV1({
      inventoryScopeDigest: fixture.targetScopeDigest,
      authorAddress: AUTHOR,
    })?.rows).toMatchObject([{ assertionVersion: '2', shareOperationId: again.shareOperationId }]);
  });

  it('keeps a newer finalized-generation row for a duplicate source UAL', async () => {
    const fixture = await prepareLateAuthorityPromotionFixtureV1({
      name: 'late-authority-target-row-wins',
      assertionCoordinate: 'late-authority-target-row-wins',
      shareOperationId: 'late-authority-target-row-wins-operation',
      kaNumber: 94n,
    });
    await expect(fixture.agent.recordRfc64SwmAuthorInventoryShadowV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      assertionCoordinate: fixture.assertionCoordinate,
      lifecycleAgentAddress: AUTHOR,
      shareOperationId: fixture.shareOperationId,
    })).resolves.toMatchObject({ status: 'applied' });
    const target = fixture.agent.readRfc64SwmAuthorInventorySnapshotV1({
      inventoryScopeDigest: fixture.targetScopeDigest,
      authorAddress: AUTHOR,
    });
    expect(target?.rows).toHaveLength(1);
    const targetRow = target!.rows[0]!;
    const newerSharedAt = (BigInt(targetRow.sharedAt) + 1n).toString() as TimestampMsV1;
    const persistence = (fixture.agent as any).rfc64PersistenceV1;
    await maintainRfc64SwmAuthorInventoryV1(persistence.swmAuthorInventory, {
      scope: fixture.targetScope,
      row: Object.freeze({ ...targetRow, sharedAt: newerSharedAt }),
      issuedAt: newerSharedAt,
      signer: Object.freeze({
        issuer: AUTHOR,
        signDigest: (digest: Uint8Array) => AUTHOR_WALLET.signMessage(digest),
      }),
    });

    await expect(fixture.agent.promoteRfc64OwnerSignedSwmInventoriesV1(
      CONTEXT_GRAPH_ID,
    )).resolves.toMatchObject({ authors: 1, rows: 0 });
    expect(fixture.agent.readRfc64SwmAuthorInventorySnapshotV1({
      inventoryScopeDigest: fixture.targetScopeDigest,
      authorAddress: AUTHOR,
    })?.rows).toEqual([expect.objectContaining({ sharedAt: newerSharedAt })]);
    expect(fixture.agent.readRfc64SwmAuthorInventorySnapshotV1({
      inventoryScopeDigest: fixture.ownerScopeDigest,
      authorAddress: AUTHOR,
    })).toBeNull();
  });

  it('does not resurrect a finalized-generation row removed during confirmation', async () => {
    const fixture = await prepareLateAuthorityPromotionFixtureV1({
      name: 'late-authority-target-removal-wins',
      assertionCoordinate: 'late-authority-target-removal-wins',
      shareOperationId: 'late-authority-target-removal-wins-operation',
      kaNumber: 95n,
    });
    await expect(fixture.agent.recordRfc64SwmAuthorInventoryShadowV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      assertionCoordinate: fixture.assertionCoordinate,
      lifecycleAgentAddress: AUTHOR,
      shareOperationId: fixture.shareOperationId,
    })).resolves.toMatchObject({ status: 'applied' });
    const canonicalSeal = await authorSeal(fixture.kaNumber);
    await fixture.agent.observeRfc64ConfirmedVmV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      assertionCoordinate: fixture.assertionCoordinate,
      shareOperationId: fixture.shareOperationId,
      seal: assertionSealFromCanonical(canonicalSeal),
      assertionUri: contextGraphAssertionUri(
        CONTEXT_GRAPH_ID,
        AUTHOR,
        fixture.assertionCoordinate as never,
      ),
      ctx: createOperationContext('publish'),
      publicationLabel: 'publish',
    });
    await fixture.agent.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(fixture.agent.readRfc64SwmAuthorInventorySnapshotV1({
      inventoryScopeDigest: fixture.targetScopeDigest,
      authorAddress: AUTHOR,
    })?.rows).toEqual([]);

    await expect(fixture.agent.promoteRfc64OwnerSignedSwmInventoriesV1(
      CONTEXT_GRAPH_ID,
    )).resolves.toMatchObject({ authors: 1, rows: 0 });
    expect(fixture.agent.readRfc64SwmAuthorInventorySnapshotV1({
      inventoryScopeDigest: fixture.targetScopeDigest,
      authorAddress: AUTHOR,
    })?.rows).toEqual([]);
    expect(fixture.agent.readRfc64SwmAuthorInventorySnapshotV1({
      inventoryScopeDigest: fixture.ownerScopeDigest,
      authorAddress: AUTHOR,
    })).toBeNull();
  });

  it('fails replay when an applied inventory row points at a missing durable head', async () => {
    const { provider, persistence, applied } = await startAppliedOpenReplayProvider(
      'replay-missing-durable-head',
    );
    persistence.inventory.compareAndSwapAppliedCatalogHeadV1({
      ...applied,
      expectedCurrentCatalogHeadDigest: applied.currentCatalogHeadDigest,
      currentCatalogHeadDigest: `0x${'ab'.repeat(32)}`,
      catalogVersion: '1',
    });

    await expect(provider.reannounceRfc64CatalogHeadsToPeerV1(
      '12D3KooWReplayMissingHeadPeer',
    )).rejects.toThrow(/durable catalog head is missing or unverifiable/u);
  });

  it('discards the replay snapshot cache at the mutation-persistence close boundary', async () => {
    const { provider, persistence } = await startAppliedOpenReplayProvider(
      'replay-snapshot-lifecycle-reset',
    );
    let readHeadCalls = 0;
    const getVerifiedObjectByDigest = persistence.controlObjects
      .getVerifiedObjectByDigest.bind(persistence.controlObjects);
    const lifecyclePersistence = Object.freeze({
      ...persistence,
      controlObjects: Object.freeze({
        ...persistence.controlObjects,
        getVerifiedObjectByDigest: async (
          ...args: Parameters<typeof getVerifiedObjectByDigest>
        ) => {
            readHeadCalls += 1;
            return getVerifiedObjectByDigest(...args);
        },
      }),
    });
    (provider as any).rfc64PersistenceV1 = lifecyclePersistence;
    vi.spyOn((provider as any).router, 'send').mockResolvedValue(Uint8Array.of(1));

    await expect(provider.reannounceRfc64CatalogHeadsToPeerV1(
      '12D3KooWReplaySnapshotFirstLifecycle',
    )).resolves.toMatchObject({ announced: 1, failed: 0 });
    expect(readHeadCalls).toBe(1);

    await provider.closeRfc64PublicCatalogMutationPersistenceV1();
    (provider as any).rfc64CatalogMutationCoordinatorV1.reopen();
    provider.acceptOpenContextGraphPolicyV1({
      networkId: NETWORK_ID,
      contextGraphId: CONTEXT_GRAPH_ID,
      ownerAddress: AUTHOR,
    });

    await expect(provider.reannounceRfc64CatalogHeadsToPeerV1(
      '12D3KooWReplaySnapshotReopenedLifecycle',
    )).resolves.toMatchObject({ announced: 1, failed: 0 });
    expect(readHeadCalls).toBe(2);
  });

  it('refreshes scoped provider replay after its head advances while the scope lock waits', async () => {
    const { provider, persistence, publication, scope, applied } =
      await startAppliedOpenReplayProvider('scoped-replay-lock-race');
    const successor = await provider.publishOpenAuthorCatalogExactSetSuccessorV1({
      previousHead: {
        objectDigest: publication.headObjectDigest,
        signatureVariantDigest: publication.signatureVariantDigest,
      },
      author: Object.freeze({
        address: AUTHOR,
        signMessage: (digest: Uint8Array) => AUTHOR_WALLET.signMessage(digest),
      }),
      catalogIssuerAuthorization: publication.catalogIssuerAuthorization,
      assets: [{
        assertionCoordinate: 'scoped-replay-lock-race' as never,
        projectionBytes: encodeCanonicalCgSharedPublicRootProjectionV1(PROJECTION_QUADS),
        seal: await authorSeal(91n),
      }],
      deployment: DEPLOYMENT,
      issuedAt: '1773900000001' as TimestampMsV1,
      peers: [],
    });
    const [successorAsset] = successor.assets;
    if (successorAsset === undefined) throw new Error('successor has no asset evidence');

    const coordinator = (provider as any).rfc64CatalogMutationCoordinatorV1;
    let releaseScope!: () => void;
    let markScopeEntered!: () => void;
    const scopeGate = new Promise<void>((resolve) => { releaseScope = resolve; });
    const scopeEntered = new Promise<void>((resolve) => { markScopeEntered = resolve; });
    const heldScope = coordinator.run(scope, async () => {
      markScopeEntered();
      await scopeGate;
    });
    await scopeEntered;

    const runMany = vi.spyOn(coordinator, 'runMany');
    const send = vi.spyOn((provider as any).router, 'send')
      .mockResolvedValue(Uint8Array.of(1));
    const replay = provider.reannounceRfc64CatalogHeadsToPeerV1(
      '12D3KooWScopedReplayLockRacePeer',
      Object.freeze({
        kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
        networkId: NETWORK_ID,
        contextGraphId: CONTEXT_GRAPH_ID,
        policyDigest: publication.announcement.policyDigest,
      }),
    );
    try {
      await vi.waitFor(() => expect(runMany).toHaveBeenCalledTimes(1));
      persistence.inventory.compareAndSwapAppliedCatalogHeadV1({
        ...applied,
        expectedCurrentCatalogHeadDigest: applied.currentCatalogHeadDigest,
        currentCatalogHeadDigest: successor.headObjectDigest,
        appliedInventoryDigest: computeRfc64AppliedInventoryDigestV1({
          catalogScopeDigest: successor.catalogScopeDigest,
          rows: [successorAsset],
        }),
        catalogVersion: successor.announcement.catalogVersion,
        inventoryRowCount: successor.inventoryRowCount,
      });
    } finally {
      releaseScope();
    }
    await heldScope;

    await expect(replay).resolves.toMatchObject({
      announced: 1,
      failed: 0,
      manifest: [{ catalogHeadObjectDigest: successor.headObjectDigest }],
    });
    const sentAnnouncements = send.mock.calls
      .filter(([, protocolId]) => protocolId === RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_PROTOCOL_V1)
      .map(([, , data]) => parseRfc64PublicCatalogHeadAnnouncementV1(data));
    expect(sentAnnouncements).toMatchObject([
      { catalogHeadObjectDigest: successor.headObjectDigest },
    ]);
  });

  it('aborts the real first announcement and drains without sending the second durable head', async () => {
    const { provider, persistence, scope } = await startAppliedOpenReplayProvider('replay-announcement-abort');
    const secondScope = Object.freeze({ ...scope, subGraphName: 'second' }) as AuthorCatalogScopeV1;
    const second = await provider.publishAuthorCatalogGenesisV1({
      scope: secondScope,
      author: { address: AUTHOR, signMessage: digest => AUTHOR_WALLET.signMessage(digest) },
      peers: [], issuedAt: '1773900000000' as TimestampMsV1,
      catalogIssuerDelegationEffectiveAt: '1773899999000' as TimestampMsV1,
      catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
    });
    const catalogScopeDigest = computeAuthorCatalogScopeDigestV1(secondScope);
    persistence.inventory.compareAndSwapAppliedCatalogHeadV1({
      catalogScopeDigest, authorAddress: AUTHOR, expectedCurrentCatalogHeadDigest: null,
      currentCatalogHeadDigest: second.headObjectDigest,
      appliedInventoryDigest: computeRfc64AppliedInventoryDigestV1({ catalogScopeDigest, rows: [] }),
      catalogVersion: second.announcement.catalogVersion, inventoryRowCount: '0',
    });
    expect(persistence.inventory.listAppliedCatalogHeadsV1()).toHaveLength(2);
    const owner = new Rfc64BackgroundWorkDispatcherV1();
    let entered!: () => void;
    const firstSend = new Promise<void>(resolve => { entered = resolve; });
    let release!: () => void;
    let transportSignal: AbortSignal | undefined;
    let transportAborted = false;
    const send = vi.spyOn(provider.router, 'send').mockImplementation(async (_peer, protocol, _data, options) => {
      expect(protocol).toBe(RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_PROTOCOL_V1);
      transportSignal = options?.signal;
      return new Promise<Uint8Array>((resolve, reject) => {
        release = () => resolve(Uint8Array.of(1));
        transportSignal?.addEventListener('abort', () => {
          transportAborted = true; reject(transportSignal?.reason);
        }, { once: true });
        entered();
      });
    });
    expect(owner.scheduleKeyed('replay', async signal => {
      await provider.reannounceRfc64CatalogHeadsToPeerV1('12D3KooWCancelledReplayPeer', undefined, signal);
    })).toBe(true);
    try {
      await firstSend;
      expect(transportSignal).toBeInstanceOf(AbortSignal);
      expect(transportSignal?.aborted).toBe(false);
      const drained = owner.closeAndDrain();
      await vi.waitFor(() => expect(transportAborted).toBe(true));
      await drained;
      expect(transportSignal?.aborted).toBe(true);
      expect(send).toHaveBeenCalledOnce();
    } finally {
      release(); await owner.closeAndDrain();
    }
  });

  it('does not hold a catalog change while a replay waits for its peer', async () => {
    // GH#3081 — the replay used to send inside the mutation locks of every catalog it replayed.
    const { provider, scope } = await startAppliedOpenReplayProvider('replay-outside-locks');
    let releaseDelivery!: () => void;
    let markDeliveryEntered!: () => void;
    const deliveryGate = new Promise<void>((resolve) => { releaseDelivery = resolve; });
    const deliveryEntered = new Promise<void>((resolve) => { markDeliveryEntered = resolve; });
    vi.spyOn((provider as any).router, 'send').mockImplementation(async () => {
      markDeliveryEntered();
      await deliveryGate;
      return Uint8Array.of(1);
    });

    const replay = provider.reannounceRfc64CatalogHeadsToPeerV1(
      '12D3KooWReplayOutsideLocksPeer',
    );
    await deliveryEntered;
    // The peer has not answered. A change of the replayed catalog takes its lock all the same.
    await expect((provider as any).rfc64CatalogMutationCoordinatorV1.run(
      scope,
      async () => 'changed',
    )).resolves.toBe('changed');
    releaseDelivery();

    // That change wrote nothing, so the replay completes.
    await expect(replay).resolves.toMatchObject({ announced: 1, failed: 0 });
  });

  it('rejects provider replay when durable inventory changes during delivery', async () => {
    const { provider, persistence, applied } =
      await startAppliedOpenReplayProvider('replay-delivery-race');
    let releaseDelivery!: () => void;
    let markDeliveryEntered!: () => void;
    const deliveryGate = new Promise<void>((resolve) => { releaseDelivery = resolve; });
    const deliveryEntered = new Promise<void>((resolve) => { markDeliveryEntered = resolve; });
    vi.spyOn((provider as any).router, 'send').mockImplementation(async () => {
      markDeliveryEntered();
      await deliveryGate;
      return Uint8Array.of(1);
    });

    const replay = provider.reannounceRfc64CatalogHeadsToPeerV1(
      '12D3KooWReplayDeliveryRacePeer',
    );
    await deliveryEntered;
    persistence.inventory.compareAndSwapAppliedCatalogHeadV1({
      ...applied,
      expectedCurrentCatalogHeadDigest: applied.currentCatalogHeadDigest,
      currentCatalogHeadDigest: `0x${'cd'.repeat(32)}`,
      catalogVersion: '1',
    });
    releaseDelivery();

    await expect(replay).rejects.toThrow(/durable catalog inventory changed during replay/u);
  });

  it('keeps system control graphs on durable sync under default catalog responsibility', async () => {
    const edge = await startAgent({ name: 'default-system-sync' });

    for (const contextGraphId of Object.values(SYSTEM_CONTEXT_GRAPHS)) {
      expect(edge.resolveRfc64CatalogReceiverAuthorityV1(contextGraphId)).toMatchObject({
        active: true,
        mode: 'legacy',
        legacySyncAllowed: true,
        track2Enabled: false,
        reconciliationLane: 'legacy',
      });
    }

    await edge.createContextGraph({
      id: CONTEXT_GRAPH_ID,
      name: 'Default application catalog',
      callerAgentAddress: AUTHOR,
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    expect(edge.resolveRfc64CatalogReceiverAuthorityV1(CONTEXT_GRAPH_ID))
      .toMatchObject({ legacySyncAllowed: false, reconciliationLane: 'catalog-apply' });
  });

  it('uses the deployment-profile namespace for accepted SWM authority without chain identity', async () => {
    const publicContextGraphId = `${AUTHOR}/profile-only-public` as ContextGraphIdV1;
    const privateContextGraphId = `${AUTHOR}/profile-only-private` as ContextGraphIdV1;
    const edge = await startAgent({
      name: 'profile-only-accepted-swm-authority',
      config: {
        ...custodialAuthorConfig(),
        rfc64CatalogDeploymentProfile: DEPLOYMENT,
        rfc64CatalogAccessPolicyAuthority: {
          localAgentAddress: AUTHOR,
          resolveRemoteAgentAddress: async () => null,
        },
      },
    });
    (edge as any).defaultAgentAddress = AUTHOR;
    await edge.createContextGraph({
      id: publicContextGraphId,
      name: 'Profile-only public',
      accessPolicy: 0,
      callerAgentAddress: AUTHOR,
    });
    await edge.createContextGraph({
      id: privateContextGraphId,
      name: 'Profile-only private',
      accessPolicy: 1,
      callerAgentAddress: AUTHOR,
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    await edge.reconcileRfc64CatalogAccessAuthorityV1(publicContextGraphId);
    await edge.reconcileRfc64CatalogAccessAuthorityV1(privateContextGraphId);
    Reflect.set((edge as any).config, 'networkIdentity', undefined);

    await expect(edge.canUseSharedMemoryForContextGraph(publicContextGraphId))
      .resolves.toBe(true);
    await expect(edge.canUseSharedMemoryForContextGraph(privateContextGraphId, {
      callerAgentAddress: AUTHOR,
    })).resolves.toBe(true);
    await expect(edge.canUseSharedMemoryForContextGraph(privateContextGraphId, {
      callerAgentAddress: NONMEMBER,
    })).resolves.toBe(false);
  });

  it('coalesces multiple authority acceptances into one freshness-bypassing peer catch-up', async () => {
    const contextGraphIds = [
      `${AUTHOR}/authority-catchup-a`,
      `${AUTHOR}/authority-catchup-b`,
    ] as const satisfies readonly ContextGraphIdV1[];
    const remotePeerId = '12D3KooWAuthorityCatchupPeer';
    const edge = await startAgent({
      name: 'authority-accepted-peer-catchup',
      config: {
        ...custodialAuthorConfig(),
        rfc64CatalogDeploymentProfile: DEPLOYMENT,
      },
    });
    (edge as any).defaultAgentAddress = AUTHOR;
    vi.spyOn(edge.node.libp2p, 'getPeers').mockReturnValue([
      { toString: () => remotePeerId },
    ] as never);
    const queueSync = vi.spyOn(edge, 'queueSyncFromPeerOnConnect')
      .mockReturnValue(true);
    for (const [index, contextGraphId] of contextGraphIds.entries()) {
      await edge.createContextGraph({
        id: contextGraphId,
        name: `Authority catch-up ${index + 1}`,
        accessPolicy: 0,
        callerAgentAddress: AUTHOR,
      });
    }
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    expect(queueSync).not.toHaveBeenCalled();

    // Context-graph creation exercises real libp2p/store lifecycle timers, so
    // keep this integration boundary on the real clock while observing the
    // production three-second authority catch-up window.
    await new Promise<void>((resolve) => setTimeout(resolve, 3_100));

    expect(queueSync).toHaveBeenCalledOnce();
    expect(queueSync).toHaveBeenCalledWith(
      remotePeerId,
      expect.any(Function),
      0,
      {
        authorityCatchup: { contextGraphIds: new Set(contextGraphIds) },
      },
    );
    // Unchanged direct reconciliations must not create another timer.
    for (const contextGraphId of contextGraphIds) {
      await edge.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 3_100));
    expect(queueSync).toHaveBeenCalledOnce();
  });

  it('catches up only the graph whose authority changed from each connected peer', async () => {
    const unchangedContextGraphId = `${AUTHOR}/authority-catchup-unchanged` as ContextGraphIdV1;
    const changedContextGraphId = `${AUTHOR}/authority-catchup-changed` as ContextGraphIdV1;
    const remotePeerIds = [
      '12D3KooWAuthorityCatchupPeerA',
      '12D3KooWAuthorityCatchupPeerB',
    ];
    const edge = await startAgent({
      name: 'authority-accepted-graph-catchup',
      config: {
        ...custodialAuthorConfig(),
        rfc64CatalogDeploymentProfile: DEPLOYMENT,
        syncOnConnectEnabled: true,
      },
    });
    (edge as any).defaultAgentAddress = AUTHOR;
    await edge.createContextGraph({
      id: unchangedContextGraphId,
      name: 'Authority catch-up unchanged',
      accessPolicy: 0,
      callerAgentAddress: AUTHOR,
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    // No peer is connected yet, so the first graph's catch-up has nobody to ask.
    await new Promise<void>((resolve) => setTimeout(resolve, 3_100));

    vi.spyOn(edge.node.libp2p, 'getPeers').mockReturnValue(
      remotePeerIds.map((peerId) => ({ toString: () => peerId })) as never,
    );
    vi.spyOn(edge.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
    vi.spyOn(edge, 'getSyncReconcilerProbe').mockResolvedValue({
      protocolsKey: null,
      connectionKey: null,
    });
    const trySync = vi.spyOn(edge, 'trySyncFromPeer').mockResolvedValue('synced');
    await edge.createContextGraph({
      id: changedContextGraphId,
      name: 'Authority catch-up changed',
      accessPolicy: 0,
      callerAgentAddress: AUTHOR,
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    await new Promise<void>((resolve) => setTimeout(resolve, 3_100));

    await vi.waitFor(() => expect(trySync).toHaveBeenCalledTimes(remotePeerIds.length));
    expect(trySync.mock.calls.map(([peerId]) => peerId).sort()).toEqual([...remotePeerIds].sort());
    for (const [, , source, graphScope] of trySync.mock.calls) {
      expect(source).toBe('on-connect');
      expect(graphScope).toEqual(new Set([changedContextGraphId]));
    }
  });

  it('fails closed when an unregistered graph has no authenticated owner', async () => {
    const contextGraphId = `${AUTHOR}/unresolved-owner` as ContextGraphIdV1;
    const edge = await startAgent({ name: 'unresolved-unregistered-owner' });
    (edge as any).defaultAgentAddress = AUTHOR;
    vi.spyOn(edge, 'getContextGraphOnChainId').mockResolvedValue(null);
    vi.spyOn(edge, 'getContextGraphOwner').mockResolvedValue(null);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue('public');

    await expect(edge.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId))
      .rejects.toMatchObject({ code: 'unregistered-owner-unresolved' });
    expect((edge as any).rfc64PublicCatalogServiceV1.acceptedPolicySnapshot(
      NETWORK_ID,
      contextGraphId,
    )).toBeNull();
  });

  it('classifies missing finalized authority capability consistently for registered graphs', async () => {
    const edge = await startAgent({ name: 'registered-authority-unsupported' });
    vi.spyOn(edge, 'getContextGraphOnChainId').mockResolvedValue('9');

    await expect(edge.readRfc64CurrentCuratorAuthorityBindingV1(CONTEXT_GRAPH_ID))
      .rejects.toMatchObject({
        name: 'Rfc64CatalogAuthorityResolutionErrorV1',
        code: 'registered-authority-adapter-unsupported',
      });
    await expect(edge.reconcileRfc64CatalogAccessAuthorityV1(CONTEXT_GRAPH_ID))
      .rejects.toMatchObject({
        name: 'Rfc64CatalogAuthorityResolutionErrorV1',
        code: 'registered-authority-adapter-unsupported',
      });
  });

  it('uses the finalized authority index for RFC-64 without changing the public resolver', async () => {
    const snapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(CONTEXT_GRAPH_ID, [AUTHOR], '0'),
      accessPolicy: 0,
    });
    const chainAdapter = chainWithFinalizedAuthority(snapshot);
    const edge = await startAgent({
      name: 'registered-authority-finalized-name-index',
      config: { chainAdapter },
    });
    const resolveFinalized = vi.fn(async () => 9n);
    const resolveFinalizedSnapshot = vi.fn(async () => snapshot);
    Object.assign(chainAdapter, {
      resolveContextGraphIdByNameHash: vi.fn(async () => {
        throw new Error('public current-state resolver must not be used');
      }),
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphIdByNameHash: resolveFinalized,
        resolveFinalizedContextGraphAuthoritySnapshotByNameHash:
          resolveFinalizedSnapshot,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });

    await expect(edge.resolveFinalizedContextGraphAuthorityTargetV1(CONTEXT_GRAPH_ID))
      .resolves.toMatchObject({
        expectedNameHash: snapshot.nameHash,
        expectedOnChainId: 9n,
        finalizedSnapshot: snapshot,
      });
    await expect(edge.getContextGraphOnChainId(CONTEXT_GRAPH_ID))
      .resolves.toBeNull();

    await expect(edge.readRfc64CurrentCuratorAuthorityBindingV1(CONTEXT_GRAPH_ID))
      .resolves.toEqual({ agentAddress: AUTHOR, authorityEra: '0' });
    await expect(edge.reconcileRfc64CatalogAccessAuthorityV1(CONTEXT_GRAPH_ID))
      .resolves.toMatchObject({ policy: { contextGraphId: CONTEXT_GRAPH_ID } });

    expect(resolveFinalized).not.toHaveBeenCalled();
    expect(resolveFinalizedSnapshot).toHaveBeenCalledTimes(3);
    expect(resolveFinalizedSnapshot).toHaveBeenCalledWith(
      snapshot.nameHash,
      expect.any(Object),
    );
    expect(chainAdapter.getContextGraphAuthoritySnapshot).not.toHaveBeenCalled();
    expect(chainAdapter.resolveContextGraphIdByNameHash).not.toHaveBeenCalled();
  });

  it('uses a durable binding directly while reverse-resolving only unbound names', async () => {
    const firstContextGraphId = `${AUTHOR}/atomic-refresh-a`;
    const secondContextGraphId = `${AUTHOR}/atomic-refresh-b`;
    const localFirstContextGraphId = `${AUTHOR}/atomic-refresh-local`;
    const firstSnapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(firstContextGraphId, [AUTHOR], '0'),
      accessPolicy: 0,
    });
    const secondSnapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(secondContextGraphId, [AUTHOR], '0'),
      contextGraphId: '10',
      accessPolicy: 0,
    });
    const readLanes: Array<Readonly<{ requestClass: string; admissionPriority?: string }>> = [];
    const resolveSnapshots = vi.fn(async (nameHashes: readonly string[]) => {
      const { requestClass, admissionPriority } = activeRpcRequestContext();
      readLanes.push({ requestClass, admissionPriority });
      if (nameHashes.includes(firstSnapshot.nameHash)) {
        throw new Error('durably bound duplicate name hash is ambiguous');
      }
      return new Map([[secondSnapshot.nameHash, secondSnapshot]]);
    });
    const resolveIds = vi.fn(async () => {
      throw new Error('atomic refresh must not reopen name-to-id resolution');
    });
    const readSnapshots = vi.fn(async (onChainIds: readonly string[]) => new Map(
      onChainIds.flatMap((onChainId) => {
        if (onChainId === '9') return [['9', firstSnapshot] as const];
        if (onChainId === '10') return [['10', secondSnapshot] as const];
        return [];
      }),
    ));
    const pointAuthorityRead = vi.fn(async () => {
      throw new Error('atomic refresh must not perform a point snapshot read');
    });
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      getContextGraphAuthoritySnapshot: pointAuthorityRead,
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
        resolveFinalizedContextGraphIdsByNameHashes: resolveIds,
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'atomic-multi-name-authority-refresh',
      config: { chainAdapter },
    });
    edge.recordDiscoveredContextGraph(firstContextGraphId, {
      name: firstContextGraphId,
      onChainId: firstSnapshot.contextGraphId,
      onChainHash: firstSnapshot.nameHash,
    });
    vi.spyOn(edge, 'isLocalFirstUnregisteredContextGraph')
      .mockImplementation(async (contextGraphId) => (
        contextGraphId === localFirstContextGraphId
      ));

    const requests = await withRpcRequestContext({ requestClass: 'background' }, () => (
      edge.createRfc64CatalogAuthorityRefreshRequestsV1(
        [firstContextGraphId, localFirstContextGraphId, secondContextGraphId],
        new AbortController().signal,
      )
    ));

    expect(resolveSnapshots).toHaveBeenCalledOnce();
    expect(readLanes).toEqual([{ requestClass: 'foreground', admissionPriority: 'authority' }]);
    expect(resolveSnapshots).toHaveBeenCalledWith([
      secondSnapshot.nameHash,
    ], {
      signal: expect.any(AbortSignal),
      onContextGraphAuthorityProjectionServed: expect.any(Function),
    });
    expect(requests.get(firstContextGraphId)).toMatchObject({
      kind: 'finalized-evidence',
      evidence: {
        contextGraphAuthorityIndexId: '9',
        batchTargetIds: ['9'],
        snapshot: firstSnapshot,
      },
    });
    expect(requests.get(secondContextGraphId)).toMatchObject({
      kind: 'finalized-evidence',
      evidence: {
        contextGraphAuthorityIndexId: '10',
        batchTargetIds: ['10'],
        snapshot: secondSnapshot,
      },
    });
    expect(requests.get(localFirstContextGraphId)).toEqual({
      kind: 'finalized-absence',
    });
    expect(resolveIds).not.toHaveBeenCalled();
    expect(readSnapshots).toHaveBeenCalledOnce();
    expect(readSnapshots).toHaveBeenCalledWith(['9'], {
      signal: expect.any(AbortSignal),
      onContextGraphAuthorityProjectionServed: expect.any(Function),
    });
    expect(pointAuthorityRead).not.toHaveBeenCalled();
  });

  it.each([
    {
      label: 'numeric slot',
      snapshotPatch: { contextGraphId: '80' },
    },
    {
      label: 'name commitment',
      snapshotPatch: { nameHash: `0x${'55'.repeat(32)}` },
    },
  ])('keeps conflicting bound $label evidence fail closed', async ({ snapshotPatch }) => {
    const contextGraphId = `${AUTHOR}/bound-conflicting-evidence`;
    const expectedNameHash = ethers.keccak256(
      ethers.toUtf8Bytes(contextGraphId),
    ).toLowerCase();
    const conflictingSnapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(contextGraphId, [], '0'),
      contextGraphId: '79',
      accessPolicy: 0,
      nameHash: expectedNameHash,
      ...snapshotPatch,
    });
    const resolveSnapshots = vi.fn(async () => {
      throw new Error('bound target must not reverse-resolve an ambiguous name hash');
    });
    const readSnapshots = vi.fn(async (onChainIds: readonly string[]) => new Map(
      onChainIds.includes('79') ? [['79', conflictingSnapshot]] : [],
    ));
    const pointAuthorityRead = vi.fn(async () => {
      throw new Error('conflicting finalized evidence must not reopen a point read');
    });
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      getContextGraphAuthoritySnapshot: pointAuthorityRead,
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'bound-conflicting-authority-evidence',
      config: { chainAdapter },
    });
    edge.recordDiscoveredContextGraph(contextGraphId, {
      name: contextGraphId,
      onChainId: '79',
      onChainHash: expectedNameHash,
    });
    const signal = new AbortController().signal;

    const request = (await edge.createRfc64CatalogAuthorityRefreshRequestsV1(
      [contextGraphId],
      signal,
    )).get(contextGraphId)!;

    expect(request).toMatchObject({
      kind: 'finalized-evidence',
      evidence: { contextGraphAuthorityIndexId: '79' },
    });
    await expect(edge.reconcileRfc64CatalogAccessAuthorityV1(
      contextGraphId,
      signal,
      request,
    )).rejects.toThrow();
    expect(edge.getSubscribedContextGraphs().get(contextGraphId)).toMatchObject({
      onChainId: '79',
      onChainHash: expectedNameHash,
    });
    expect(resolveSnapshots).not.toHaveBeenCalled();
    expect(readSnapshots).toHaveBeenCalledWith(['79'], {
      signal: expect.any(AbortSignal),
      onContextGraphAuthorityProjectionServed: expect.any(Function),
    });
    expect(pointAuthorityRead).not.toHaveBeenCalled();
  });

  it('shares provider-pool exhaustion across registered authority reconciliations', async () => {
    const readAuthority = vi.fn(async () => {
      throw new RpcEndpointsExhaustedError(
        'authority read failed on every provider',
        { exhaustionKind: 'mixed', retryAfterMs: 30_000 },
      );
    });
    const edge = await startAgent({
      name: 'registered-authority-shared-rpc-circuit',
      config: {
        chainAdapter: Object.assign(new NoChainAdapter(), {
          getContextGraphAuthoritySnapshot: readAuthority,
        }),
      },
    });
    vi.spyOn(edge, 'getContextGraphOnChainId').mockResolvedValue('9');

    await expect(edge.reconcileRfc64CatalogAccessAuthorityV1(CONTEXT_GRAPH_ID))
      .rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
    await expect(edge.reconcileRfc64CatalogAccessAuthorityV1(
      `${AUTHOR}/second-registered-authority` as ContextGraphIdV1,
    )).rejects.toSatisfy(isRfc64AuthorityRpcCircuitOpenErrorV1);

    expect(readAuthority).toHaveBeenCalledOnce();
    expect(readAuthority).toHaveBeenCalledWith(9n, {
      signal: expect.any(AbortSignal),
      onContextGraphAuthorityProjectionServed: expect.any(Function),
    });
  });

  it('accepts local unregistered authority while the shared RPC circuit is open', async () => {
    const contextGraphId = `${AUTHOR}/local-unregistered-open-circuit` as ContextGraphIdV1;
    const resolveContextGraphIdByNameHash = vi.fn(async () => {
      throw new Error('local unregistered authority must not query the CG registry');
    });
    const readAuthority = vi.fn(async () => {
      throw new Error('local unregistered authority must not read a chain snapshot');
    });
    const edge = await startAgent({
      name: 'local-unregistered-open-rpc-circuit',
      config: {
        chainAdapter: Object.assign(new NoChainAdapter(), {
          resolveContextGraphIdByNameHash,
          getContextGraphAuthoritySnapshot: readAuthority,
        }),
      },
    });
    await expect((edge as any).rfc64AuthorityReadCoordinatorV1.run(
      undefined,
      async () => {
        throw new RpcEndpointsExhaustedError(
          'unrelated registered authority exhausted every provider',
          { exhaustionKind: 'mixed', retryAfterMs: 30_000 },
        );
      },
    )).rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
    expect(edge.readRfc64AuthorityRpcCircuitSnapshotV1()).toMatchObject({ state: 'open' });
    const getContextGraphOnChainId = vi.spyOn(edge, 'getContextGraphOnChainId')
      .mockRejectedValue(new Error('local unregistered authority must not resolve a chain id'));

    await expect(edge.createContextGraph({
      id: contextGraphId,
      name: 'Local unregistered open circuit',
      callerAgentAddress: AUTHOR,
    })).resolves.toBeUndefined();
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    await expect(edge.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId))
      .resolves.toMatchObject({
        policy: {
          contextGraphId,
          source: {
            kind: 'owner-signed-unregistered',
            ownerAddress: AUTHOR,
          },
        },
      });

    expect((edge as any).rfc64PublicCatalogServiceV1.acceptedPolicySnapshot(
      NETWORK_ID,
      contextGraphId,
    )).toMatchObject({
      policy: {
        contextGraphId,
        source: {
          kind: 'owner-signed-unregistered',
          ownerAddress: AUTHOR,
        },
      },
    });
    expect(getContextGraphOnChainId).not.toHaveBeenCalled();
    expect(resolveContextGraphIdByNameHash).not.toHaveBeenCalled();
    expect(readAuthority).not.toHaveBeenCalled();
    expect(edge.readRfc64AuthorityRpcCircuitSnapshotV1()).toMatchObject({ state: 'open' });
  });

  it('propagates caller cancellation into the registered authority snapshot read', async () => {
    let readSignal: AbortSignal | undefined;
    const readStarted = Promise.withResolvers<void>();
    const readAuthority = vi.fn(async (
      _contextGraphId: bigint,
      options?: { signal?: AbortSignal },
    ) => {
      readSignal = options?.signal;
      readStarted.resolve();
      return new Promise<never>((_resolve, reject) => {
        if (readSignal?.aborted) {
          reject(readSignal.reason);
          return;
        }
        readSignal?.addEventListener('abort', () => reject(readSignal!.reason), {
          once: true,
        });
      });
    });
    const edge = await startAgent({
      name: 'registered-authority-signal-propagation',
      config: {
        chainAdapter: Object.assign(new NoChainAdapter(), {
          getContextGraphAuthoritySnapshot: readAuthority,
        }),
      },
    });
    vi.spyOn(edge, 'getContextGraphOnChainId').mockResolvedValue('9');
    const controller = new AbortController();

    const operation = edge.reconcileRfc64CatalogAccessAuthorityV1(
      CONTEXT_GRAPH_ID,
      controller.signal,
    );
    await readStarted.promise;
    expect(readSignal).toBeInstanceOf(AbortSignal);
    const reason = new Error('caller stopped');
    controller.abort(reason);
    await expect(operation).rejects.toBe(reason);
    expect(readSignal).toMatchObject({ aborted: true, reason });
  });

  it('propagates caller cancellation into the initial registered authority binding lookup', async () => {
    const readAuthority = vi.fn();
    const edge = await startAgent({
      name: 'registered-authority-binding-signal-propagation',
      config: {
        chainAdapter: Object.assign(new NoChainAdapter(), {
          getContextGraphAuthoritySnapshot: readAuthority,
        }),
      },
    });
    let lookupSignal: AbortSignal | undefined;
    let markLookupStarted!: () => void;
    const lookupStarted = new Promise<void>((resolve) => {
      markLookupStarted = resolve;
    });
    vi.spyOn(edge, 'getContextGraphOnChainId').mockImplementation(async (
      _contextGraphId,
      options,
    ) => {
      lookupSignal = options?.signal;
      markLookupStarted();
      await new Promise<never>((_resolve, reject) => {
        if (lookupSignal?.aborted) {
          reject(lookupSignal.reason);
          return;
        }
        lookupSignal?.addEventListener('abort', () => reject(lookupSignal!.reason), { once: true });
      });
      return null;
    });
    const controller = new AbortController();
    const operation = edge.reconcileRfc64CatalogAccessAuthorityV1(
      CONTEXT_GRAPH_ID,
      controller.signal,
    );
    await lookupStarted;
    const reason = new Error('caller stopped during authority binding lookup');
    controller.abort(reason);

    await expect(operation).rejects.toBe(reason);
    expect(lookupSignal).toMatchObject({ aborted: true, reason });
    expect(readAuthority).not.toHaveBeenCalled();
  });

  it('opens the shared circuit when cold numeric binding discovery exhausts providers', async () => {
    const readAuthority = vi.fn();
    const edge = await startAgent({
      name: 'registered-authority-id-discovery-circuit',
      config: {
        chainAdapter: Object.assign(new NoChainAdapter(), {
          getContextGraphAuthoritySnapshot: readAuthority,
        }),
      },
    });
    const resolveOnChainId = vi.spyOn(edge, 'getContextGraphOnChainId')
      .mockRejectedValue(new RpcEndpointsExhaustedError(
        'numeric context graph lookup exhausted every provider',
        { exhaustionKind: 'mixed', retryAfterMs: 30_000 },
      ));

    await expect(edge.reconcileRfc64CatalogAccessAuthorityV1(CONTEXT_GRAPH_ID))
      .rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
    await expect(edge.reconcileRfc64CatalogAccessAuthorityV1(
      `${AUTHOR}/second-cold-binding` as ContextGraphIdV1,
    )).rejects.toSatisfy(isRfc64AuthorityRpcCircuitOpenErrorV1);

    expect(resolveOnChainId).toHaveBeenCalledOnce();
    expect(readAuthority).not.toHaveBeenCalled();
  });

  /**
   * These two cover the production evidence call sites, which the coordinator's
   * own unit tests cannot reach: delete `markRpcAttempt`/`onRpcRead` from the
   * agent and the circuit never closes again, yet every isolated coordinator
   * test still passes. One test per lane, because the indexed daemon path and
   * the point-read path record their evidence in different places.
   */
  async function openSharedAuthorityCircuit(edge: DKGAgent): Promise<void> {
    await expect((edge as unknown as {
      rfc64AuthorityReadCoordinatorV1: {
        run: (
          signal: AbortSignal | undefined,
          operation: () => Promise<never>,
        ) => Promise<never>;
      };
    }).rfc64AuthorityReadCoordinatorV1.run(undefined, async () => {
      throw new RpcEndpointsExhaustedError(
        'an unrelated registered authority read exhausted every provider',
        { exhaustionKind: 'mixed', retryAfterMs: 30_000 },
      );
    })).rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
    expect(edge.readRfc64AuthorityRpcCircuitSnapshotV1()).toMatchObject({
      state: 'open',
      consecutiveExhaustions: 1,
    });
  }

  it('degrades Context Graph listing instead of failing it while the circuit is open', async () => {
    const readTargets = vi.fn(async () => {
      throw new Error('listing enrichment must not reach the pool while the circuit is open');
    });
    const edge = await startAgent({
      name: 'listing-enrichment-open-circuit',
      config: { chainAdapter: new NoChainAdapter() },
    });
    await edge.createContextGraph({
      id: CONTEXT_GRAPH_ID,
      name: 'Listing enrichment open circuit',
      callerAgentAddress: AUTHOR,
    });
    vi.spyOn(edge, 'resolveFinalizedContextGraphAuthorityTargetsV1')
      .mockImplementation(readTargets);
    await openSharedAuthorityCircuit(edge);

    // The enrichment fan-out is exactly what the circuit holds back, so it is
    // deferred — but a deferral must degrade the listing, never reject it.
    const rows = await edge.listContextGraphs();

    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: CONTEXT_GRAPH_ID }),
    ]));
    expect(readTargets).not.toHaveBeenCalled();
  });

  it('defers VM reconcile binding resolution while the circuit is open', async () => {
    const resolveSnapshots = vi.fn(async () => {
      throw new Error('VM reconcile must not reach the pool while the circuit is open');
    });
    const edge = await startAgent({
      name: 'vm-reconcile-open-circuit',
      config: {
        chainAdapter: Object.assign(new NoChainAdapter(), {
          contextGraphAuthorityIndexRevisionReader: {
            resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
            readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
            whenIdle: vi.fn(async () => undefined),
          },
        }),
      },
    });
    await openSharedAuthorityCircuit(edge);

    await expect(edge.resolveFinalizedVmReconcileBinding(CONTEXT_GRAPH_ID, () => true))
      .rejects.toSatisfy(isRfc64AuthorityRpcCircuitOpenErrorV1);
    // A deferral is not a closed queue: the reconcile lane must keep the target
    // and retry on its own cadence rather than treat it as permanently gone.
    await expect(edge.resolveFinalizedVmReconcileBinding(CONTEXT_GRAPH_ID, () => true))
      .rejects.not.toBeInstanceOf(VmReconcileQueueClosedError);
    expect(resolveSnapshots).not.toHaveBeenCalled();
  });

  it('defers registration binding discovery while the circuit is open', async () => {
    const resolveSnapshots = vi.fn(async () => {
      throw new Error('registration discovery must not reach the pool while the circuit is open');
    });
    const edge = await startAgent({
      name: 'registration-binding-open-circuit',
      config: {
        chainAdapter: Object.assign(new NoChainAdapter(), {
          contextGraphAuthorityIndexRevisionReader: {
            resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
            readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
            whenIdle: vi.fn(async () => undefined),
          },
        }),
      },
    });
    await openSharedAuthorityCircuit(edge);

    // Registration discovery reads the same finalized index as the refresh
    // pass, so it defers with every other governed reader instead of walking
    // an exhausted pool on its own. The boundary is already fail-closed, and
    // the caller retries.
    await expect(edge.resolveContextGraphRegistrationBinding(
      `${AUTHOR}/registration-binding-open-circuit`,
    )).resolves.toMatchObject({
      kind: 'unavailable',
      // A cooldown is a deferral, not a failed chain read: the pool was never
      // asked, and the caller may retry on the circuit's own cadence.
      reason: 'authority-circuit-open',
    });
    expect(resolveSnapshots).not.toHaveBeenCalled();
  });

  it.each([true, false])('keeps approved replica cooldown lookup retained-only (capability present: %s)', async (supportsRetained) => {
    const contextGraphId = `${AUTHOR}/approved-registration-binding-open-circuit`;
    const resolveSnapshots = vi.fn(async () => new Map());
    const retainedSnapshots = vi.fn(async (_hashes: readonly string[], _options?: ContextGraphAuthorityReadOptions) => new Map());
    const edge = await startAgent({
      name: 'approved-registration-binding-open-circuit',
      config: {
        chainAdapter: Object.assign(new NoChainAdapter(), {
          contextGraphAuthorityIndexRevisionReader: {
            resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
            peekFinalizedContextGraphAuthoritySnapshotsByNameHashes: supportsRetained ? retainedSnapshots : undefined,
            readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
            whenIdle: vi.fn(async () => undefined),
          },
        }),
      },
    });
    (edge as any).localApprovedAgentByCG.set(contextGraphId, AUTHOR);
    await openSharedAuthorityCircuit(edge);

    const binding = await edge.resolveContextGraphRegistrationBinding(contextGraphId, {
      allowApprovedPrivateReplicaFinalizedAbsence: true,
      freshness: 'bounded',
    });

    expect(resolveSnapshots).not.toHaveBeenCalled();
    expect(retainedSnapshots).toHaveBeenCalledTimes(supportsRetained ? 1 : 0);
    if (supportsRetained) expect(retainedSnapshots.mock.calls[0]?.[1]).toMatchObject({ freshness: 'bounded' });
    expect(binding).toMatchObject({
      kind: 'unavailable',
      reason: supportsRetained ? 'finalized-name-absence-unaccepted' : 'authority-circuit-open',
    });
  });

  it('keeps live registration callers separate from a bounded in-flight read', async () => {
    const contextGraphId = `${AUTHOR}/registration-binding-freshness`;
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase();
    const snapshot = finalizedAuthoritySnapshot(contextGraphId, [AUTHOR], '0');
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const resolveSnapshots = vi.fn(async (_hashes: readonly string[], options?: ContextGraphAuthorityReadOptions) => {
      if (options?.freshness === 'bounded') {
        entered.resolve();
        await release.promise;
      }
      return new Map([[nameHash, snapshot]]);
    });
    const edge = await startAgent({
      name: 'registration-binding-freshness',
      config: {
        chainAdapter: Object.assign(new NoChainAdapter(), {
          contextGraphAuthorityIndexRevisionReader: {
            resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
            readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
            whenIdle: vi.fn(async () => undefined),
          },
        }),
      },
    });
    const bounded = edge.resolveContextGraphRegistrationBinding(contextGraphId, {
      freshness: 'bounded', registrationTimeoutMs: 10_000,
    });
    await entered.promise;
    const live = edge.resolveContextGraphRegistrationBinding(contextGraphId, {
      freshness: 'live', registrationTimeoutMs: 10_000,
    });
    try {
      await vi.waitFor(() => expect(peekFinalizedAuthorityColdResolution(edge)?.inFlightKeys).toHaveLength(2));
    } finally {
      release.resolve();
      await Promise.allSettled([bounded, live]);
    }
    expect(resolveSnapshots.mock.calls.map((call) => call[1]?.freshness)).toEqual(['bounded', 'live']);
  });

  it('resolves a registration binding while a slow authority read holds the serializer', async () => {
    // Registration discovery backs query, crypto and Context Graph operations
    // under a policy-read budget, so it takes the circuit without the queue:
    // behind a cold whole-contract scan it would spend that budget waiting and
    // deny a policy decision on a node whose pool is healthy.
    const contextGraphId = `${AUTHOR}/registration-binding-unqueued`;
    const expectedNameHash = ethers.keccak256(
      ethers.toUtf8Bytes(contextGraphId),
    ).toLowerCase();
    const snapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(contextGraphId, [AUTHOR], '0'),
      accessPolicy: 0,
    });
    const resolveSnapshots = vi.fn(async () => new Map([[expectedNameHash, snapshot]]));
    const edge = await startAgent({
      name: 'registration-binding-unqueued',
      config: {
        chainAdapter: Object.assign(new NoChainAdapter(), {
          contextGraphAuthorityIndexRevisionReader: {
            resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
            readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
            whenIdle: vi.fn(async () => undefined),
          },
        }),
      },
    });

    const release = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    let serializerReleased = false;
    const held = (edge as unknown as {
      rfc64AuthorityReadCoordinatorV1: {
        run: (
          signal: AbortSignal | undefined,
          operation: () => Promise<string>,
        ) => Promise<string>;
      };
    }).rfc64AuthorityReadCoordinatorV1.run(undefined, async () => {
      entered.resolve();
      await release.promise;
      serializerReleased = true;
      return 'held';
    });
    await entered.promise;

    await expect(edge.resolveContextGraphRegistrationBinding(contextGraphId, {
      registrationTimeoutMs: 1_000,
    })).resolves.toMatchObject({ kind: 'registered', onChainId: 9n });
    expect(serializerReleased).toBe(false);

    release.resolve();
    await expect(held).resolves.toBe('held');
  });

  it('closes the shared circuit when registration discovery reaches the pool', async () => {
    // Only move forward, so unrelated agent timers keep a monotonic clock.
    const realNow = Date.now.bind(Date);
    let clockOffsetMs = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs);

    const contextGraphId = `${AUTHOR}/registration-binding-evidence`;
    const expectedNameHash = ethers.keccak256(
      ethers.toUtf8Bytes(contextGraphId),
    ).toLowerCase();
    const snapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(contextGraphId, [AUTHOR], '0'),
      accessPolicy: 0,
    });
    const resolveSnapshots = vi.fn(async () => new Map([[expectedNameHash, snapshot]]));
    const edge = await startAgent({
      name: 'registration-binding-evidence',
      config: {
        chainAdapter: Object.assign(new NoChainAdapter(), {
          contextGraphAuthorityIndexRevisionReader: {
            resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
            readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
            whenIdle: vi.fn(async () => undefined),
          },
        }),
      },
    });
    await openSharedAuthorityCircuit(edge);

    clockOffsetMs = RFC64_CATALOG_AUTHORITY_REFRESH_POLICY_V1.rpcCircuitMaxBackoffMs
      + 60_000;
    expect(edge.readRfc64AuthorityRpcCircuitSnapshotV1()).toMatchObject({
      state: 'half-open',
      consecutiveExhaustions: 1,
    });

    await expect(edge.resolveContextGraphRegistrationBinding(contextGraphId))
      .resolves.toMatchObject({ kind: 'registered', onChainId: 9n });

    // This lane proves provider recovery for every other governed reader too.
    expect(resolveSnapshots).toHaveBeenCalled();
    expect(edge.readRfc64AuthorityRpcCircuitSnapshotV1()).toMatchObject({
      state: 'closed',
      consecutiveExhaustions: 0,
      retryAtMs: null,
    });
  });

  it('still resolves a curator binding while the shared circuit is open', async () => {
    const curatorSnapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(CONTEXT_GRAPH_ID, [AUTHOR], '0'),
      accessPolicy: 0,
    });
    const readAuthority = vi.fn(async () => curatorSnapshot);
    const edge = await startAgent({
      name: 'curator-binding-open-circuit',
      config: {
        chainAdapter: Object.assign(new NoChainAdapter(), {
          getContextGraphAuthoritySnapshot: readAuthority,
        }),
      },
    });
    vi.spyOn(edge, 'getContextGraphOnChainId').mockResolvedValue('9');
    await openSharedAuthorityCircuit(edge);

    // An ordinary governed read is still deferred: the circuit really is open.
    await expect(edge.reconcileRfc64CatalogAccessAuthorityV1(
      `${AUTHOR}/deferred-while-open` as ContextGraphIdV1,
    )).rejects.toSatisfy(isRfc64AuthorityRpcCircuitOpenErrorV1);

    // A repeatable caller — the per-message catalog admission hook — stays
    // governed, so it cannot turn every inbound message into a probe.
    await expect(edge.readRfc64CurrentCuratorAuthorityBindingV1(CONTEXT_GRAPH_ID))
      .rejects.toSatisfy(isRfc64AuthorityRpcCircuitOpenErrorV1);
    expect(readAuthority).not.toHaveBeenCalled();

    // The join-decision caller is admitted: its binding is stamped into a
    // payload the outbox replays verbatim, so it must not be downgraded to
    // "absent" for a whole backoff window. It is one more serialized probe.
    await expect(edge.readRfc64CurrentCuratorAuthorityBindingV1(
      CONTEXT_GRAPH_ID,
      { admitWhileOpen: true },
    )).resolves.toEqual({ agentAddress: AUTHOR, authorityEra: '0' });
    expect(readAuthority).toHaveBeenCalledOnce();

    // Reaching the pool is also what clears the outstanding exhaustion.
    expect(edge.readRfc64AuthorityRpcCircuitSnapshotV1()).toMatchObject({
      state: 'closed',
      consecutiveExhaustions: 0,
    });
  });

  it('closes the shared circuit when a point-read authority lookup reaches the pool', async () => {
    // Only move forward, so unrelated agent timers keep a monotonic clock.
    const realNow = Date.now.bind(Date);
    let clockOffsetMs = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs);

    const readAuthority = vi.fn(async () => Object.freeze({
      ...finalizedAuthoritySnapshot(CONTEXT_GRAPH_ID, [AUTHOR], '0'),
      accessPolicy: 0,
    }));
    const edge = await startAgent({
      name: 'authority-recovery-evidence-point-read',
      config: {
        chainAdapter: Object.assign(new NoChainAdapter(), {
          getContextGraphAuthoritySnapshot: readAuthority,
        }),
      },
    });
    vi.spyOn(edge, 'getContextGraphOnChainId').mockResolvedValue('9');
    await openSharedAuthorityCircuit(edge);

    // Past the retry deadline the circuit is merely eligible to probe: the
    // exhaustion is still outstanding until some read proves recovery.
    clockOffsetMs = RFC64_CATALOG_AUTHORITY_REFRESH_POLICY_V1.rpcCircuitMaxBackoffMs
      + 60_000;
    expect(edge.readRfc64AuthorityRpcCircuitSnapshotV1()).toMatchObject({
      state: 'half-open',
      consecutiveExhaustions: 1,
      retryAtMs: null,
    });

    await expect(edge.reconcileRfc64CatalogAccessAuthorityV1(CONTEXT_GRAPH_ID))
      .resolves.toBeDefined();

    expect(readAuthority).toHaveBeenCalled();
    expect(edge.readRfc64AuthorityRpcCircuitSnapshotV1()).toMatchObject({
      state: 'closed',
      consecutiveExhaustions: 0,
      retryAtMs: null,
    });
  });

  it('uses positive, but not negative, cold name-hash resolution as recovery evidence', async () => {
    const realNow = Date.now.bind(Date);
    let clockOffsetMs = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs);

    const makeEdge = async (name: string, resolved: bigint | null) => {
      let resolutionArmed = false;
      const resolveByNameHash = vi.fn(async () => (resolutionArmed ? resolved : null));
      const readAuthority = vi.fn(async () => Object.freeze({
        ...finalizedAuthoritySnapshot(CONTEXT_GRAPH_ID, [AUTHOR], '0'),
        accessPolicy: 0,
      }));
      const edge = await startAgent({
        name,
        config: {
          chainAdapter: Object.assign(new NoChainAdapter(), {
            resolveContextGraphIdByNameHash: resolveByNameHash,
            getContextGraphAuthoritySnapshot: readAuthority,
          }),
        },
      });
      // Seed the locally-admitted subscription a cold-start reverse lookup
      // operates on without marking the graph as locally created/unregistered;
      // that local-first authority lane intentionally bypasses chain lookup.
      (edge as unknown as {
        subscribedContextGraphs: Map<string, { subscribed: boolean }>;
      }).subscribedContextGraphs.set(CONTEXT_GRAPH_ID, { subscribed: true });
      resolveByNameHash.mockClear();
      readAuthority.mockClear();
      await openSharedAuthorityCircuit(edge);
      resolutionArmed = true;
      return { edge, resolveByNameHash, readAuthority };
    };

    const positive = await makeEdge('authority-recovery-evidence-cold-name-hash', 9n);
    clockOffsetMs = RFC64_CATALOG_AUTHORITY_REFRESH_POLICY_V1.rpcCircuitMaxBackoffMs
      + 60_000;
    await expect(positive.edge.reconcileRfc64CatalogAccessAuthorityV1(CONTEXT_GRAPH_ID))
      .resolves.toBeDefined();
    expect(positive.resolveByNameHash).toHaveBeenCalledOnce();
    expect(positive.readAuthority).toHaveBeenCalled();
    expect(positive.edge.readRfc64AuthorityRpcCircuitSnapshotV1()).toMatchObject({
      state: 'closed',
      consecutiveExhaustions: 0,
    });

    clockOffsetMs = 0;
    const negative = await makeEdge('authority-no-recovery-evidence-cold-name-hash', null);
    clockOffsetMs = RFC64_CATALOG_AUTHORITY_REFRESH_POLICY_V1.rpcCircuitMaxBackoffMs
      + 60_000;
    await expect(negative.edge.reconcileRfc64CatalogAccessAuthorityV1(CONTEXT_GRAPH_ID))
      .rejects.toMatchObject({ code: 'unregistered-owner-unresolved' });
    expect(negative.resolveByNameHash).toHaveBeenCalledOnce();
    expect(negative.readAuthority).not.toHaveBeenCalled();
    expect(negative.edge.readRfc64AuthorityRpcCircuitSnapshotV1()).toMatchObject({
      state: 'half-open',
      consecutiveExhaustions: 1,
    });
  });

  it('closes the shared circuit when an indexed authority projection reaches the pool', async () => {
    const realNow = Date.now.bind(Date);
    let clockOffsetMs = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs);

    const expectedNameHash = ethers.keccak256(
      ethers.toUtf8Bytes(CONTEXT_GRAPH_ID),
    ).toLowerCase();
    const indexedSnapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(CONTEXT_GRAPH_ID, [AUTHOR], '0'),
      accessPolicy: 0,
    });
    const resolveSnapshots = vi.fn(async (
      _nameHashes: readonly string[],
      options: ContextGraphAuthorityReadOptions = {},
    ) => {
      options.onContextGraphAuthorityProjectionServed?.({
        source: 'scan',
        ageMs: 0,
      });
      return new Map([[expectedNameHash, indexedSnapshot]]);
    });
    const pointAuthorityRead = vi.fn(async () => {
      throw new Error('an indexed projection must not reopen a point read');
    });
    const edge = await startAgent({
      name: 'authority-recovery-evidence-indexed',
      config: {
        chainAdapter: Object.assign(new NoChainAdapter(), {
          getContextGraphAuthoritySnapshot: pointAuthorityRead,
          contextGraphAuthorityIndexRevisionReader: {
            resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
            readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
            whenIdle: vi.fn(async () => undefined),
          },
        }),
      },
    });
    await openSharedAuthorityCircuit(edge);

    clockOffsetMs = RFC64_CATALOG_AUTHORITY_REFRESH_POLICY_V1.rpcCircuitMaxBackoffMs
      + 60_000;
    expect(edge.readRfc64AuthorityRpcCircuitSnapshotV1()).toMatchObject({
      state: 'half-open',
      consecutiveExhaustions: 1,
    });

    await expect(edge.reconcileRfc64CatalogAccessAuthorityV1(CONTEXT_GRAPH_ID))
      .resolves.toBeDefined();

    expect(resolveSnapshots).toHaveBeenCalled();
    expect(pointAuthorityRead).not.toHaveBeenCalled();
    expect(edge.readRfc64AuthorityRpcCircuitSnapshotV1()).toMatchObject({
      state: 'closed',
      consecutiveExhaustions: 0,
    });
  });

  it('keeps the shared circuit half-open when an indexed read uses stale cache', async () => {
    const realNow = Date.now.bind(Date);
    let clockOffsetMs = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + clockOffsetMs);

    const expectedNameHash = ethers.keccak256(
      ethers.toUtf8Bytes(CONTEXT_GRAPH_ID),
    ).toLowerCase();
    const indexedSnapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(CONTEXT_GRAPH_ID, [AUTHOR], '0'),
      accessPolicy: 0,
    });
    const resolveSnapshots = vi.fn(async (
      _nameHashes: readonly string[],
      options: ContextGraphAuthorityReadOptions = {},
    ) => {
      options.onContextGraphAuthorityProjectionServed?.({
        source: 'stale-cache',
        ageMs: 18_000,
      });
      return new Map([[expectedNameHash, indexedSnapshot]]);
    });
    const pointAuthorityRead = vi.fn(async () => {
      throw new Error('a stale indexed projection must not reopen a point read');
    });
    const edge = await startAgent({
      name: 'authority-stale-cache-evidence-indexed',
      config: {
        chainAdapter: Object.assign(new NoChainAdapter(), {
          getContextGraphAuthoritySnapshot: pointAuthorityRead,
          contextGraphAuthorityIndexRevisionReader: {
            resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
            readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
            whenIdle: vi.fn(async () => undefined),
          },
        }),
      },
    });
    await openSharedAuthorityCircuit(edge);

    clockOffsetMs = RFC64_CATALOG_AUTHORITY_REFRESH_POLICY_V1.rpcCircuitMaxBackoffMs
      + 60_000;
    await expect(edge.reconcileRfc64CatalogAccessAuthorityV1(CONTEXT_GRAPH_ID))
      .resolves.toBeDefined();

    expect(resolveSnapshots).toHaveBeenCalled();
    expect(pointAuthorityRead).not.toHaveBeenCalled();
    expect(edge.readRfc64AuthorityRpcCircuitSnapshotV1()).toMatchObject({
      state: 'half-open',
      consecutiveExhaustions: 1,
    });
  });

  it('rejects a curator binding returned for a different registered Context Graph ID', async () => {
    const mismatchedSnapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(CONTEXT_GRAPH_ID, [AUTHOR], '0'),
      contextGraphId: '10',
    });
    const edge = await startAgent({
      name: 'registered-curator-binding-mismatch',
      config: { chainAdapter: chainWithFinalizedAuthority(mismatchedSnapshot) },
    });
    vi.spyOn(edge, 'getContextGraphOnChainId').mockResolvedValue('9');

    await expect(edge.readRfc64CurrentCuratorAuthorityBindingV1(CONTEXT_GRAPH_ID))
      .rejects.toThrow(/does not match the requested ID/u);
  });

  it('derives clean-config responsibility from normal create and unsubscribe', async () => {
    const edge = await startAgent({ name: 'default-responsibility' });
    const requestReplays = vi.spyOn(
      edge,
      'requestRfc64CatalogHeadReplaysFromConnectedPeersV1',
    ).mockResolvedValue(Object.freeze({ requested: 0, failed: 0 }));

    await edge.createContextGraph({
      id: CONTEXT_GRAPH_ID,
      name: 'Default RFC-64 responsibility',
      callerAgentAddress: AUTHOR,
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();

    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual([{
      contextGraphId: CONTEXT_GRAPH_ID,
      responsible: true,
      responsibilityReason: 'edge-subscription',
      active: true,
      mode: 'catalog',
      selectionSource: 'default',
    }]);
    expect(edge.resolveRfc64CatalogReceiverAuthorityV1(CONTEXT_GRAPH_ID)).toMatchObject({
      eligible: true,
      active: true,
      mode: 'catalog',
      legacySyncAllowed: false,
      track2Enabled: true,
      reconciliationLane: 'catalog-apply',
    });
    expect(edge.getSyncContextGraphIds()).not.toContain(CONTEXT_GRAPH_ID);
    requestReplays.mockClear();
    expect(await edge.reconcileRfc64CatalogAccessAuthorityV1(CONTEXT_GRAPH_ID))
      .toMatchObject({ source: 'owner-signed-unregistered' });
    expect(requestReplays).toHaveBeenCalledOnce();
    expect(requestReplays).toHaveBeenCalledWith(
      CONTEXT_GRAPH_ID,
      expect.any(AbortSignal),
    );

    edge.unsubscribeFromContextGraph(CONTEXT_GRAPH_ID);
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual([]);
    expect(edge.resolveRfc64CatalogReceiverAuthorityV1(CONTEXT_GRAPH_ID)).toMatchObject({
      active: false,
      legacySyncAllowed: false,
      track2Enabled: false,
      reconciliationLane: 'disabled',
    });
  });

  it('keeps an unlisted lifecycle responsibility legacy while one canary runs Track-2', async () => {
    const unlistedContextGraphId = `${AUTHOR}/bounded-default-unlisted` as ContextGraphIdV1;
    const edge = await startAgent({
      name: 'bounded-default-responsibility',
      config: {
        rfc64CatalogActivation: {
          rollout: {
            defaultMode: 'legacy',
            contextGraphModes: { [CONTEXT_GRAPH_ID]: 'shadow' },
          },
        },
      },
    });

    expect((edge as any).config.rfc64CatalogExecutionPlan).toMatchObject({
      responsibilityDefaultMode: 'legacy',
      contextGraphModes: { [CONTEXT_GRAPH_ID]: 'shadow' },
      track2ContextGraphs: [CONTEXT_GRAPH_ID],
    });
    expect(edge.rfc64PublicCatalogStatsV1()).toMatchObject({ started: true });

    await edge.createContextGraph({
      id: CONTEXT_GRAPH_ID,
      name: 'Bounded RFC-64 canary',
      callerAgentAddress: AUTHOR,
    });
    await edge.createContextGraph({
      id: unlistedContextGraphId,
      name: 'Bounded RFC-64 unlisted control',
      callerAgentAddress: AUTHOR,
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();

    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        contextGraphId: CONTEXT_GRAPH_ID,
        active: true,
        mode: 'shadow',
        selectionSource: 'operator-override',
      }),
      expect.objectContaining({
        contextGraphId: unlistedContextGraphId,
        active: true,
        mode: 'legacy',
        selectionSource: 'operator-override',
      }),
    ]));
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toHaveLength(2);
    expect(edge.resolveRfc64CatalogReceiverAuthorityV1(CONTEXT_GRAPH_ID)).toMatchObject({
      mode: 'shadow',
      legacySyncAllowed: true,
      track2Enabled: true,
      reconciliationLane: 'shadow-stage',
    });
    expect(edge.resolveRfc64CatalogReceiverAuthorityV1(unlistedContextGraphId)).toMatchObject({
      mode: 'legacy',
      legacySyncAllowed: true,
      track2Enabled: false,
      reconciliationLane: 'legacy',
    });
    const shadowStatus = edge.readRfc64CatalogShadowExecutionStatusV1();
    expect(shadowStatus).toMatchObject({ contextGraphCount: 1 });
    expect(JSON.stringify(shadowStatus)).not.toContain(CONTEXT_GRAPH_ID);
    expect(JSON.stringify(shadowStatus)).not.toContain(unlistedContextGraphId);
  });

  it('reports a lifecycle responsibility inherited from a shadow default', async () => {
    const contextGraphId = `${AUTHOR}/default-shadow-responsibility` as ContextGraphIdV1;
    const edge = await startAgent({
      name: 'default-shadow-responsibility',
      config: {
        rfc64CatalogActivation: { rollout: { defaultMode: 'shadow' } },
      },
    });
    expect((edge as any).config.rfc64CatalogExecutionPlan.selectedAuthority).toEqual({});

    await edge.createContextGraph({
      id: contextGraphId,
      name: 'Default shadow responsibility',
      callerAgentAddress: AUTHOR,
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();

    expect(edge.readRfc64CatalogResponsibilitiesV1()).toContainEqual(
      expect.objectContaining({ contextGraphId, mode: 'shadow' }),
    );
    const status = edge.readRfc64CatalogShadowExecutionStatusV1();
    expect(status).toMatchObject({ contextGraphCount: 1 });
    expect(JSON.stringify(status)).not.toContain(contextGraphId);
  });

  async function prepareAuthorityRefreshLifecycle(
    readRevisions?: (
      contextGraphIds: readonly string[],
      options?: ContextGraphAuthorityReadOptions,
    ) => Promise<ReadonlyMap<string, string>>,
    whenRevisionReadsIdle: () => Promise<void> = async () => undefined,
  ) {
    const legacyContextGraphId = `${AUTHOR}/authority-refresh-legacy` as ContextGraphIdV1;
    const inactiveContextGraphId = `${AUTHOR}/authority-refresh-inactive` as ContextGraphIdV1;
    const authoritySnapshot = finalizedAuthoritySnapshot(CONTEXT_GRAPH_ID, [AUTHOR], '0');
    const chainAdapter = chainWithFinalizedAuthority(authoritySnapshot);
    if (readRevisions !== undefined) {
      Object.assign(chainAdapter, {
        contextGraphAuthorityIndexRevisionReader: {
          whenIdle: vi.fn(whenRevisionReadsIdle),
          readContextGraphAuthorityIndexRevisions: readRevisions,
        },
      });
    }
    const edge = await startAgent({
      name: 'authority-refresh-lifecycle',
      config: {
        ...custodialAuthorConfig(chainAdapter),
        rfc64CatalogActivation: {
          deploymentProfile: DEPLOYMENT,
          rollout: { contextGraphModes: { [legacyContextGraphId]: 'legacy' } },
        },
      },
    });
    const runtime = (edge as unknown as {
      rfc64CatalogRuntimeV1: Rfc64CatalogRuntimeV1;
    }).rfc64CatalogRuntimeV1;
    await edge.createContextGraph({
      id: CONTEXT_GRAPH_ID,
      name: 'Authority refresh timer lifecycle',
      callerAgentAddress: AUTHOR,
    });
    await edge.createContextGraph({
      id: legacyContextGraphId,
      name: 'Authority refresh legacy exclusion',
      callerAgentAddress: AUTHOR,
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    const responsibilities = edge.readRfc64CatalogResponsibilitiesV1();
    expect(responsibilities).toEqual(expect.arrayContaining([
      expect.objectContaining({ contextGraphId: CONTEXT_GRAPH_ID, active: true, mode: 'catalog' }),
      expect.objectContaining({
        contextGraphId: legacyContextGraphId,
        active: true,
        mode: 'legacy',
      }),
    ]));
    await runtime.close();
    vi.spyOn(edge, 'readRfc64CatalogResponsibilitiesV1').mockReturnValue(Object.freeze([
      ...responsibilities,
      Object.freeze({
        contextGraphId: inactiveContextGraphId,
        responsible: true,
        responsibilityReason: 'edge-subscription' as const,
        active: false,
        mode: 'catalog' as const,
        selectionSource: 'kill-switch' as const,
      }),
    ]));
    return { authoritySnapshot, chainAdapter, edge, runtime };
  }

  it('retries superseded runtime refreshes and suppresses committed unchanged revisions', async () => {
    const revision = `0x${'ab'.repeat(32)}`;
    let holdNextRevisionRead = false;
    let markRevisionReadStarted!: () => void;
    let releaseRevisionRead!: () => void;
    const revisionReadStarted = new Promise<void>((resolve) => {
      markRevisionReadStarted = resolve;
    });
    const revisionReadGate = new Promise<void>((resolve) => {
      releaseRevisionRead = resolve;
    });
    const readRevisions = vi.fn(async () => {
      if (holdNextRevisionRead) {
        holdNextRevisionRead = false;
        markRevisionReadStarted();
        await revisionReadGate;
      }
      return new Map([['9', revision]]);
    });
    const { authoritySnapshot, edge, runtime } =
      await prepareAuthorityRefreshLifecycle(readRevisions);
    const subscription = edge.getSubscribedContextGraphs().get(CONTEXT_GRAPH_ID);
    expect(subscription).toBeDefined();
    // This test owns the refresh runtime directly after its lifecycle was
    // closed above. Seed its durable target without scheduling the separate
    // responsibility owner against that intentionally closed coordinator.
    (edge as any).contextGraphBindingState.bindAuthoritative(
      CONTEXT_GRAPH_ID,
      subscription,
      '9',
    );
    const reconcile = vi.spyOn(edge, 'reconcileRfc64CatalogAccessAuthorityV1')
      .mockResolvedValueOnce(null)
      .mockResolvedValue(authoritySnapshot as never);
    vi.useFakeTimers();
    try {
      holdNextRevisionRead = true;
      runtime.start(createOperationContext('system'));
      await revisionReadStarted;
      // Make the coalesced selection change explicit while the first selector
      // is physically in flight; relying on unrelated responsibility-owner
      // microtask ordering made this assertion scheduler-dependent.
      (edge as any).rfc64PublicCatalogOwnerV1.requestAuthorityRefresh();
      releaseRevisionRead();
      await runtime.whenIdle();
      // Runtime startup coalesces one responsibility update behind its initial
      // pass. The first result is superseded; the follow-up must therefore run
      // and commit instead of accepting the unchanged revision prematurely.
      expect(reconcile).toHaveBeenCalledTimes(2);
      expect(reconcile).toHaveBeenCalledWith(
        CONTEXT_GRAPH_ID,
        expect.any(AbortSignal),
        { kind: 'auto' },
      );

      await vi.advanceTimersByTimeAsync(
        RFC64_CATALOG_AUTHORITY_REFRESH_POLICY_V1.intervalMs,
      );
      await runtime.whenIdle();
      expect(reconcile).toHaveBeenCalledTimes(2);
      expect(reconcile).toHaveBeenCalledWith(
        CONTEXT_GRAPH_ID,
        expect.any(AbortSignal),
        { kind: 'auto' },
      );
      await vi.advanceTimersByTimeAsync(
        RFC64_CATALOG_AUTHORITY_REFRESH_POLICY_V1.intervalMs,
      );
      await runtime.whenIdle();
      // The fourth pass is the configured safety revalidation. It refreshes
      // unchanged authority before the four-interval freshness deadline.
      expect(reconcile).toHaveBeenCalledTimes(3);
      expect(readRevisions).toHaveBeenCalledTimes(4);
      await runtime.close();
      reconcile.mockClear();
      await vi.advanceTimersByTimeAsync(
        RFC64_CATALOG_AUTHORITY_REFRESH_POLICY_V1.intervalMs,
      );
      expect(reconcile).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
      vi.useRealTimers();
    }
  });

  it('keeps manifest-backed authority out of release-native runtime reconciliation', async () => {
    const edge = await startAgent({
      name: 'authority-refresh-manifest-bypass',
      activation: activation('catalog'),
      config: { nodeRole: 'core', syncContextGraphs: [] },
    });
    const runtime = (edge as unknown as {
      rfc64CatalogRuntimeV1: Rfc64CatalogRuntimeV1;
    }).rfc64CatalogRuntimeV1;
    expect((edge as any).config.rfc64CatalogExecutionPlan
      .selectedAuthority[CONTEXT_GRAPH_ID]).toBeDefined();
    await runtime.close();
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue('public');
    (edge as any).setContextGraphSubscription(CONTEXT_GRAPH_ID, {
      syncMode: 'always-on',
      subscribed: false,
      synced: false,
      coreHosted: true,
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual([
      expect.objectContaining({
        contextGraphId: CONTEXT_GRAPH_ID,
        responsible: true,
        responsibilityReason: 'core-public',
      }),
    ]);
    const reconcile = vi.spyOn(edge, 'reconcileRfc64CatalogAccessAuthorityV1');
    vi.useFakeTimers();
    try {
      runtime.start(createOperationContext('system'));
      await runtime.whenIdle();
      expect(reconcile).not.toHaveBeenCalled();
    } finally {
      await runtime.close();
      vi.useRealTimers();
    }
  });

  it('waits for a stalled authority read during public agent shutdown', async () => {
    const { authoritySnapshot, chainAdapter, edge, runtime } =
      await prepareAuthorityRefreshLifecycle();
    let releaseAuthorityRead = () => undefined;
    let stopping: Promise<void> | undefined;
    try {
      const subscription = edge.getSubscribedContextGraphs().get(CONTEXT_GRAPH_ID);
      expect(subscription).toBeDefined();
      (edge as any).bindSubscriptionOnChainId(CONTEXT_GRAPH_ID, subscription, '9');
      let markAuthorityReadStarted!: () => void;
      const authorityReadStarted = new Promise<void>((resolve) => {
        markAuthorityReadStarted = resolve;
      });
      const authorityReadGate = new Promise<void>((resolve) => {
        releaseAuthorityRead = resolve;
      });
      vi.mocked(chainAdapter.getContextGraphAuthoritySnapshot!)
        .mockImplementation(async () => {
          markAuthorityReadStarted();
          await authorityReadGate;
          return authoritySnapshot;
        });

      runtime.start(createOperationContext('system'));
      await authorityReadStarted;
      let idleSettled = false;
      const idle = edge.whenRfc64CatalogSupervisorsIdleV1()
        .then(() => { idleSettled = true; });
      let stopSettled = false;
      stopping = edge.stop().then(() => { stopSettled = true; });
      await Promise.resolve();
      expect(idleSettled).toBe(false);
      expect(stopSettled).toBe(false);

      releaseAuthorityRead();
      await Promise.all([stopping, idle]);
      expect(stopSettled).toBe(true);
      expect(idleSettled).toBe(true);
    } finally {
      releaseAuthorityRead();
      await stopping?.catch(() => undefined);
    }
  });

  it('drains a detached authority-index revision scan during public agent shutdown', async () => {
    let blockRevisionRead = false;
    let markRevisionReadStarted!: () => void;
    let releasePhysicalRead = () => undefined;
    const revisionReadStarted = new Promise<void>((resolve) => {
      markRevisionReadStarted = resolve;
    });
    const physicalRead = new Promise<void>((resolve) => {
      releasePhysicalRead = resolve;
    });
    const readRevisions = vi.fn(async (
      _contextGraphIds: readonly string[],
      options?: { signal?: AbortSignal },
    ): Promise<ReadonlyMap<string, string>> => {
      if (!blockRevisionRead) return new Map();
      markRevisionReadStarted();
      return new Promise((_, reject) => {
        const signal = options?.signal;
        if (signal === undefined) throw new Error('revision read signal is missing');
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    });
    const whenRevisionReadsIdle = vi.fn(async () => {
      if (blockRevisionRead) await physicalRead;
    });
    const { edge, runtime } = await prepareAuthorityRefreshLifecycle(
      readRevisions,
      whenRevisionReadsIdle,
    );

    const subscription = edge.getSubscribedContextGraphs().get(CONTEXT_GRAPH_ID);
    expect(subscription).toBeDefined();
    (edge as any).bindSubscriptionOnChainId(CONTEXT_GRAPH_ID, subscription, '9');
    blockRevisionRead = true;
    let stopping: Promise<void> | undefined;
    try {
      runtime.start(createOperationContext('system'));
      await revisionReadStarted;
      let stopSettled = false;
      stopping = edge.stop().then(() => { stopSettled = true; });
      await Promise.resolve();
      expect(stopSettled).toBe(false);
      expect(whenRevisionReadsIdle).toHaveBeenCalled();

      releasePhysicalRead();
      await stopping;
      expect(stopSettled).toBe(true);
    } finally {
      releasePhysicalRead();
      await stopping?.catch(() => undefined);
    }
  });

  it('keeps a durable create successful when post-commit responsibility resolution transiently fails', async () => {
    const contextGraphId = `${AUTHOR}/post-commit-responsibility-failure` as ContextGraphIdV1;
    const edge = await startAgent({ name: 'post-commit-responsibility-failure' });
    const store = (edge as unknown as { store: OxigraphStore }).store;
    const flush = vi.spyOn(store, 'flush');
    const readPolicy = edge.getExplicitAccessPolicy.bind(edge);
    let failNextPolicyRead = false;
    let observedPostCommitFailure = false;
    vi.spyOn((edge as any).gossip, 'publish').mockImplementation(async () => {
      // Public definition gossip is the last awaited step before the explicit
      // post-commit responsibility reconciliation. Arm only that policy read;
      // earlier subscription-owned attempts remain real and cannot consume it.
      failNextPolicyRead = true;
    });
    const policyRead = vi.spyOn(edge, 'getExplicitAccessPolicy')
      .mockImplementation(async (id) => {
        if (failNextPolicyRead) {
          failNextPolicyRead = false;
          observedPostCommitFailure = true;
          throw new Error('policy store temporarily unavailable');
        }
        return readPolicy(id);
      });

    await expect(edge.createContextGraph({
      id: contextGraphId,
      name: 'Post-commit responsibility failure',
    })).resolves.toBeUndefined();

    expect(flush).toHaveBeenCalledOnce();
    await expect(edge.contextGraphExists(contextGraphId)).resolves.toBe(true);
    expect(observedPostCommitFailure).toBe(true);
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    expect(policyRead).toHaveBeenCalledTimes(2);
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toContainEqual(
      expect.objectContaining({
        contextGraphId,
        responsibilityReason: 'edge-subscription',
        active: true,
        mode: 'catalog',
      }),
    );

    // No trusted owner was supplied, so the retry may recover responsibility
    // selection but authority remains visibly blocked and the receiver stays
    // fail-closed until a later authoritative lifecycle update.
    await expect(edge.readRfc64CatalogOperationalStatusV1()).resolves.toContainEqual(
      expect.objectContaining({
        contextGraphId,
        phase: 'blocked',
        authorityState: 'blocked',
        stableReason: 'unregistered-owner-unresolved',
        legacySyncAllowed: false,
      }),
    );
    expect(edge.resolveRfc64CatalogReceiverAuthorityV1(contextGraphId)).toMatchObject({
      active: false,
      legacySyncAllowed: false,
      reconciliationLane: 'disabled',
    });
  });

  it('reconciles default responsibility when a live subscription is bound late', async () => {
    const contextGraphId = `${AUTHOR}/late-verified-binding`;
    const edge = await startAgent({ name: 'late-verified-binding' });
    const requestReplays = vi.spyOn(
      edge,
      'requestRfc64CatalogHeadReplaysFromConnectedPeersV1',
    ).mockResolvedValue(Object.freeze({ requested: 0, failed: 0 }));
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);
    vi.spyOn(edge, 'getContextGraphOnChainPolicy').mockResolvedValue({
      accessPolicy: 0,
      publishPolicy: 0,
    });

    edge.subscribeToContextGraph(contextGraphId);
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual([]);

    const subscription = edge.getSubscribedContextGraphs().get(contextGraphId);
    expect(subscription).toBeDefined();
    (edge as any).bindSubscriptionOnChainId(contextGraphId, subscription, '3');
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();

    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual([
      expect.objectContaining({
        contextGraphId,
        responsibilityReason: 'edge-subscription',
        mode: 'catalog',
        selectionSource: 'default',
      }),
    ]);
    expect(requestReplays).toHaveBeenCalledWith(contextGraphId);
  });

  it('coalesces many scheduled responsibility notifications into one finalized batch', async () => {
    const targets = Array.from({ length: 12 }, (_, index) => {
      const contextGraphId = `${AUTHOR}/scheduled-responsibility-${index}`;
      return Object.freeze({
        contextGraphId,
        onChainId: String(index + 9),
        nameHash: ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase(),
      });
    });
    const missing = targets.at(-1)!;
    const privateTarget = targets.at(-2)!;
    const inactiveTarget = targets.at(-3)!;
    const explicitPolicyTarget = targets.at(-4)!;
    const conflictingBindingTarget = targets.at(-5)!;
    const nameMismatchTarget = targets.at(-6)!;
    const idMismatchTarget = targets.at(-7)!;
    const snapshotsByNameHash = new Map(targets.slice(0, -1).map((target) => [
      target.nameHash,
      Object.freeze({
        ...finalizedAuthoritySnapshot(target.contextGraphId, [], '0'),
        contextGraphId: target === idMismatchTarget
          ? `0${target.onChainId}`
          : target.onChainId,
        active: target !== inactiveTarget,
        accessPolicy: target === privateTarget ? 1 : 0,
        nameHash: target === nameMismatchTarget ? `0x${'55'.repeat(32)}` : target.nameHash,
      }),
    ]));
    const resolveSnapshots = vi.fn(async (nameHashes: readonly string[]) => new Map(
      nameHashes.flatMap((nameHash) => {
        const snapshot = snapshotsByNameHash.get(nameHash);
        return snapshot === undefined ? [] : [[nameHash, snapshot] as const];
      }),
    ));
    const snapshotsByOnChainId = new Map(
      [...snapshotsByNameHash.values()].map((snapshot) => [
        BigInt(snapshot.contextGraphId).toString(10),
        snapshot,
      ] as const),
    );
    const readSnapshots = vi.fn(async (onChainIds: readonly string[]) => new Map(
      onChainIds.flatMap((onChainId) => {
        const snapshot = snapshotsByOnChainId.get(onChainId);
        return snapshot === undefined ? [] : [[onChainId, snapshot] as const];
      }),
    ));
    const scalarNameResolution = vi.fn(async () => {
      throw new Error('scheduled responsibility must not fan out scalar name resolution');
    });
    const scalarSnapshot = vi.fn(async () => {
      throw new Error('scheduled responsibility must not fan out scalar snapshots');
    });
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      resolveContextGraphIdByNameHash: scalarNameResolution,
      getContextGraphAuthoritySnapshot: scalarSnapshot,
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-responsibility-batch',
      config: { chainAdapter },
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    resolveSnapshots.mockClear();
    readSnapshots.mockClear();
    const requestAuthorityRefresh = vi.spyOn(
      (edge as any).rfc64PublicCatalogOwnerV1,
      'requestAuthorityRefresh',
    ).mockImplementation(() => undefined);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockImplementation(async (contextGraphId) => (
      contextGraphId === explicitPolicyTarget.contextGraphId ? 'public' : null
    ));
    const legacyPolicy = vi.spyOn(edge, 'getContextGraphOnChainPolicy')
      .mockRejectedValue(new Error('finalized responsibility must not use current policy'));
    const privateMembership = vi.spyOn(edge, 'hasRfc64VerifiedPrivateMembershipV1')
      .mockResolvedValue(false);

    for (const target of targets) edge.subscribeToContextGraph(target.contextGraphId);
    const conflictingSubscription = edge.getSubscribedContextGraphs()
      .get(conflictingBindingTarget.contextGraphId);
    expect(conflictingSubscription).toBeDefined();
    (edge as any).bindSubscriptionOnChainId(
      conflictingBindingTarget.contextGraphId,
      conflictingSubscription,
      '999',
    );
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();

    expect(resolveSnapshots).toHaveBeenCalledOnce();
    expect(new Set(resolveSnapshots.mock.calls[0]![0])).toEqual(
      new Set(targets
        .filter((target) => target !== conflictingBindingTarget)
        .map(({ nameHash }) => nameHash)),
    );
    expect(readSnapshots).toHaveBeenCalledTimes(2);
    expect(new Set(readSnapshots.mock.calls[0]![0])).toEqual(
      new Set(['999']),
    );
    expect(new Set(readSnapshots.mock.calls[1]![0])).toEqual(
      new Set(targets
        .filter((target) => ![
          missing,
          conflictingBindingTarget,
          nameMismatchTarget,
          idMismatchTarget,
        ].includes(target))
        .map(({ onChainId }) => onChainId)),
    );
    expect(privateMembership).toHaveBeenCalledWith(privateTarget.contextGraphId);
    expect(privateMembership).not.toHaveBeenCalledWith(missing.contextGraphId);
    expect(edge.readRfc64CatalogResponsibilitiesV1().map(({ contextGraphId }) => (
      contextGraphId
    )).sort()).toEqual(targets
      .filter((target) => target !== missing
        && target !== privateTarget
        && target !== inactiveTarget
        && target !== conflictingBindingTarget
        && target !== nameMismatchTarget
        && target !== idMismatchTarget)
      .map(({ contextGraphId }) => contextGraphId)
      .sort());
    expect(scalarNameResolution).not.toHaveBeenCalled();
    expect(scalarSnapshot).not.toHaveBeenCalled();
    expect(legacyPolicy).not.toHaveBeenCalled();
    expect(requestAuthorityRefresh).toHaveBeenCalled();
    for (const target of targets.filter((candidate) => ![
      missing,
      conflictingBindingTarget,
      nameMismatchTarget,
      idMismatchTarget,
    ].includes(candidate))) {
      expect(edge.getSubscribedContextGraphs().get(target.contextGraphId)).toMatchObject({
        onChainId: target.onChainId,
        onChainHash: target.nameHash,
      });
    }
    expect(edge.getSubscribedContextGraphs().get(conflictingBindingTarget.contextGraphId))
      .toMatchObject({ onChainId: '999' });
    for (const target of [missing, nameMismatchTarget, idMismatchTarget]) {
      expect(edge.getSubscribedContextGraphs().get(target.contextGraphId)?.onChainId)
        .toBeUndefined();
    }
  });

  it('defers an asynchronously produced thousand-target inventory into one batch', async () => {
    const contextGraphIds = Array.from(
      { length: 1_000 },
      (_, index) => `${AUTHOR}/scheduled-inventory-${index}`,
    );
    const expectedNameHashes = contextGraphIds.map((contextGraphId) => (
      ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase()
    ));
    const resolveSnapshots = vi.fn(async () => new Map());
    const readSnapshots = vi.fn(async () => new Map());
    const scalarNameResolution = vi.fn(async () => {
      throw new Error('large scheduled inventory must not use scalar resolution');
    });
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      resolveContextGraphIdByNameHash: scalarNameResolution,
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-responsibility-large-inventory',
      config: { chainAdapter },
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    resolveSnapshots.mockClear();
    readSnapshots.mockClear();

    const release = edge.beginRfc64ScheduledCatalogResponsibilityBatchV1();
    try {
      for (let index = 0; index < contextGraphIds.length; index++) {
        (edge as any).setContextGraphSubscription(contextGraphIds[index]!, {
          subscribed: true,
          synced: false,
          coreHosted: false,
        }, { persist: false });
        if ((index + 1) % 25 === 0) await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
      expect(resolveSnapshots).not.toHaveBeenCalled();
    } finally {
      release();
    }
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();

    expect(resolveSnapshots).toHaveBeenCalledOnce();
    expect(new Set(resolveSnapshots.mock.calls[0]![0])).toEqual(
      new Set(expectedNameHashes),
    );
    expect(readSnapshots).not.toHaveBeenCalled();
    expect(scalarNameResolution).not.toHaveBeenCalled();
  });

  it('holds delayed store discovery auto-subscriptions in one responsibility batch', async () => {
    const contextGraphIds = Array.from(
      { length: 64 },
      (_, index) => `${AUTHOR}/delayed-store-discovery-${index}`,
    );
    const expectedNameHashes = contextGraphIds.map((contextGraphId) => (
      ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase()
    ));
    const snapshotsByNameHash = new Map(expectedNameHashes.map((nameHash, index) => [
      nameHash,
      Object.freeze({
        ...finalizedAuthoritySnapshot(contextGraphIds[index]!, [], '0'),
        contextGraphId: String(index + 200),
        accessPolicy: 0,
        nameHash,
      }),
    ]));
    const resolveSnapshots = vi.fn(async (nameHashes: readonly string[]) => new Map(
      nameHashes.map((nameHash) => [nameHash, snapshotsByNameHash.get(nameHash)!]),
    ));
    const snapshotsByOnChainId = new Map(
      [...snapshotsByNameHash.values()].map((snapshot) => [
        snapshot.contextGraphId,
        snapshot,
      ] as const),
    );
    const readSnapshots = vi.fn(async (onChainIds: readonly string[]) => new Map(
      onChainIds.map((onChainId) => [onChainId, snapshotsByOnChainId.get(onChainId)!]),
    ));
    const scalarNameResolution = vi.fn(async () => {
      throw new Error('store discovery responsibility must not use scalar resolution');
    });
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      resolveContextGraphIdByNameHash: scalarNameResolution,
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const core = await startAgent({
      name: 'scheduled-responsibility-store-discovery',
      config: { chainAdapter, nodeRole: 'core' },
    });
    await core.whenRfc64CatalogResponsibilitiesIdleV1();
    resolveSnapshots.mockClear();
    readSnapshots.mockClear();
    vi.spyOn((core as any).rfc64PublicCatalogOwnerV1, 'requestAuthorityRefresh')
      .mockImplementation(() => undefined);
    vi.spyOn(core, 'getExplicitAccessPolicy').mockResolvedValue(null);
    vi.spyOn(core, 'isPrivateContextGraph').mockImplementation(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
      return false;
    });
    await core.store.insert(contextGraphIds.map((contextGraphId) => ({
      subject: contextGraphDataGraphUri(contextGraphId),
      predicate: DKG_ONTOLOGY.RDF_TYPE,
      object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH,
      graph: contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY),
    })));

    await expect(core.discoverContextGraphsFromStore()).resolves.toBe(64);
    await core.whenRfc64CatalogResponsibilitiesIdleV1();

    expect(resolveSnapshots).toHaveBeenCalledOnce();
    expect(new Set(resolveSnapshots.mock.calls[0]![0])).toEqual(
      new Set(expectedNameHashes),
    );
    expect(readSnapshots).toHaveBeenCalledOnce();
    expect(new Set(readSnapshots.mock.calls[0]![0]))
      .toEqual(new Set(snapshotsByOnChainId.keys()));
    expect(scalarNameResolution).not.toHaveBeenCalled();
    for (const contextGraphId of contextGraphIds) {
      expect(core.getSubscribedContextGraphs().get(contextGraphId)).toMatchObject({
        subscribed: true,
        onChainHash: ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase(),
      });
    }
  });

  it('retries a failed scheduled batch without partial responsibility commits', async () => {
    const contextGraphId = `${AUTHOR}/scheduled-batch-retry`;
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase();
    const snapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(contextGraphId, [], '0'),
      contextGraphId: '91',
      accessPolicy: 0,
      nameHash,
    });
    let failNext = false;
    const resolveSnapshots = vi.fn(async (nameHashes: readonly string[]) => {
      if (failNext) {
        failNext = false;
        throw new Error('temporary finalized index outage');
      }
      return new Map(nameHashes.includes(nameHash) ? [[nameHash, snapshot]] : []);
    });
    const readSnapshots = vi.fn(async (onChainIds: readonly string[]) => new Map(
      onChainIds.includes('91') ? [['91', snapshot]] : [],
    ));
    const scalarNameResolution = vi.fn(async () => {
      throw new Error('scheduled batch retry must not fan out scalar resolution');
    });
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      resolveContextGraphIdByNameHash: scalarNameResolution,
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-responsibility-retry',
      config: { chainAdapter },
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    resolveSnapshots.mockClear();
    readSnapshots.mockClear();
    vi.spyOn((edge as any).rfc64PublicCatalogOwnerV1, 'requestAuthorityRefresh')
      .mockImplementation(() => undefined);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);

    vi.useFakeTimers();
    try {
      failNext = true;
      edge.subscribeToContextGraph(contextGraphId);
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(100);
      expect(resolveSnapshots).toHaveBeenCalledOnce();
      expect(edge.readRfc64CatalogResponsibilitiesV1()).not.toContainEqual(
        expect.objectContaining({ contextGraphId }),
      );

      await vi.advanceTimersByTimeAsync(30_100);
      await edge.whenRfc64CatalogResponsibilitiesIdleV1();
      expect(resolveSnapshots).toHaveBeenCalledTimes(2);
      expect(readSnapshots).toHaveBeenCalledOnce();
      expect(readSnapshots.mock.calls.map(([onChainIds]) => onChainIds)).toEqual([
        ['91'],
      ]);
      expect(edge.readRfc64CatalogResponsibilitiesV1()).toContainEqual(
        expect.objectContaining({ contextGraphId, responsibilityReason: 'edge-subscription' }),
      );
      expect(edge.getSubscribedContextGraphs().get(contextGraphId)).toMatchObject({
        onChainId: '91',
        onChainHash: nameHash,
      });
      expect(scalarNameResolution).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a fresh registered Edge subscription until its authority reaches the finalized index', async () => {
    const contextGraphId = `${AUTHOR}/scheduled-finality-lag`;
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase();
    const snapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(contextGraphId, [], '0'),
      contextGraphId: '98',
      accessPolicy: 0,
      nameHash,
    });
    let finalized = false;
    const readSnapshots = vi.fn(async (onChainIds: readonly string[]) => new Map(
      finalized && onChainIds.includes('98') ? [['98', snapshot]] : [],
    ));
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-finality-lag',
      config: { chainAdapter },
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    readSnapshots.mockClear();
    vi.spyOn((edge as any).rfc64PublicCatalogOwnerV1, 'requestAuthorityRefresh')
      .mockImplementation(() => undefined);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);
    edge.recordDiscoveredContextGraph(contextGraphId, {
      name: contextGraphId,
      onChainId: '98',
      onChainHash: nameHash,
    });

    vi.useFakeTimers();
    try {
      edge.subscribeToContextGraph(contextGraphId);
      await vi.advanceTimersByTimeAsync(100);
      expect(readSnapshots).toHaveBeenCalledOnce();
      expect(edge.readRfc64CatalogResponsibilitiesV1()).not.toContainEqual(
        expect.objectContaining({ contextGraphId }),
      );

      await vi.advanceTimersByTimeAsync(30_100);
      expect(readSnapshots).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(60_100);
      expect(readSnapshots).toHaveBeenCalledTimes(3);

      finalized = true;
      await vi.advanceTimersByTimeAsync(120_100);
      await edge.whenRfc64CatalogResponsibilitiesIdleV1();
      expect(readSnapshots).toHaveBeenCalledTimes(4);
      expect(edge.readRfc64CatalogResponsibilitiesV1()).toContainEqual(
        expect.objectContaining({
          contextGraphId,
          responsibilityReason: 'edge-subscription',
        }),
      );

      await vi.advanceTimersByTimeAsync(240_100);
      await edge.whenRfc64CatalogResponsibilitiesIdleV1();
      expect(readSnapshots).toHaveBeenCalledTimes(4);
      expect(edge.readRfc64CatalogResponsibilitiesV1()).toContainEqual(
        expect.objectContaining({
          contextGraphId,
          responsibilityReason: 'edge-subscription',
        }),
      );
    } finally {
      vi.useRealTimers();
      await edge.stop();
    }
  });

  it.each([false, true])('bounds finalized-absence retries and resumes after exhaustion (owed retries: %s)', async owedRetries => {
    const contextGraphId = `${AUTHOR}/scheduled-finality-absence`;
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase();
    const snapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(contextGraphId, [], '0'),
      contextGraphId: '99',
      accessPolicy: 0,
      nameHash,
    });
    let finalized = false;
    const readSnapshots = vi.fn(async (onChainIds: readonly string[]) => new Map(
      finalized && onChainIds.includes('99') ? [['99', snapshot]] : [],
    ));
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-finality-absence',
      config: { chainAdapter },
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    readSnapshots.mockClear();
    vi.spyOn((edge as any).rfc64PublicCatalogOwnerV1, 'requestAuthorityRefresh')
      .mockImplementation(() => undefined);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);
    edge.recordDiscoveredContextGraph(contextGraphId, {
      name: contextGraphId,
      onChainId: '99',
      onChainHash: nameHash,
    });

    let owedOwner: ReturnType<DKGAgent['createRfc64OwedShareInventoryOwnerV1']> | undefined;
    const markers = (edge as any).rfc64PersistenceV1.owedShareInventories;
    vi.useFakeTimers();
    try {
      edge.subscribeToContextGraph(contextGraphId);
      await vi.advanceTimersByTimeAsync(100);
      expect(readSnapshots).toHaveBeenCalledOnce();
      if (owedRetries) {
        vi.spyOn(edge, 'rfc64CatalogAuthorityRefreshFailureReasonV1').mockReturnValue(undefined);
        vi.spyOn(edge, 'requestRfc64SwmCatalogProjectionV1').mockReturnValue(true);
        vi.spyOn(edge, 'tryCommitRfc64SwmAuthorInventoryV1').mockImplementation(async () =>
          edge.readRfc64CatalogResponsibilityV1(contextGraphId).active
            ? { status: 'existing', attempts: 1, headObjectDigest: 'h', kaUal: 'u' } as any
            : { status: 'dormant', dormantReason: 'inactive-lane' } as any);
        await markers.put({ version: 1, contextGraphId, subGraphName: null, authorAddress: AUTHOR,
          assertionCoordinate: 'owed-finality', sealDigest: `0x${'ab'.repeat(32)}`, shareOperationId: 'owed-finality' });
        owedOwner = edge.createRfc64OwedShareInventoryOwnerV1(() => ({ retryIntervalMs: 5_000 }));
        owedOwner.start(createOperationContext('system'));
        await owedOwner.whenIdle();
      }

      await vi.advanceTimersByTimeAsync(30_100);
      expect(readSnapshots).toHaveBeenCalledTimes(2);

      await vi.advanceTimersByTimeAsync(60_100);
      expect(readSnapshots).toHaveBeenCalledTimes(3);
      await vi.advanceTimersByTimeAsync(120_100);
      expect(readSnapshots).toHaveBeenCalledTimes(4);
      await vi.advanceTimersByTimeAsync(240_100);
      await edge.whenRfc64CatalogResponsibilitiesIdleV1();
      expect(readSnapshots).toHaveBeenCalledTimes(5);
      expect(edge.readRfc64CatalogResponsibilitiesV1()).not.toContainEqual(
        expect.objectContaining({ contextGraphId }),
      );

      if (owedOwner) {
        expect(markers.list()).toHaveLength(1);
        finalized = true; // Finality arrives after all four timers have exhausted.
        await vi.advanceTimersByTimeAsync(5_100);
        await edge.whenRfc64CatalogResponsibilitiesIdleV1();
        await owedOwner.whenIdle();
        expect(readSnapshots).toHaveBeenCalledTimes(6);
        expect(edge.readRfc64CatalogResponsibilityV1(contextGraphId).active).toBe(true);
        expect(markers.list()).toEqual([]);
        return; // No lifecycle notification or manual marker request was needed.
      }

      await vi.advanceTimersByTimeAsync(480_000);
      expect(readSnapshots).toHaveBeenCalledTimes(5);

      expect(edge.scheduleRfc64CatalogResponsibilityReconciliationV1(contextGraphId))
        .toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(readSnapshots).toHaveBeenCalledTimes(6);
      finalized = true;
      await vi.advanceTimersByTimeAsync(30_100);
      await edge.whenRfc64CatalogResponsibilitiesIdleV1();
      expect(readSnapshots).toHaveBeenCalledTimes(7);
      expect(edge.readRfc64CatalogResponsibilitiesV1()).toContainEqual(
        expect.objectContaining({
          contextGraphId,
          responsibilityReason: 'edge-subscription',
        }),
      );
    } finally {
      await owedOwner?.close();
      vi.useRealTimers();
      await edge.stop();
    }
  });

  it('retries an unbound private join after its metadata arrives, but stops when join intent is removed', async () => {
    const contextGraphId = `${AUTHOR}/scheduled-private-join`;
    const resolveSnapshots = vi.fn(async () => new Map());
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
        readContextGraphAuthorityIndexSnapshots: vi.fn(async () => new Map()),
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-private-join',
      config: { chainAdapter },
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    resolveSnapshots.mockClear();
    vi.spyOn((edge as any).rfc64PublicCatalogOwnerV1, 'requestAuthorityRefresh')
      .mockImplementation(() => undefined);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);
    vi.spyOn(edge, 'isLocalFirstUnregisteredContextGraph').mockResolvedValue(false);

    vi.useFakeTimers();
    try {
      // A subscribed node without a local join intent cannot promote an
      // unregistered private graph, and it must not poll indefinitely.
      edge.subscribeToContextGraph(contextGraphId);
      await vi.advanceTimersByTimeAsync(100);
      expect(resolveSnapshots).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(30_100);
      expect(resolveSnapshots).toHaveBeenCalledOnce();

      // The signed join path records this local agent intent before _meta
      // arrives. The next selection stays inactive until the authority facts
      // are verified, but it must retry rather than remain permanently idle.
      (edge as any).localApprovedAgentByCG.set(contextGraphId, MEMBER);
      // Real unregistered subscriptions retain their name hash even though
      // the numeric chain ID remains absent.
      const subscription = edge.getSubscribedContextGraphs().get(contextGraphId)!;
      Reflect.get(edge, 'subscribedContextGraphs').set(contextGraphId, {
        ...subscription,
        onChainHash: edge.contextGraphNameCommitment(contextGraphId),
      });
      expect(edge.scheduleRfc64CatalogResponsibilityReconciliationV1(contextGraphId))
        .toBe(true);
      await vi.advanceTimersByTimeAsync(100);
      expect(resolveSnapshots).toHaveBeenCalledTimes(2);
      expect(edge.readRfc64CatalogResponsibilitiesV1()).not.toContainEqual(
        expect.objectContaining({ contextGraphId, active: true }),
      );
      await vi.advanceTimersByTimeAsync(30_100);
      expect(resolveSnapshots).toHaveBeenCalledTimes(3);

      // Removing the join intent before the next timer fires fences the
      // queued retry even if the subscription row has not yet been removed.
      (edge as any).localApprovedAgentByCG.delete(contextGraphId);
      await vi.advanceTimersByTimeAsync(60_100);
      expect(resolveSnapshots).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
      await edge.stop();
    }
  });

  it('does not arm finalized-absence retries while the RFC-64 kill switch is active', async () => {
    const contextGraphId = `${AUTHOR}/scheduled-finality-kill-switch`;
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase();
    const readSnapshots = vi.fn(async () => new Map());
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-finality-kill-switch',
      activation: activation('catalog', true),
      config: { chainAdapter },
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    readSnapshots.mockClear();
    vi.spyOn((edge as any).rfc64PublicCatalogOwnerV1, 'requestAuthorityRefresh')
      .mockImplementation(() => undefined);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);
    edge.recordDiscoveredContextGraph(contextGraphId, {
      name: contextGraphId,
      onChainId: '104',
      onChainHash: nameHash,
    });
    const scheduleKeyed = vi.spyOn(
      (edge as any).rfc64BackgroundWorkDispatcherV1,
      'scheduleKeyed',
    );

    vi.useFakeTimers();
    try {
      edge.subscribeToContextGraph(contextGraphId);
      await vi.advanceTimersByTimeAsync(100);
      const initialReads = readSnapshots.mock.calls.length;
      expect(initialReads).toBeGreaterThan(0);
      expect(scheduleKeyed.mock.calls.filter(
        ([key]) => String(key).startsWith('responsibility-finalized-absence-retry'),
      )).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(450_300);
      await edge.whenRfc64CatalogResponsibilitiesIdleV1();
      expect(readSnapshots).toHaveBeenCalledTimes(initialReads);
    } finally {
      vi.useRealTimers();
      await edge.stop();
    }
  });

  it('does not retry finalized absence for a partially bound subscription', async () => {
    const contextGraphId = `${AUTHOR}/scheduled-finality-partial-binding`;
    const readSnapshots = vi.fn(async () => new Map());
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-finality-partial-binding',
      config: { chainAdapter },
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    readSnapshots.mockClear();
    vi.spyOn((edge as any).rfc64PublicCatalogOwnerV1, 'requestAuthorityRefresh')
      .mockImplementation(() => undefined);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);
    edge.recordDiscoveredContextGraph(contextGraphId, {
      name: contextGraphId,
      onChainId: '105',
    });
    const scheduleKeyed = vi.spyOn(
      (edge as any).rfc64BackgroundWorkDispatcherV1,
      'scheduleKeyed',
    );

    vi.useFakeTimers();
    try {
      edge.subscribeToContextGraph(contextGraphId);
      await vi.advanceTimersByTimeAsync(100);
      expect(readSnapshots).toHaveBeenCalledOnce();
      expect(edge.getSubscribedContextGraphs().get(contextGraphId)).toMatchObject({
        subscribed: true,
        onChainId: '105',
      });
      expect(edge.getSubscribedContextGraphs().get(contextGraphId)?.onChainHash)
        .toBeUndefined();
      expect(scheduleKeyed.mock.calls.filter(
        ([key]) => String(key).startsWith('responsibility-finalized-absence-retry'),
      )).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(450_300);
      await edge.whenRfc64CatalogResponsibilitiesIdleV1();
      expect(readSnapshots).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await edge.stop();
    }
  });

  it('tracks a sleeping finalized-absence retry until shutdown aborts and drains it', async () => {
    const contextGraphId = `${AUTHOR}/scheduled-finality-shutdown`;
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase();
    const readSnapshots = vi.fn(async () => new Map());
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-finality-shutdown',
      config: { chainAdapter },
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    readSnapshots.mockClear();
    vi.spyOn((edge as any).rfc64PublicCatalogOwnerV1, 'requestAuthorityRefresh')
      .mockImplementation(() => undefined);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);
    edge.recordDiscoveredContextGraph(contextGraphId, {
      name: contextGraphId,
      onChainId: '106',
      onChainHash: nameHash,
    });

    let stopping: Promise<void> | undefined;
    vi.useFakeTimers();
    try {
      edge.subscribeToContextGraph(contextGraphId);
      await vi.advanceTimersByTimeAsync(100);
      expect(readSnapshots).toHaveBeenCalledOnce();

      let idleSettled = false;
      const idle = edge.whenRfc64CatalogResponsibilitiesIdleV1()
        .then(() => { idleSettled = true; });
      await Promise.resolve();
      expect(idleSettled).toBe(false);

      stopping = edge.stop();
      await Promise.all([stopping, idle]);
      expect(idleSettled).toBe(true);
      expect(readSnapshots).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      await stopping?.catch(() => undefined);
    }
  });

  it('keeps unrelated responsibility reconciliation live during a finality retry delay', async () => {
    const delayedContextGraphId = `${AUTHOR}/scheduled-finality-delayed`;
    const readyContextGraphId = `${AUTHOR}/scheduled-finality-ready`;
    const delayedNameHash = ethers.keccak256(
      ethers.toUtf8Bytes(delayedContextGraphId),
    ).toLowerCase();
    const readyNameHash = ethers.keccak256(
      ethers.toUtf8Bytes(readyContextGraphId),
    ).toLowerCase();
    const readySnapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(readyContextGraphId, [], '0'),
      contextGraphId: '101',
      accessPolicy: 0,
      nameHash: readyNameHash,
    });
    const readSnapshots = vi.fn(async (onChainIds: readonly string[]) => new Map(
      onChainIds.includes('101') ? [['101', readySnapshot]] : [],
    ));
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-finality-independent',
      config: { chainAdapter },
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    readSnapshots.mockClear();
    vi.spyOn((edge as any).rfc64PublicCatalogOwnerV1, 'requestAuthorityRefresh')
      .mockImplementation(() => undefined);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);
    edge.recordDiscoveredContextGraph(delayedContextGraphId, {
      name: delayedContextGraphId,
      onChainId: '100',
      onChainHash: delayedNameHash,
    });
    edge.recordDiscoveredContextGraph(readyContextGraphId, {
      name: readyContextGraphId,
      onChainId: '101',
      onChainHash: readyNameHash,
    });

    vi.useFakeTimers();
    try {
      edge.subscribeToContextGraph(delayedContextGraphId);
      await vi.advanceTimersByTimeAsync(100);
      expect(readSnapshots).toHaveBeenCalledOnce();
      expect(edge.readRfc64CatalogResponsibilitiesV1()).not.toContainEqual(
        expect.objectContaining({ contextGraphId: delayedContextGraphId }),
      );

      edge.subscribeToContextGraph(readyContextGraphId);
      await vi.advanceTimersByTimeAsync(100);
      expect(readSnapshots).toHaveBeenCalledTimes(2);
      expect(edge.readRfc64CatalogResponsibilitiesV1()).toContainEqual(
        expect.objectContaining({
          contextGraphId: readyContextGraphId,
          responsibilityReason: 'edge-subscription',
        }),
      );
    } finally {
      vi.useRealTimers();
      await edge.stop();
    }
  });

  it('drops a stale finalized-absence timer when a newer revision replaces it', async () => {
    const contextGraphId = `${AUTHOR}/scheduled-finality-stale-revision`;
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase();
    const snapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(contextGraphId, [], '0'),
      contextGraphId: '102',
      accessPolicy: 0,
      nameHash,
    });
    let finalized = false;
    const readSnapshots = vi.fn(async (onChainIds: readonly string[]) => new Map(
      finalized && onChainIds.includes('102') ? [['102', snapshot]] : [],
    ));
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-finality-stale-revision',
      config: { chainAdapter },
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    readSnapshots.mockClear();
    vi.spyOn((edge as any).rfc64PublicCatalogOwnerV1, 'requestAuthorityRefresh')
      .mockImplementation(() => undefined);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);
    edge.recordDiscoveredContextGraph(contextGraphId, {
      name: contextGraphId,
      onChainId: '102',
      onChainHash: nameHash,
    });

    vi.useFakeTimers();
    try {
      edge.subscribeToContextGraph(contextGraphId);
      await vi.advanceTimersByTimeAsync(100);
      expect(readSnapshots).toHaveBeenCalledOnce();

      const scheduleKeyed = vi.spyOn(
        (edge as any).rfc64BackgroundWorkDispatcherV1,
        'scheduleKeyed',
      );
      const release = edge.beginRfc64ScheduledCatalogResponsibilityBatchV1();
      expect(edge.scheduleRfc64CatalogResponsibilityReconciliationV1(contextGraphId))
        .toBe(true);
      expect(scheduleKeyed.mock.calls.filter(
        ([key]) => key === 'responsibility-batch',
      )).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(30_100);
      expect(readSnapshots).toHaveBeenCalledOnce();
      expect(scheduleKeyed.mock.calls.filter(
        ([key]) => key === 'responsibility-batch',
      )).toHaveLength(0);

      release();
      await vi.advanceTimersByTimeAsync(100);
      expect(scheduleKeyed.mock.calls.filter(
        ([key]) => key === 'responsibility-batch',
      )).toHaveLength(1);
      expect(readSnapshots).toHaveBeenCalledTimes(2);

      finalized = true;
      await vi.advanceTimersByTimeAsync(30_100);
      await edge.whenRfc64CatalogResponsibilitiesIdleV1();
      expect(readSnapshots).toHaveBeenCalledTimes(3);
      expect(edge.readRfc64CatalogResponsibilitiesV1()).toContainEqual(
        expect.objectContaining({
          contextGraphId,
          responsibilityReason: 'edge-subscription',
        }),
      );
    } finally {
      vi.useRealTimers();
      await edge.stop();
    }
  });

  it('cancels finalized-absence retries when the Edge subscription is removed', async () => {
    const contextGraphId = `${AUTHOR}/scheduled-finality-unsubscribe`;
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase();
    const readSnapshots = vi.fn(async () => new Map());
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-finality-unsubscribe',
      config: { chainAdapter },
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    readSnapshots.mockClear();
    vi.spyOn((edge as any).rfc64PublicCatalogOwnerV1, 'requestAuthorityRefresh')
      .mockImplementation(() => undefined);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);
    edge.recordDiscoveredContextGraph(contextGraphId, {
      name: contextGraphId,
      onChainId: '103',
      onChainHash: nameHash,
    });

    vi.useFakeTimers();
    try {
      edge.subscribeToContextGraph(contextGraphId);
      await vi.advanceTimersByTimeAsync(100);
      expect(readSnapshots).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(30_100);
      expect(readSnapshots).toHaveBeenCalledTimes(2);

      edge.unsubscribeFromContextGraph(contextGraphId);
      expect(edge.readRfc64CatalogResponsibilitiesV1()).not.toContainEqual(
        expect.objectContaining({ contextGraphId }),
      );

      await vi.advanceTimersByTimeAsync(420_300);
      await edge.whenRfc64CatalogResponsibilitiesIdleV1();
      expect(readSnapshots).toHaveBeenCalledTimes(2);
      expect(edge.readRfc64CatalogResponsibilitiesV1()).not.toContainEqual(
        expect.objectContaining({ contextGraphId }),
      );
    } finally {
      vi.useRealTimers();
      await edge.stop();
    }
  });

  it('pauses a scheduled responsibility batch after one shared store timeout', async () => {
    const contextGraphIds = Array.from(
      { length: 16 },
      (_, index) => `${AUTHOR}/scheduled-store-pressure-${index}`,
    );
    const resolveSnapshots = vi.fn(async () => new Map());
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
        readContextGraphAuthorityIndexSnapshots: vi.fn(async () => new Map()),
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-responsibility-store-pressure',
      config: { chainAdapter },
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    resolveSnapshots.mockClear();
    vi.spyOn((edge as any).rfc64PublicCatalogOwnerV1, 'requestAuthorityRefresh')
      .mockImplementation(() => undefined);
    const storePressure = Object.assign(
      new Error('Managed Oxigraph is recovering; query was not started'),
      {
        code: 'STORE_OPERATION_TIMEOUT',
        retryable: true,
        outcome: 'not_started',
      },
    );
    const readAccessPolicy = vi.spyOn(edge, 'getExplicitAccessPolicy')
      .mockRejectedValueOnce(storePressure)
      .mockResolvedValue('public');

    vi.useFakeTimers();
    try {
      for (const contextGraphId of contextGraphIds) {
        edge.subscribeToContextGraph(contextGraphId);
      }
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(100);

      expect(resolveSnapshots).toHaveBeenCalledOnce();
      expect(readAccessPolicy).toHaveBeenCalledOnce();
      expect(edge.readRfc64CatalogResponsibilitiesV1()).not.toContainEqual(
        expect.objectContaining({ contextGraphId: expect.stringContaining(
          '/scheduled-store-pressure-',
        ) }),
      );

      await vi.advanceTimersByTimeAsync(30_100);
      await edge.whenRfc64CatalogResponsibilitiesIdleV1();

      expect(resolveSnapshots).toHaveBeenCalledTimes(2);
      expect(readAccessPolicy).toHaveBeenCalledTimes(contextGraphIds.length + 1);
      expect(new Set(edge.readRfc64CatalogResponsibilitiesV1()
        .map(({ contextGraphId }) => contextGraphId)))
        .toEqual(new Set(contextGraphIds));
    } finally {
      vi.useRealTimers();
    }
  });

  it('deactivates a withdrawn responsibility before a sibling index failure retries', async () => {
    const withdrawnContextGraphId = `${AUTHOR}/scheduled-withdrawn-before-index-failure`;
    const retainedContextGraphId = `${AUTHOR}/scheduled-retained-index-failure`;
    const snapshots = new Map([
      ['95', Object.freeze({
        ...finalizedAuthoritySnapshot(withdrawnContextGraphId, [], '0'),
        contextGraphId: '95',
        accessPolicy: 0,
        nameHash: ethers.keccak256(
          ethers.toUtf8Bytes(withdrawnContextGraphId),
        ).toLowerCase(),
      })],
      ['96', Object.freeze({
        ...finalizedAuthoritySnapshot(retainedContextGraphId, [], '0'),
        contextGraphId: '96',
        accessPolicy: 0,
        nameHash: ethers.keccak256(
          ethers.toUtf8Bytes(retainedContextGraphId),
        ).toLowerCase(),
      })],
    ] as const);
    let rejectReads = false;
    const readSnapshots = vi.fn(async (onChainIds: readonly string[]) => {
      if (rejectReads) throw new Error('registered sibling index unavailable');
      return new Map(onChainIds.flatMap((onChainId) => {
        const snapshot = snapshots.get(onChainId);
        return snapshot === undefined ? [] : [[onChainId, snapshot] as const];
      }));
    });
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-responsibility-terminal-before-index-failure',
      config: { chainAdapter },
    });
    vi.spyOn((edge as any).rfc64PublicCatalogOwnerV1, 'requestAuthorityRefresh')
      .mockImplementation(() => undefined);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);

    edge.subscribeToContextGraph(withdrawnContextGraphId);
    edge.subscribeToContextGraph(retainedContextGraphId);
    const withdrawnSubscription = edge.getSubscribedContextGraphs()
      .get(withdrawnContextGraphId);
    const retainedSubscription = edge.getSubscribedContextGraphs()
      .get(retainedContextGraphId);
    expect(withdrawnSubscription).toBeDefined();
    expect(retainedSubscription).toBeDefined();
    (edge as any).bindSubscriptionOnChainId(
      withdrawnContextGraphId,
      withdrawnSubscription,
      '95',
    );
    (edge as any).bindSubscriptionOnChainId(
      retainedContextGraphId,
      retainedSubscription,
      '96',
    );
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    await edge.reconcileRfc64CatalogAccessAuthorityV1(withdrawnContextGraphId);
    await edge.reconcileRfc64CatalogAccessAuthorityV1(retainedContextGraphId);
    expect(edge.resolveRfc64CatalogReceiverAuthorityV1(withdrawnContextGraphId))
      .toMatchObject({ active: true, track2Enabled: true });
    expect(edge.resolveRfc64CatalogReceiverAuthorityV1(retainedContextGraphId))
      .toMatchObject({ active: true, track2Enabled: true });

    readSnapshots.mockClear();
    rejectReads = true;
    const release = edge.beginRfc64ScheduledCatalogResponsibilityBatchV1();
    edge.unsubscribeFromContextGraph(withdrawnContextGraphId);
    edge.scheduleRfc64CatalogResponsibilityReconciliationV1(retainedContextGraphId);
    release();
    await vi.waitFor(() => expect(readSnapshots).toHaveBeenCalledOnce());

    expect(readSnapshots).toHaveBeenCalledWith(['96'], {
      signal: expect.any(AbortSignal),
      onContextGraphAuthorityProjectionServed: expect.any(Function),
    });
    expect(edge.readRfc64CatalogResponsibilitiesV1()).not.toContainEqual(
      expect.objectContaining({ contextGraphId: withdrawnContextGraphId }),
    );
    expect(edge.resolveRfc64CatalogReceiverAuthorityV1(withdrawnContextGraphId))
      .toMatchObject({ active: false, track2Enabled: false });
    expect(edge.resolveRfc64CatalogReceiverAuthorityV1(retainedContextGraphId))
      .toMatchObject({ active: true, track2Enabled: true });
    await edge.stop();
  });

  it('deactivates a withdrawn receiver while its in-flight authority batch is still held', async () => {
    const contextGraphId = `${AUTHOR}/scheduled-withdrawn-during-index-failure`;
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase();
    const snapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(contextGraphId, [], '0'),
      contextGraphId: '97',
      accessPolicy: 0,
      nameHash,
    });
    let holdNextRead = false;
    let markHeldReadStarted!: () => void;
    let rejectHeldRead!: (reason: Error) => void;
    const heldReadStarted = new Promise<void>((resolve) => {
      markHeldReadStarted = resolve;
    });
    const readSnapshots = vi.fn(async (onChainIds: readonly string[]) => {
      if (holdNextRead) {
        holdNextRead = false;
        markHeldReadStarted();
        await new Promise<never>((_resolve, reject) => {
          rejectHeldRead = reject;
        });
      }
      return new Map(onChainIds.includes('97') ? [['97', snapshot]] : []);
    });
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-responsibility-terminal-during-index-failure',
      config: { chainAdapter },
    });
    vi.spyOn((edge as any).rfc64PublicCatalogOwnerV1, 'requestAuthorityRefresh')
      .mockImplementation(() => undefined);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);

    edge.subscribeToContextGraph(contextGraphId);
    const subscription = edge.getSubscribedContextGraphs().get(contextGraphId);
    expect(subscription).toBeDefined();
    (edge as any).bindSubscriptionOnChainId(contextGraphId, subscription, '97');
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    await edge.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId);
    expect(edge.resolveRfc64CatalogReceiverAuthorityV1(contextGraphId))
      .toMatchObject({ active: true, track2Enabled: true });

    readSnapshots.mockClear();
    holdNextRead = true;
    edge.scheduleRfc64CatalogResponsibilityReconciliationV1(contextGraphId);
    await heldReadStarted;

    edge.unsubscribeFromContextGraph(contextGraphId);
    expect(edge.readRfc64CatalogResponsibilitiesV1()).not.toContainEqual(
      expect.objectContaining({ contextGraphId }),
    );
    expect(edge.resolveRfc64CatalogReceiverAuthorityV1(contextGraphId))
      .toMatchObject({ active: false, track2Enabled: false });
    expect(readSnapshots).toHaveBeenCalledOnce();

    rejectHeldRead(new Error('held registered authority read failed'));
    await edge.stop();
  });

  it('fences a stale finalized batch after the subscription is removed', async () => {
    const contextGraphId = `${AUTHOR}/scheduled-stale-unsubscribe`;
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase();
    const snapshot = Object.freeze({
      ...finalizedAuthoritySnapshot(contextGraphId, [], '0'),
      contextGraphId: '92',
      accessPolicy: 0,
      nameHash,
    });
    let holdNext = false;
    let releaseRead: (() => void) | undefined;
    const resolveSnapshots = vi.fn(async (nameHashes: readonly string[]) => {
      if (holdNext) {
        holdNext = false;
        await new Promise<void>((resolve) => { releaseRead = resolve; });
      }
      return new Map(nameHashes.includes(nameHash) ? [[nameHash, snapshot]] : []);
    });
    const readSnapshots = vi.fn(async (onChainIds: readonly string[]) => new Map(
      onChainIds.includes('92') ? [['92', snapshot]] : [],
    ));
    const scalarNameResolution = vi.fn(async () => {
      throw new Error('stale scheduled work must not use scalar resolution');
    });
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      resolveContextGraphIdByNameHash: scalarNameResolution,
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-responsibility-stale-unsubscribe',
      config: { chainAdapter },
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    resolveSnapshots.mockClear();
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);

    holdNext = true;
    edge.subscribeToContextGraph(contextGraphId);
    await vi.waitFor(() => expect(releaseRead).toBeDefined());
    (edge as any).deleteContextGraphSubscription(contextGraphId);
    releaseRead!();
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();

    expect(edge.getSubscribedContextGraphs().has(contextGraphId)).toBe(false);
    expect(edge.readRfc64CatalogResponsibilitiesV1()).not.toContainEqual(
      expect.objectContaining({ contextGraphId }),
    );
    expect(scalarNameResolution).not.toHaveBeenCalled();
  });

  it('clears failed scheduled targets when shutdown aborts retry before reopen', async () => {
    const staleContextGraphId = `${AUTHOR}/scheduled-close-stale`;
    const pendingContextGraphId = `${AUTHOR}/scheduled-close-pending`;
    const freshContextGraphId = `${AUTHOR}/scheduled-close-fresh`;
    const staleNameHash = ethers.keccak256(
      ethers.toUtf8Bytes(staleContextGraphId),
    ).toLowerCase();
    const freshNameHash = ethers.keccak256(
      ethers.toUtf8Bytes(freshContextGraphId),
    ).toLowerCase();
    const pendingNameHash = ethers.keccak256(
      ethers.toUtf8Bytes(pendingContextGraphId),
    ).toLowerCase();
    let rejectReads = false;
    const resolveSnapshots = vi.fn(async (nameHashes: readonly string[]) => {
      if (rejectReads) throw new Error('finalized index remains unavailable');
      return new Map(nameHashes.includes(freshNameHash) ? [[freshNameHash, Object.freeze({
        ...finalizedAuthoritySnapshot(freshContextGraphId, [], '0'),
        contextGraphId: '93',
        accessPolicy: 0,
        nameHash: freshNameHash,
      })]] : []);
    });
    const readSnapshots = vi.fn(async (onChainIds: readonly string[]) => new Map(
      onChainIds.includes('93') ? [['93', Object.freeze({
        ...finalizedAuthoritySnapshot(freshContextGraphId, [], '0'),
        contextGraphId: '93',
        accessPolicy: 0,
        nameHash: freshNameHash,
      })]] : [],
    ));
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: resolveSnapshots,
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'scheduled-responsibility-close-reopen',
      config: { chainAdapter },
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    resolveSnapshots.mockClear();
    vi.spyOn((edge as any).rfc64PublicCatalogOwnerV1, 'requestAuthorityRefresh')
      .mockImplementation(() => undefined);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);

    rejectReads = true;
    edge.subscribeToContextGraph(staleContextGraphId);
    await vi.waitFor(() => expect(resolveSnapshots).toHaveBeenCalledOnce());
    // The failed pass is now inside its retry delay. Queue another real,
    // non-terminal target so shutdown must clear work accepted after the
    // immutable failed selection, not merely observe a target deleted by the
    // test itself.
    edge.subscribeToContextGraph(pendingContextGraphId);
    await edge.stop();

    rejectReads = false;
    await edge.start();
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    expect(resolveSnapshots).toHaveBeenCalledTimes(1);
    resolveSnapshots.mockClear();
    edge.subscribeToContextGraph(freshContextGraphId);
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();

    expect(resolveSnapshots).toHaveBeenCalled();
    expect(resolveSnapshots.mock.calls.every(([nameHashes]) => (
      !nameHashes.includes(staleNameHash)
      && !nameHashes.includes(pendingNameHash)
    ))).toBe(true);
    expect(edge.getSubscribedContextGraphs().get(freshContextGraphId)).toMatchObject({
      onChainId: '93',
      onChainHash: freshNameHash,
    });
  });

  it('keeps registered responsibility evidence scoped to each explicit consumer pass', async () => {
    const firstContextGraphId = `${AUTHOR}/bulk-responsibility-first`;
    const secondContextGraphId = `${AUTHOR}/bulk-responsibility-second`;
    const firstNameHash = ethers.keccak256(
      ethers.toUtf8Bytes(firstContextGraphId),
    ).toLowerCase();
    const secondNameHash = ethers.keccak256(
      ethers.toUtf8Bytes(secondContextGraphId),
    ).toLowerCase();
    let finalizedOwner = AUTHOR;
    let finalizedOwnershipEra = '0';
    let finalizedSourceBlockNumber = '42';
    const readPolicies = vi.fn(async (
      contextGraphIds: readonly ContextGraphAuthorityIndexId[],
    ) => new Map(contextGraphIds.map((contextGraphId) => [
      contextGraphId,
      Object.freeze({
        ...finalizedAuthoritySnapshot(
          contextGraphId === '9' ? firstContextGraphId : secondContextGraphId,
          [],
          '0',
        ),
        contextGraphId,
        owner: finalizedOwner,
        active: true,
        accessPolicy: 0,
        nameHash: contextGraphId === '9' ? firstNameHash : secondNameHash,
        ownershipEra: finalizedOwnershipEra,
        sourceBlockNumber: finalizedSourceBlockNumber,
      }),
    ])));
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        readContextGraphAuthorityIndexSnapshots: readPolicies,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'bulk-registered-responsibility-policy',
      config: { chainAdapter },
    });
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);
    const legacyPolicy = vi.spyOn(edge, 'getContextGraphOnChainPolicy')
      .mockRejectedValue(new Error('legacy per-graph policy read must not run'));

    edge.subscribeToContextGraph(firstContextGraphId);
    edge.subscribeToContextGraph(secondContextGraphId);
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    const firstSubscription = edge.getSubscribedContextGraphs().get(firstContextGraphId);
    const secondSubscription = edge.getSubscribedContextGraphs().get(secondContextGraphId);
    expect(firstSubscription).toBeDefined();
    expect(secondSubscription).toBeDefined();
    (edge as any).bindSubscriptionOnChainId(firstContextGraphId, firstSubscription, '9');
    (edge as any).bindSubscriptionOnChainId(secondContextGraphId, secondSubscription, '10');
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    await edge.whenRfc64CatalogSupervisorsIdleV1();

    // Each coalesced pass owns one immutable union of the targets it selected.
    // The durable-binding successor may narrow to the first target before the
    // next shared pass observes both bindings. The accepted SWM transport path
    // itself reopens none of these reads.
    const initialAuthorityReads = readPolicies.mock.calls.map(
      ([targetIds]) => [...targetIds],
    );
    expect(initialAuthorityReads).toEqual([
      ['9', '10'],
      ['9'],
      ['9', '10'],
    ]);
    expect(legacyPolicy).not.toHaveBeenCalled();
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        contextGraphId: firstContextGraphId,
        responsibilityReason: 'edge-subscription',
      }),
      expect.objectContaining({
        contextGraphId: secondContextGraphId,
        responsibilityReason: 'edge-subscription',
      }),
    ]));
    expect(edge.resolveRfc64CatalogServingAuthorityV1(firstContextGraphId))
      .toMatchObject({ active: true, track2Enabled: true });
    expect(edge.resolveRfc64CatalogServingAuthorityV1(secondContextGraphId))
      .toMatchObject({ active: true, track2Enabled: true });

    const firstAccepted = (edge as any).rfc64PublicCatalogServiceV1
      .acceptedPolicySnapshot(NETWORK_ID, firstContextGraphId);
    expect(firstAccepted).toMatchObject({ policy: { era: '0' } });

    // A later revision refresh must select a new finalized anchor. It may not
    // reuse the responsibility bootstrap evidence merely because it remains
    // inside a wall-clock TTL.
    finalizedOwner = MEMBER;
    finalizedOwnershipEra = '1';
    finalizedSourceBlockNumber = '43';
    const authorityReadsBeforeDirectRefresh = readPolicies.mock.calls.length;
    await expect(edge.reconcileRfc64CatalogAccessAuthorityV1(firstContextGraphId))
      .resolves.toMatchObject({ policy: { era: '1' } });
    expect(readPolicies).toHaveBeenCalledTimes(authorityReadsBeforeDirectRefresh + 1);
    expect(readPolicies.mock.calls.at(-1)?.[0]).toEqual(['9']);
    expect((edge as any).rfc64PublicCatalogServiceV1.acceptedPolicySnapshot(
      NETWORK_ID,
      firstContextGraphId,
    )).toMatchObject({
      policy: {
        era: '1',
        source: { blockNumber: '43' },
      },
    });
    expect((edge as any).rfc64PublicCatalogServiceV1.acceptedPolicySnapshot(
      NETWORK_ID,
      firstContextGraphId,
    )?.policy.ownershipTransitionDigest).not.toBe(
      firstAccepted?.policy.ownershipTransitionDigest,
    );
  });

  it('keeps finalized snapshot absence explicit through refresh reconciliation', async () => {
    const contextGraphId = `${AUTHOR}/finalized-absence`;
    const expectedNameHash = ethers.keccak256(
      ethers.toUtf8Bytes(contextGraphId),
    ).toLowerCase();
    const readSnapshots = vi.fn(async () => new Map());
    const resolveIds = vi.fn(async (nameHashes: readonly string[]) => new Map([
      [nameHashes[0]!, 9n],
    ]));
    const pointAuthorityRead = vi.fn(async () => finalizedAuthoritySnapshot(
      contextGraphId,
      [],
      '0',
    ));
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      getContextGraphAuthoritySnapshot: pointAuthorityRead,
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphIdsByNameHashes: resolveIds,
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'finalized-authority-absence',
      config: { chainAdapter },
    });
    edge.recordDiscoveredContextGraph(contextGraphId, {
      name: contextGraphId,
      onChainId: '9',
      onChainHash: expectedNameHash,
    });
    const legacyPolicy = vi.spyOn(edge, 'getContextGraphOnChainPolicy')
      .mockRejectedValue(new Error('finalized absence must not reopen current policy'));
    const signal = new AbortController().signal;

    const requests = await edge.createRfc64CatalogAuthorityRefreshRequestsV1(
      [contextGraphId],
      signal,
    );
    const request = requests.get(contextGraphId);

    expect(request).toEqual({ kind: 'finalized-absence' });
    expect(Object.isFrozen(request)).toBe(true);
    await expect(edge.reconcileRfc64CatalogAccessAuthorityV1(
      contextGraphId,
      signal,
      request,
    )).rejects.toThrow('no finalized indexed authority');
    expect(resolveIds).not.toHaveBeenCalled();
    expect(readSnapshots).toHaveBeenCalledWith(['9'], {
      signal: expect.any(AbortSignal),
      onContextGraphAuthorityProjectionServed: expect.any(Function),
    });
    expect(pointAuthorityRead).not.toHaveBeenCalled();
    expect(legacyPolicy).not.toHaveBeenCalled();
  });

  /**
   * A freshly registered graph is invisible to the FINALIZED authority index
   * until chain finality catches up (~600 blocks / ~20 min on Base Sepolia).
   * That lag used to be reported as `registered-authority-binding-mismatch`
   * and parked the graph as `blocked`, which silenced the AUTHOR of a public
   * graph (no heads authored, served or announced) for the whole finality
   * window after every registration. It is retryable, and the author of
   * record keeps its already-accepted authority through it.
   */
  it('treats a registered graph the finalized index has not indexed yet as retryable, retaining the author\'s accepted authority', async () => {
    const contextGraphId = `${AUTHOR}/unfinalized-author`;
    const expectedNameHash = ethers.keccak256(
      ethers.toUtf8Bytes(contextGraphId),
    ).toLowerCase();
    // The helper defaults to a private graph; this scenario is a PUBLIC one.
    const indexed = {
      ...finalizedAuthoritySnapshot(contextGraphId, [], '0'),
      accessPolicy: 0 as const,
      nameHash: expectedNameHash,
    };
    const readSnapshots = vi.fn(async () => new Map([['9', indexed]]));
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphIdsByNameHashes: vi.fn(async () => new Map()),
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const author = await startAgent({
      name: 'unfinalized-author',
      config: { chainAdapter },
    });
    (author as any).localContextGraphProvenance.recordLocalCreate(contextGraphId);
    author.recordDiscoveredContextGraph(contextGraphId, {
      name: contextGraphId,
      onChainId: '9',
      onChainHash: expectedNameHash,
    });
    // A responsibility (not just a discovered binding) is what the fence,
    // the refresh workload and the operational status all key on.
    author.subscribeToContextGraph(contextGraphId);
    await author.whenRfc64CatalogResponsibilitiesIdleV1();
    const signal = new AbortController().signal;

    // Accepted while the index carries the entry.
    await expect(author.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId, signal))
      .resolves.toMatchObject({ source: 'finalized-chain' });
    const accepted = (author as any).rfc64PublicCatalogServiceV1
      .acceptedPolicySnapshot(NETWORK_ID, contextGraphId);
    expect(accepted).not.toBeNull();
    expect(author.rfc64CatalogAuthorityRefreshFailureReasonV1(contextGraphId)).toBeNull();

    // The finalized index no longer carries the bound id (finality lag).
    readSnapshots.mockResolvedValue(new Map());
    const request = (await author.createRfc64CatalogAuthorityRefreshRequestsV1(
      [contextGraphId],
      signal,
    )).get(contextGraphId);
    await expect(author.reconcileRfc64CatalogAccessAuthorityV1(
      contextGraphId,
      signal,
      request,
    )).rejects.toMatchObject({
      code: 'registered-authority-unfinalized',
      message: expect.stringContaining('no finalized indexed authority'),
    });
    // The recorded reason is what ends a share observer's settlement retries early.
    expect(author.rfc64CatalogAuthorityRefreshFailureReasonV1(contextGraphId))
      .toBe('registered-authority-unfinalized');

    // Retryable, not a denial: authority retained, fence open, not parked.
    expect((author as any).rfc64PublicCatalogServiceV1
      .acceptedPolicySnapshot(NETWORK_ID, contextGraphId)).toEqual(accepted);
    expect(author.resolveRfc64CatalogServingAuthorityV1(contextGraphId))
      .toMatchObject({ active: true });
    const status = (await author.readRfc64CatalogOperationalStatusV1())
      .find((entry) => entry.contextGraphId === contextGraphId);
    expect(status?.authorityState).toBe('resolving');
    expect(status?.authorityState).not.toBe('blocked');
  });

  it('classifies an unresolved private roster as transient, not as a denial', () => {
    // This decision is what keeps the curator authoring: a denial parks the
    // graph `blocked`, closing the only root-scope SWM lane a catalog-selected
    // graph has.
    expect(isRfc64TransientAuthorityRefreshFailureV1('registered-private-roster-unresolved')).toBe(true);
    expect(isRfc64TransientAuthorityRefreshFailureV1('unregistered-private-roster-unresolved')).toBe(true);
    expect(isRfc64TransientAuthorityRefreshFailureV1('registered-authority-unfinalized')).toBe(true);
    expect(isRfc64TransientAuthorityRefreshFailureV1('authority-rpc-circuit-open')).toBe(true);
    // Genuine denials must still fail closed.
    for (const denial of [
      'registered-authority-binding-mismatch',
      'registered-authority-adapter-unsupported',
      'unregistered-owner-unresolved',
      'access-policy-unresolved',
      'catalog-service-unavailable',
      'authority-resolution-failed',
    ]) {
      expect(isRfc64TransientAuthorityRefreshFailureV1(denial)).toBe(false);
    }
  });

  /**
   * On a PRIVATE graph the refresh additionally requires a locally verified
   * lifecycle roster. When that roster is not resolvable YET the refresh used
   * to throw a bare `Error`, which is classified as a denial and parks the
   * graph as `blocked`. That closes the curator's own authoring fence — and on
   * a catalog-selected graph the catalog lane is the ONLY delivery path for
   * root-scope SWM (legacy apply is deliberately closed), so the curator
   * authored zero catalog rows and an RFC-64 matrix cell converged 0/50 SWM
   * rather than slowly. `null` means "not resolvable yet"; a genuine
   * revocation arrives as a resolved, smaller roster and still fails closed.
   */
  it('treats an unresolved private roster as retryable, keeping the author\'s catalog lane open', async () => {
    const contextGraphId = `${AUTHOR}/private-roster-author`;
    const expectedNameHash = ethers.keccak256(
      ethers.toUtf8Bytes(contextGraphId),
    ).toLowerCase();
    // The helper defaults to a PRIVATE graph, which is what this needs.
    const indexed = {
      ...finalizedAuthoritySnapshot(contextGraphId, [], '0'),
      nameHash: expectedNameHash,
    };
    const readSnapshots = vi.fn(async () => new Map([['9', indexed]]));
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphIdsByNameHashes: vi.fn(async () => new Map()),
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const author = await startAgent({
      name: 'private-roster-author',
      config: { chainAdapter },
    });
    (author as any).localContextGraphProvenance.recordLocalCreate(contextGraphId);
    author.recordDiscoveredContextGraph(contextGraphId, {
      name: contextGraphId,
      onChainId: '9',
      onChainHash: expectedNameHash,
    });
    author.subscribeToContextGraph(contextGraphId);
    await author.whenRfc64CatalogResponsibilitiesIdleV1();
    const signal = new AbortController().signal;

    // A resolvable authenticated roster is a precondition of acceptance on a
    // private graph; this fixture has no durable member state of its own.
    const roster = vi
      .spyOn(author as any, 'resolveRfc64VerifiedPrivateRosterV1')
      .mockResolvedValue([AUTHOR.toLowerCase()]);
    await expect(author.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId, signal))
      .resolves.toMatchObject({ source: 'finalized-chain' });
    const accepted = (author as any).rfc64PublicCatalogServiceV1
      .acceptedPolicySnapshot(NETWORK_ID, contextGraphId);
    expect(accepted).not.toBeNull();

    // The authenticated roster stops resolving locally.
    roster.mockResolvedValue(null);
    const request = (await author.createRfc64CatalogAuthorityRefreshRequestsV1(
      [contextGraphId],
      signal,
    )).get(contextGraphId);
    await expect(author.reconcileRfc64CatalogAccessAuthorityV1(
      contextGraphId,
      signal,
      request,
    )).rejects.toMatchObject({ code: 'registered-private-roster-unresolved' });
    expect(roster).toHaveBeenCalled();

    // The accepted lineage survives the failed refresh rather than being
    // cleared, which is what keeps the author's catalog lane usable. (This
    // fixture does not select the graph, so the fence projection itself is
    // asserted by the public sibling above; what is new here is the typed,
    // retryable classification.)
    expect((author as any).rfc64PublicCatalogServiceV1
      .acceptedPolicySnapshot(NETWORK_ID, contextGraphId)).toEqual(accepted);

    // A temporarily open authority RPC circuit is likewise an unavailable
    // read, not evidence of a revoked private graph. Keep the accepted
    // author lineage and allow the next bounded refresh to restore parity.
    roster.mockResolvedValue([AUTHOR.toLowerCase()]);
    vi.spyOn(author as any, 'readRfc64FinalizedAuthoritySnapshotEvidenceV1')
      .mockRejectedValueOnce(new Rfc64AuthorityRpcCircuitOpenErrorV1(
        Date.now() + 1_000,
        1_000,
      ));
    await expect(author.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId, signal))
      .rejects.toMatchObject({ code: 'RFC64_AUTHORITY_RPC_CIRCUIT_OPEN' });
    expect((author as any).rfc64PublicCatalogServiceV1
      .acceptedPolicySnapshot(NETWORK_ID, contextGraphId)).toEqual(accepted);
  });

  it('keeps a replica fail-closed but retryable through the same finality lag (no retained seed, not parked)', async () => {
    const contextGraphId = `${AUTHOR}/unfinalized-replica`;
    const expectedNameHash = ethers.keccak256(
      ethers.toUtf8Bytes(contextGraphId),
    ).toLowerCase();
    // The helper defaults to a private graph; this scenario is a PUBLIC one.
    const indexed = {
      ...finalizedAuthoritySnapshot(contextGraphId, [], '0'),
      accessPolicy: 0 as const,
      nameHash: expectedNameHash,
    };
    const readSnapshots = vi.fn(async () => new Map([['9', indexed]]));
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        resolveFinalizedContextGraphIdsByNameHashes: vi.fn(async () => new Map()),
        readContextGraphAuthorityIndexSnapshots: readSnapshots,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const replica = await startAgent({
      name: 'unfinalized-replica',
      config: { chainAdapter },
    });
    // NOT the author of record: no recordLocalCreate.
    replica.recordDiscoveredContextGraph(contextGraphId, {
      name: contextGraphId,
      onChainId: '9',
      onChainHash: expectedNameHash,
    });
    replica.subscribeToContextGraph(contextGraphId);
    await replica.whenRfc64CatalogResponsibilitiesIdleV1();
    const signal = new AbortController().signal;
    await expect(replica.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId, signal))
      .resolves.toMatchObject({ source: 'finalized-chain' });

    readSnapshots.mockResolvedValue(new Map());
    const request = (await replica.createRfc64CatalogAuthorityRefreshRequestsV1(
      [contextGraphId],
      signal,
    )).get(contextGraphId);
    await expect(replica.reconcileRfc64CatalogAccessAuthorityV1(
      contextGraphId,
      signal,
      request,
    )).rejects.toMatchObject({ code: 'registered-authority-unfinalized' });

    // A replica does not get to keep serving on a stale acceptance ...
    expect(replica.resolveRfc64CatalogServingAuthorityV1(contextGraphId))
      .toMatchObject({ active: false });
    // ... but it is left retryable rather than parked as blocked.
    const status = (await replica.readRfc64CatalogOperationalStatusV1())
      .find((entry) => entry.contextGraphId === contextGraphId);
    expect(status?.authorityState).toBe('resolving');
  });

  it('gates indexed private responsibility and authority on verified membership', async () => {
    const contextGraphId = `${AUTHOR}/indexed-private-responsibility`;
    const indexedSnapshot = finalizedAuthoritySnapshot(
      contextGraphId,
      [AUTHOR, MEMBER],
      '0',
    );
    const readPolicies = vi.fn(async (
      contextGraphIds: readonly ContextGraphAuthorityIndexId[],
    ) => new Map(contextGraphIds.map((contextGraphAuthorityIndexId) => [
      contextGraphAuthorityIndexId,
      indexedSnapshot,
    ])));
    const chainAdapter = Object.assign(new NoChainAdapter(), {
      contextGraphAuthorityIndexRevisionReader: {
        readContextGraphAuthorityIndexSnapshots: readPolicies,
        readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
        whenIdle: vi.fn(async () => undefined),
      },
    });
    const edge = await startAgent({
      name: 'indexed-private-responsibility',
      config: {
        chainAdapter,
        rfc64CatalogAccessPolicyAuthority: {
          localAgentAddress: MEMBER,
          resolveRemoteAgentAddress: async () => null,
        },
      },
    });
    (edge as any).defaultAgentAddress = MEMBER;
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);
    const legacyPolicy = vi.spyOn(edge, 'getContextGraphOnChainPolicy')
      .mockRejectedValue(new Error('indexed private policy must not use current RPC state'));
    const hasMembership = vi.spyOn(edge, 'hasRfc64VerifiedPrivateMembershipV1')
      .mockResolvedValue(false);
    vi.spyOn(edge, 'resolveRfc64VerifiedPrivateRosterV1')
      .mockResolvedValue([AUTHOR, MEMBER]);
    vi.spyOn(edge, 'readRfc64PrivateRosterVersionV1').mockResolvedValue('1');
    vi.spyOn(edge, 'getCgMeta').mockResolvedValue({
      ...(await edge.getCgMeta(contextGraphId)),
      revokedAgents: [],
    });
    vi.spyOn(edge, 'requestRfc64CatalogHeadReplaysFromConnectedPeersV1')
      .mockResolvedValue(Object.freeze({ requested: 0, failed: 0 }));

    edge.subscribeToContextGraph(contextGraphId);
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    const subscription = edge.getSubscribedContextGraphs().get(contextGraphId);
    expect(subscription).toBeDefined();
    (edge as any).bindSubscriptionOnChainId(contextGraphId, subscription, '9');
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();

    expect(readPolicies).toHaveBeenCalled();
    expect(hasMembership).toHaveBeenCalledWith(contextGraphId);
    expect(legacyPolicy).not.toHaveBeenCalled();
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual([]);
    expect((edge as any).rfc64PublicCatalogServiceV1.acceptedPolicySnapshot(
      NETWORK_ID,
      contextGraphId,
    )).toBeNull();
    expect(edge.resolveRfc64CatalogServingAuthorityV1(contextGraphId))
      .toMatchObject({ active: false, track2Enabled: false });

    hasMembership.mockResolvedValue(true);
    await expect(edge.reconcileRfc64CatalogResponsibilityV1(contextGraphId))
      .resolves.toMatchObject({
        active: true,
        responsibilityReason: 'private-membership',
      });

    expect(edge.readRfc64CatalogResponsibilitiesV1()).toContainEqual(
      expect.objectContaining({
        contextGraphId,
        responsibilityReason: 'private-membership',
        active: true,
        mode: 'catalog',
      }),
    );
    expect(edge.resolveRfc64CatalogServingAuthorityV1(contextGraphId))
      .toMatchObject({ active: true, track2Enabled: true });
    expect((edge as any).rfc64PublicCatalogServiceV1.acceptedPolicySnapshot(
      NETWORK_ID,
      contextGraphId,
    )).toMatchObject({
      policy: { accessPolicy: 1 },
      roster: {
        members: expect.arrayContaining([
          expect.objectContaining({ agentAddress: MEMBER }),
        ]),
      },
    });
    expect(legacyPolicy).not.toHaveBeenCalled();
  });

  it('retains a public chain event that arrives before the cleartext subscription', async () => {
    const contextGraphId = `${AUTHOR}/public-chain-event-first`;
    const wireId = ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase();
    const edge = await startAgent({ name: 'public-chain-event-first' });
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue(null);
    vi.spyOn(edge, 'getContextGraphOnChainPolicy').mockResolvedValue({
      accessPolicy: 0,
      publishPolicy: 0,
    });
    vi.spyOn(edge, 'reconcileRfc64CatalogAccessAuthorityV1').mockResolvedValue(null);
    const internals = edge as any;

    // Mirror the live ordering from a cold Edge: finalized ContextGraphCreated
    // is observed before the user supplies the matching human-readable id.
    expect(internals.stageOnChainContextGraphBindingFromNameHash(
      wireId,
      '3',
      { persist: false },
    )).toBe(wireId);
    expect(edge.getSubscribedContextGraphs().get(wireId)).toMatchObject({
      subscribed: false,
      onChainId: '3',
      onChainHash: wireId,
    });

    edge.subscribeToContextGraph(contextGraphId);
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();

    expect(edge.getSubscribedContextGraphs().has(wireId)).toBe(false);
    expect(edge.getSubscribedContextGraphs().get(contextGraphId)).toMatchObject({
      subscribed: true,
      onChainId: '3',
      onChainHash: wireId,
    });
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual([
      expect.objectContaining({
        contextGraphId,
        responsibilityReason: 'edge-subscription',
        mode: 'catalog',
        selectionSource: 'default',
      }),
    ]);
  });

  it('promotes a chain-discovered private wire placeholder to the admitted local identity', async () => {
    const contextGraphId = `${AUTHOR}/private-wire-promotion`;
    const wireId = ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase();
    const edge = await startAgent({ name: 'private-wire-promotion' });
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue('private');
    vi.spyOn(edge, 'hasRfc64VerifiedPrivateMembershipV1').mockResolvedValue(true);
    const internals = edge as any;

    // Mirror the private ContextGraphCreated path: before admission the Edge
    // knows only the curator-committed wire id and numeric chain id.
    internals.setContextGraphSubscription(wireId, {
      subscribed: false,
      synced: false,
      onChainHash: wireId,
      pendingMeta: true,
    }, { persist: false });
    expect(internals.bindOnChainContextGraphIdFromNameHash(
      wireId,
      '3',
      { persist: false },
    )).toBe(wireId);
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual([
      expect.objectContaining({
        contextGraphId: wireId,
        responsibilityReason: 'private-membership',
      }),
    ]);

    // A trusted join approval supplies the matching human id. The canonical
    // setter must carry its chain binding forward and retire the placeholder,
    // including its RFC-64 responsibility.
    internals.setContextGraphSubscription(contextGraphId, {
      subscribed: true,
      synced: false,
      pendingMeta: true,
      metaSynced: false,
    }, { persist: false });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();

    expect(edge.getSubscribedContextGraphs().has(wireId)).toBe(false);
    expect(edge.getSubscribedContextGraphs().get(contextGraphId)).toMatchObject({
      subscribed: true,
      onChainId: '3',
      onChainHash: wireId,
    });
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual([
      expect.objectContaining({
        contextGraphId,
        responsibilityReason: 'private-membership',
        mode: 'catalog',
        selectionSource: 'default',
      }),
    ]);
  });

  it('requires verified current membership for private responsibility', async () => {
    const privateContextGraphId = `${AUTHOR}/private-responsibility`;
    const edge = await startAgent({ name: 'private-responsibility' });
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue('private');
    const hasMembership = vi.spyOn(edge, 'hasRfc64VerifiedPrivateMembershipV1')
      .mockResolvedValue(false);

    edge.subscribeToContextGraph(privateContextGraphId);
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual([]);
    expect(hasMembership).toHaveBeenCalledWith(privateContextGraphId);

    hasMembership.mockResolvedValue(true);
    await edge.reconcileRfc64CatalogResponsibilityV1(privateContextGraphId);
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual([
      expect.objectContaining({
        contextGraphId: privateContextGraphId,
        responsibilityReason: 'private-membership',
        mode: 'catalog',
        selectionSource: 'default',
      }),
    ]);
  });

  it('preserves active responsibility when a refresh owner is cancelled', async () => {
    const contextGraphId = `${AUTHOR}/cancelled-responsibility-refresh`;
    const edge = await startAgent({ name: 'cancelled-responsibility-refresh' });
    const accessPolicy = vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue('public');
    edge.subscribeToContextGraph(contextGraphId);
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toContainEqual(
      expect.objectContaining({ contextGraphId, active: true, mode: 'catalog' }),
    );

    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
    accessPolicy.mockImplementation(async () => {
      const signal = activeRpcRequestAbortSignal();
      if (signal === undefined) throw new Error('refresh did not bind its owner signal');
      notifyStarted();
      await new Promise<never>((_resolve, reject) => {
        const rejectAbort = () => reject(signal.reason);
        signal.addEventListener('abort', rejectAbort, { once: true });
        if (signal.aborted) rejectAbort();
      });
      return 'public';
    });
    const owner = new AbortController();
    const refresh = withRpcRequestContext({ signal: owner.signal }, () => (
      edge.reconcileRfc64CatalogResponsibilityV1(contextGraphId)
    ));
    await started;
    const reason = new Error('superseded responsibility refresh');
    owner.abort(reason);
    await expect(refresh).rejects.toBe(reason);
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toContainEqual(
      expect.objectContaining({ contextGraphId, active: true, mode: 'catalog' }),
    );
  });

  it('derives private responsibility from authenticated DKG ACL state, not a stale RFC-64 roster', async () => {
    const contextGraphId = `${AUTHOR}/private-roster-bootstrap` as ContextGraphIdV1;
    const edge = await startAgent({ name: 'private-roster-bootstrap' });
    (edge as any).defaultAgentAddress = MEMBER;
    vi.spyOn(edge, 'resolveRfc64PrivateReadRosterV1').mockReturnValue([AUTHOR]);
    await expect(edge.canReadContextGraph(contextGraphId, {
      allowSubscriptionFallback: false,
    })).resolves.toBe(false);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue('private');
    const confirmedMeta = vi.spyOn(edge, 'hasConfirmedMetaState').mockResolvedValue(false);
    const recoveryGate = vi.spyOn(edge, 'getMemberRecoveryRosterSource')
      .mockResolvedValue([AUTHOR, MEMBER]);
    await expect(edge.resolveRfc64VerifiedPrivateRosterV1(contextGraphId))
      .resolves.toBeNull();
    expect(recoveryGate).not.toHaveBeenCalled();

    confirmedMeta.mockResolvedValue(true);
    recoveryGate.mockRejectedValueOnce(new Error('member recovery gate unavailable'));
    await expect(edge.resolveRfc64VerifiedPrivateRosterV1(contextGraphId))
      .resolves.toBeNull();
    recoveryGate.mockResolvedValue([AUTHOR]);
    await expect(edge.hasRfc64VerifiedPrivateMembershipV1(contextGraphId))
      .resolves.toBe(false);
    recoveryGate.mockResolvedValue([AUTHOR, MEMBER]);
    await expect(edge.hasRfc64VerifiedPrivateMembershipV1(contextGraphId))
      .resolves.toBe(true);
    recoveryGate.mockClear();

    edge.subscribeToContextGraph(contextGraphId);
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();

    expect(recoveryGate).toHaveBeenCalledWith(contextGraphId);
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual([
      expect.objectContaining({
        contextGraphId,
        responsibilityReason: 'private-membership',
        active: true,
      }),
    ]);
  });

  it('keeps tenant SWM authority when an external API agent joins the Program graph', async () => {
    const contextGraphId = `${AUTHOR}/tenant-program-with-api-caller` as ContextGraphIdV1;
    const tenant = await startAgent({
      name: 'tenant-program-with-api-caller',
      config: custodialAuthorConfig(),
    });
    const idenerWallet = new ethers.Wallet(`0x${'65'.repeat(32)}`);
    const idener = idenerWallet.address.toLowerCase();
    const encryption = agentFromPrivateKey(idenerWallet.privateKey, 'external-recipient').workspaceEncryptionKeys[0];
    await tenant.registerAgent('idener-api-caller', {
      publicKey: idenerWallet.signingKey.publicKey,
      publicEncryptionKey: encryption.publicEncryptionKey,
      encryptionKeyProof: encryption.encryptionKeyProof,
    });
    expect(tenant.getLocalAgentMode(idener)).toBe('self-sovereign');
    expect(tenant.getCustodialAgentPrivateKey(idener)).toBeUndefined();
    await tenant.createContextGraph({
      id: contextGraphId, name: 'Tenant Program graph', accessPolicy: 1,
      callerAgentAddress: AUTHOR,
    });
    await tenant.inviteAgentToContextGraph(contextGraphId, idener, AUTHOR);
    await tenant.whenRfc64CatalogResponsibilitiesIdleV1();

    // API registration is not a second identity for operating this node.
    await expect(tenant.resolveRfc64CatalogLocalAgentAddressV1(contextGraphId))
      .resolves.toBe(AUTHOR);
    expect(tenant.readRfc64CatalogResponsibilitiesV1()).toContainEqual(
      expect.objectContaining({ contextGraphId, active: true, responsibilityReason: 'private-membership' }),
    );
    // Normal create/invite reconciliation must establish authority itself;
    // no manual policy acceptance or forced bootstrap is needed for the read.
    await expect(tenant.canUseSharedMemoryForContextGraph(contextGraphId, { callerAgentAddress: AUTHOR }))
      .resolves.toBe(true);
    expect(await tenant.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId))
      .toMatchObject({ source: 'owner-signed-unregistered' });
    await expect(tenant.canUseSharedMemoryForContextGraph(contextGraphId, { callerAgentAddress: idener }))
      .resolves.toBe(true);
    await expect(tenant.canUseSharedMemoryForContextGraph(contextGraphId, { callerAgentAddress: NONMEMBER }))
      .resolves.toBe(false);

    await tenant.removeAgentFromContextGraph(contextGraphId, idener, AUTHOR);
    await tenant.whenRfc64CatalogResponsibilitiesIdleV1();
    await expect(tenant.canUseSharedMemoryForContextGraph(contextGraphId, { callerAgentAddress: idener }))
      .resolves.toBe(false);
    await expect(tenant.canUseSharedMemoryForContextGraph(contextGraphId, { callerAgentAddress: AUTHOR }))
      .resolves.toBe(true);
  });

  it('does not infer node membership from a registered external agent alone', async () => {
    const contextGraphId = `${AUTHOR}/external-api-member-only` as ContextGraphIdV1;
    const tenant = await startAgent({ name: 'external-api-member-only', config: custodialAuthorConfig() });
    const remote = new ethers.Wallet(`0x${'65'.repeat(32)}`);
    const member = remote.address.toLowerCase() as EvmAddressV1;
    await tenant.registerAgent('external-member', { publicKey: remote.signingKey.publicKey });
    vi.spyOn(tenant, 'resolveRfc64VerifiedPrivateRosterV1').mockResolvedValue([member]);
    await expect(tenant.resolveRfc64CatalogLocalAgentAddressV1(contextGraphId))
      .resolves.toBeNull();
    await expect(tenant.hasRfc64VerifiedPrivateMembershipV1(contextGraphId))
      .resolves.toBe(false);

    // A separate authenticated graph-specific selection remains authoritative.
    (tenant as any).localApprovedAgentByCG.set(contextGraphId, member);
    await expect(tenant.resolveRfc64CatalogLocalAgentAddressV1(contextGraphId))
      .resolves.toBe(member);
    vi.mocked(tenant.resolveRfc64VerifiedPrivateRosterV1).mockResolvedValue([AUTHOR]);
    await expect(tenant.resolveRfc64CatalogLocalAgentAddressV1(contextGraphId))
      .resolves.toBe(AUTHOR);
  });

  it('selects a non-default private local agent per Context Graph and fails closed on ambiguity', async () => {
    const contextGraphId = `${AUTHOR}/private-non-default-local-agent` as ContextGraphIdV1;
    const edge = await startAgent({ name: 'private-non-default-local-agent' });
    (edge as any).defaultAgentAddress = AUTHOR;
    vi.spyOn(edge, 'listLocalAgents').mockReturnValue([
      { agentAddress: AUTHOR, mode: 'custodial' },
      { agentAddress: MEMBER, mode: 'custodial' },
    ] as ReturnType<DKGAgent['listLocalAgents']>);
    vi.spyOn(edge, 'hasConfirmedMetaState').mockResolvedValue(true);
    const recoveryGate = vi.spyOn(edge, 'getMemberRecoveryRosterSource')
      .mockResolvedValue([MEMBER]);
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue('private');

    await expect(edge.resolveRfc64CatalogLocalAgentAddressV1(contextGraphId))
      .resolves.toBe(MEMBER);
    edge.subscribeToContextGraph(contextGraphId);
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toContainEqual(
      expect.objectContaining({
        contextGraphId,
        responsibilityReason: 'private-membership',
        active: true,
      }),
    );

    recoveryGate.mockResolvedValue([AUTHOR, MEMBER]);
    await expect(edge.resolveRfc64CatalogLocalAgentAddressV1(contextGraphId))
      .resolves.toBeNull();
    await edge.reconcileRfc64CatalogResponsibilityV1(contextGraphId);
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual([]);

    (edge as any).localApprovedAgentByCG.set(contextGraphId, MEMBER);
    await expect(edge.resolveRfc64CatalogLocalAgentAddressV1(contextGraphId))
      .resolves.toBe(MEMBER);
    await edge.reconcileRfc64CatalogResponsibilityV1(contextGraphId);
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toContainEqual(
      expect.objectContaining({
        contextGraphId,
        responsibilityReason: 'private-membership',
        active: true,
      }),
    );
  });

  it('binds private catalog peers from verified join credentials without profile gossip', async () => {
    const contextGraphId = `${AUTHOR}/private-peer-binding` as ContextGraphIdV1;
    const curatorPeerId = '12D3KooWVerifiedPrivateCurator';
    const memberPeerId = '12D3KooWVerifiedPrivateMember';
    const edge = await startAgent({ name: 'private-peer-binding' });
    const profile = vi.spyOn(edge, 'findAgentByPeerId').mockResolvedValue(null);
    vi.spyOn(edge, 'hasConfirmedMetaState').mockResolvedValue(true);
    const delegateePeers = vi.spyOn(edge, 'getContextGraphAllowedDelegateePeers')
      .mockResolvedValue(new Map([[MEMBER, [memberPeerId]]]));

    await expect(edge.resolveRfc64CatalogRemoteAgentAddressV1(
      memberPeerId,
      contextGraphId,
    )).resolves.toBe(MEMBER);

    // A generic profile can arrive after the private delegatee binding and
    // name another local agent. It must not replace the graph-scoped identity.
    profile.mockResolvedValue({ agentAddress: AUTHOR } as never);
    await expect(edge.resolveRfc64CatalogRemoteAgentAddressV1(
      memberPeerId,
      contextGraphId,
    )).resolves.toBe(MEMBER);
    profile.mockResolvedValue(null);

    delegateePeers.mockResolvedValue(new Map());
    (edge as any).localApprovedAgentByCG.set(contextGraphId, MEMBER);
    const requesterState = vi.spyOn(edge, 'readRequesterJoinRequestState')
      .mockResolvedValue({
        status: 'approved',
        requestGeneration: `0x${'11'.repeat(32)}`,
        curatorPeerId,
        curatorAgentAddress: AUTHOR,
        curatorAuthorityEra: '0',
      });
    const currentCuratorBinding = vi.spyOn(
      edge,
      'readRfc64CurrentCuratorAuthorityBindingV1',
    ).mockResolvedValue({ agentAddress: AUTHOR, authorityEra: '0' });
    await expect(edge.resolveRfc64CatalogRemoteAgentAddressV1(
      curatorPeerId,
      contextGraphId,
    )).resolves.toBe(AUTHOR);
    profile.mockResolvedValue({ agentAddress: MEMBER } as never);
    await expect(edge.resolveRfc64CatalogRemoteAgentAddressV1(
      curatorPeerId,
      contextGraphId,
    )).resolves.toBe(AUTHOR);
    profile.mockResolvedValue(null);

    currentCuratorBinding.mockResolvedValue({ agentAddress: MEMBER, authorityEra: '1' });
    await expect(edge.resolveRfc64CatalogRemoteAgentAddressV1(
      curatorPeerId,
      contextGraphId,
    )).resolves.toBeNull();
    currentCuratorBinding.mockResolvedValue({ agentAddress: AUTHOR, authorityEra: '0' });

    requesterState.mockResolvedValue({
      status: 'pending',
      requestGeneration: `0x${'11'.repeat(32)}`,
      curatorPeerId,
    });
    await expect(edge.resolveRfc64CatalogRemoteAgentAddressV1(
      curatorPeerId,
      contextGraphId,
    )).resolves.toBeNull();
    requesterState.mockResolvedValue({
      status: 'approved',
      requestGeneration: `0x${'11'.repeat(32)}`,
      curatorPeerId: '12D3KooWDifferentCurator',
    });
    await expect(edge.resolveRfc64CatalogRemoteAgentAddressV1(
      curatorPeerId,
      contextGraphId,
    )).resolves.toBeNull();

    delegateePeers.mockResolvedValue(new Map([
      [MEMBER, [memberPeerId]],
      [AUTHOR, [memberPeerId]],
    ]));
    profile.mockResolvedValue({ agentAddress: MEMBER } as never);
    await expect(edge.resolveRfc64CatalogRemoteAgentAddressV1(
      memberPeerId,
      contextGraphId,
    )).resolves.toBeNull();

    // Transient failures in graph-scoped binding reads must not manufacture
    // an identity when no verified profile can supply one.
    profile.mockResolvedValue(null);
    delegateePeers.mockRejectedValueOnce(new Error('delegatee roster unavailable'));
    await expect(edge.resolveRfc64CatalogRemoteAgentAddressV1(
      curatorPeerId,
      contextGraphId,
    )).resolves.toBeNull();

    delegateePeers.mockResolvedValue(new Map());
    requesterState.mockRejectedValueOnce(new Error('join state unavailable'));
    await expect(edge.resolveRfc64CatalogRemoteAgentAddressV1(
      curatorPeerId,
      contextGraphId,
    )).resolves.toBeNull();

    requesterState.mockResolvedValue({
      status: 'approved',
      requestGeneration: `0x${'11'.repeat(32)}`,
      curatorPeerId,
      curatorAgentAddress: AUTHOR,
      curatorAuthorityEra: '0',
    });
    currentCuratorBinding.mockRejectedValueOnce(new Error('curator binding unavailable'));
    await expect(edge.resolveRfc64CatalogRemoteAgentAddressV1(
      curatorPeerId,
      contextGraphId,
    )).resolves.toBeNull();
  });

  it('merges an authenticated lifecycle roster into finalized registered authority', async () => {
    const contextGraphId = `${AUTHOR}/registered-private-roster` as ContextGraphIdV1;
    const chainAdapter = chainWithFinalizedAuthority(finalizedAuthoritySnapshot(
      contextGraphId,
      [AUTHOR],
      '0',
    ));
    const edge = await startAgent({
      name: 'registered-private-roster',
      config: {
        chainAdapter,
        rfc64CatalogAccessPolicyAuthority: {
          localAgentAddress: MEMBER,
          resolveRemoteAgentAddress: async () => null,
        },
      },
    });
    (edge as any).defaultAgentAddress = MEMBER;
    vi.spyOn(edge, 'getContextGraphOnChainId').mockResolvedValue('9');
    vi.spyOn(edge, 'hasConfirmedMetaState').mockResolvedValue(true);
    vi.spyOn(edge, 'getMemberRecoveryRosterSource').mockResolvedValue([AUTHOR, MEMBER]);
    vi.spyOn(edge, 'readRfc64PrivateRosterVersionV1').mockResolvedValue('1788482000000');
    vi.spyOn(edge, 'requestRfc64CatalogHeadReplaysFromConnectedPeersV1')
      .mockResolvedValue(Object.freeze({ requested: 0, failed: 0 }));

    const authority = await edge.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId);

    expect(authority?.roster).toMatchObject({
      version: '1788482000000',
      members: [
        { agentAddress: MEMBER, roles: ['holder', 'provider'] },
        { agentAddress: AUTHOR, roles: ['holder', 'provider'] },
      ].sort((left, right) => left.agentAddress.localeCompare(right.agentAddress)),
    });
    expect(edge.resolveRfc64PrivateReadRosterV1(contextGraphId))
      .toEqual([MEMBER, AUTHOR].sort());
  });

  it('binds registered hash-only subscriptions to their explicit chain commitment', async () => {
    const wireId = `0x${'91'.repeat(32)}` as ContextGraphIdV1;
    const snapshot = Object.freeze({
      ...finalizedAuthoritySnapshot('cleartext-name-not-known-here', [], '0'),
      accessPolicy: 0 as const,
      publishPolicy: 1 as const,
      publishAuthority: null,
      publishAuthorityAccountId: '0',
      participantAgents: Object.freeze([]),
      nameHash: wireId,
    });
    const core = await startAgent({
      name: 'registered-hash-only-authority',
      config: {
        nodeRole: 'core',
        chainAdapter: chainWithFinalizedAuthority(snapshot),
        rfc64CatalogDeploymentProfile: DEPLOYMENT,
      },
    });
    vi.spyOn(core, 'getExplicitAccessPolicy').mockResolvedValue(null);
    vi.spyOn(core, 'getContextGraphOnChainPolicy').mockResolvedValue({
      accessPolicy: 0,
      publishPolicy: 1,
    });
    vi.spyOn(core, 'requestRfc64CatalogHeadReplaysFromConnectedPeersV1')
      .mockResolvedValue(Object.freeze({ requested: 0, failed: 0 }));
    const internals = core as any;
    expect(internals.stageOnChainContextGraphBindingFromNameHash(
      wireId,
      '9',
      { persist: false },
    )).toBe(wireId);
    const staged = core.getSubscribedContextGraphs().get(wireId);
    internals.setContextGraphSubscription(wireId, {
      ...staged,
      coreHosted: true,
    }, { persist: false });
    await core.whenRfc64CatalogResponsibilitiesIdleV1();

    await expect(core.readRfc64CurrentCuratorAuthorityBindingV1(wireId))
      .resolves.toEqual({ agentAddress: AUTHOR, authorityEra: '0' });
    await expect(core.reconcileRfc64CatalogAccessAuthorityV1(wireId))
      .resolves.toMatchObject({ policy: { contextGraphId: wireId } });
    expect(core.resolveRfc64CatalogServingAuthorityV1(wireId))
      .toMatchObject({ active: true, track2Enabled: true });

    const hashShapedCleartext = `0x${'92'.repeat(32)}` as ContextGraphIdV1;
    const cleartextCommitment = ethers.keccak256(
      ethers.toUtf8Bytes(hashShapedCleartext),
    ).toLowerCase();
    const cleartextSnapshot = Object.freeze({
      ...snapshot,
      contextGraphId: '10',
      nameHash: cleartextCommitment,
    });
    const cleartextCore = await startAgent({
      name: 'registered-hash-shaped-cleartext-authority',
      config: {
        nodeRole: 'core',
        chainAdapter: chainWithFinalizedAuthority(cleartextSnapshot),
        rfc64CatalogDeploymentProfile: DEPLOYMENT,
      },
    });
    vi.spyOn(cleartextCore, 'requestRfc64CatalogHeadReplaysFromConnectedPeersV1')
      .mockResolvedValue(Object.freeze({ requested: 0, failed: 0 }));
    (cleartextCore as any).setContextGraphSubscription(hashShapedCleartext, {
      subscribed: false,
      synced: false,
      coreHosted: true,
      onChainId: '10',
    }, { persist: false });
    await cleartextCore.whenRfc64CatalogResponsibilitiesIdleV1();
    await expect(cleartextCore.readRfc64CurrentCuratorAuthorityBindingV1(
      hashShapedCleartext,
    )).resolves.toEqual({ agentAddress: AUTHOR, authorityEra: '0' });
    await expect(cleartextCore.reconcileRfc64CatalogAccessAuthorityV1(
      hashShapedCleartext,
    )).resolves.toMatchObject({ policy: { contextGraphId: hashShapedCleartext } });
  });

  it('rejects a registered authority whose final merged roster exceeds 256 members', async () => {
    const contextGraphId = `${AUTHOR}/registered-private-roster-overflow` as ContextGraphIdV1;
    const chainMembers = Array.from({ length: 256 }, (_, index) => (
      `0x${(index + 1).toString(16).padStart(40, '0')}` as EvmAddressV1
    ));
    const localMember = '0x0000000000000000000000000000000000000101' as EvmAddressV1;
    const edge = await startAgent({
      name: 'registered-private-roster-overflow',
      config: {
        chainAdapter: chainWithFinalizedAuthority(finalizedAuthoritySnapshot(
          contextGraphId,
          chainMembers,
          '0',
        )),
        rfc64CatalogAccessPolicyAuthority: {
          localAgentAddress: localMember,
          resolveRemoteAgentAddress: async () => null,
        },
      },
    });
    vi.spyOn(edge, 'getContextGraphOnChainId').mockResolvedValue('9');
    vi.spyOn(edge, 'hasConfirmedMetaState').mockResolvedValue(true);
    vi.spyOn(edge, 'getMemberRecoveryRosterSource').mockResolvedValue([localMember]);
    vi.spyOn(edge, 'readRfc64PrivateRosterVersionV1').mockResolvedValue('1');

    await expect(edge.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId))
      .rejects.toThrow(/member roster cannot exceed 256/u);
  });

  it('does not re-add a locally revoked participant from a finalized chain snapshot', async () => {
    const contextGraphId = `${AUTHOR}/registered-private-revocation` as ContextGraphIdV1;
    const chainAdapter = chainWithFinalizedAuthority(finalizedAuthoritySnapshot(
      contextGraphId,
      [AUTHOR, MEMBER],
      '6',
    ));
    const edge = await startAgent({
      name: 'registered-private-revocation',
      config: {
        chainAdapter,
        rfc64CatalogAccessPolicyAuthority: {
          localAgentAddress: AUTHOR,
          resolveRemoteAgentAddress: async () => null,
        },
      },
    });
    vi.spyOn(edge, 'getContextGraphOnChainId').mockResolvedValue('9');
    vi.spyOn(edge, 'hasConfirmedMetaState').mockResolvedValue(true);
    vi.spyOn(edge, 'getMemberRecoveryRosterSource').mockResolvedValue([AUTHOR]);
    vi.spyOn(edge, 'getCgMeta').mockResolvedValue({
      ...(await edge.getCgMeta(contextGraphId)),
      revokedAgents: [MEMBER],
    });
    vi.spyOn(edge, 'readRfc64PrivateRosterVersionV1').mockResolvedValue('7');
    vi.spyOn(edge, 'requestRfc64CatalogHeadReplaysFromConnectedPeersV1')
      .mockResolvedValue(Object.freeze({ requested: 0, failed: 0 }));

    const authority = await edge.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId);

    expect(authority?.roster?.members.map(({ agentAddress }) => agentAddress))
      .toEqual([AUTHOR]);
    expect(edge.resolveRfc64PrivateReadRosterV1(contextGraphId)).toEqual([AUTHOR]);
  });

  it('rotates the private authority generation on ordinary invite and removal', async () => {
    const contextGraphId = `${AUTHOR}/private-roster-rotation` as ContextGraphIdV1;
    const curator = await startAgent({
      name: 'private-roster-rotation',
      config: {
        rfc64CatalogAccessPolicyAuthority: {
          localAgentAddress: AUTHOR,
          resolveRemoteAgentAddress: async () => null,
        },
      },
    });
    (curator as any).defaultAgentAddress = AUTHOR;
    await curator.createContextGraph({
      id: contextGraphId,
      name: 'Private roster rotation',
      accessPolicy: 1,
      callerAgentAddress: AUTHOR,
    });
    expect(await curator.readRfc64PrivateRosterVersionV1(contextGraphId)).toBe('0');

    const recipient = agentFromPrivateKey(ethers.Wallet.createRandom().privateKey, 'recipient');
    const member = recipient.agentAddress.toLowerCase() as EvmAddressV1;
    await (curator as any).persistAgentToStore(recipient);
    await curator.inviteAgentToContextGraph(contextGraphId, member, AUTHOR);
    const admittedVersion = BigInt(
      await curator.readRfc64PrivateRosterVersionV1(contextGraphId),
    );
    expect(admittedVersion).toBeGreaterThan(0n);
    expect(curator.resolveRfc64PrivateReadRosterV1(contextGraphId))
      .toEqual([member, AUTHOR].sort());

    await curator.removeAgentFromContextGraph(contextGraphId, member, AUTHOR);
    expect(BigInt(await curator.readRfc64PrivateRosterVersionV1(contextGraphId)))
      .toBeGreaterThan(admittedVersion);
    expect(curator.resolveRfc64PrivateReadRosterV1(contextGraphId)).toEqual([AUTHOR]);
  });

  it('uses only confirmed own metadata for a local-first private roster during catalog rotation', async () => {
    const contextGraphId = `${AUTHOR}/local-first-roster-rotation` as ContextGraphIdV1;
    const curator = await startAgent({ name: 'local-first-roster-rotation' });
    (curator as any).defaultAgentAddress = AUTHOR;
    await curator.createContextGraph({
      id: contextGraphId,
      name: 'Local-first private roster',
      accessPolicy: 1,
      callerAgentAddress: AUTHOR,
    });
    const recipient = agentFromPrivateKey(ethers.Wallet.createRandom().privateKey, 'recipient');
    const member = recipient.agentAddress.toLowerCase() as EvmAddressV1;
    await (curator as any).persistAgentToStore(recipient);
    await curator.inviteAgentToContextGraph(contextGraphId, member, AUTHOR);
    expect(await curator.hasConfirmedMetaState(contextGraphId)).toBe(true);
    expect(await curator.isLocalFirstUnregisteredContextGraph(contextGraphId)).toBe(true);

    const generalRecovery = vi.spyOn(curator, 'getMemberRecoveryRosterSource')
      .mockRejectedValue(new Error('catalog policy is rotating'));
    vi.spyOn(curator, 'getLocalMetadataMemberRecoveryGate')
      .mockResolvedValue([AUTHOR, member, NONMEMBER]);
    await expect(curator.resolveRfc64VerifiedPrivateRosterV1(contextGraphId))
      .resolves.toEqual([AUTHOR, member].sort());
    expect(generalRecovery).not.toHaveBeenCalled();
  });

  it('replays an approved private catalog only to a member of its accepted roster', async () => {
    const contextGraphId = `${AUTHOR}/approved-catalog-replay` as ContextGraphIdV1;
    const curator = await startAgent({ name: 'approved-catalog-replay' });
    const policyDigest = `0x${'ab'.repeat(32)}` as Digest32V1;
    vi.spyOn(curator, 'readAcceptedRfc64CatalogAccessSnapshotV1').mockReturnValue({
      policy: { networkId: NETWORK_ID, contextGraphId, accessPolicy: 1 },
      policyDigest,
      roster: { members: [{ agentAddress: MEMBER }] },
    } as any);
    const replay = vi.spyOn(curator, 'reannounceRfc64CatalogHeadsToPeerV1')
      .mockResolvedValue(Object.freeze({ announced: 1, failed: 0, manifest: Object.freeze([]) }));

    await expect(curator.reannounceRfc64CatalogAfterJoinApprovalV1(
      contextGraphId, NONMEMBER, 'nonmember-peer',
    )).resolves.toBe(false);
    expect(replay).not.toHaveBeenCalled();
    await expect(curator.reannounceRfc64CatalogAfterJoinApprovalV1(
      contextGraphId, MEMBER, 'member-peer',
    )).resolves.toBe(true);
    expect(replay).toHaveBeenCalledWith('member-peer', expect.objectContaining({
      networkId: NETWORK_ID,
      contextGraphId,
      policyDigest,
    }));
    replay.mockResolvedValue(Object.freeze({ announced: 0, failed: 0, manifest: Object.freeze([]) }));
    await expect(curator.reannounceRfc64CatalogAfterJoinApprovalV1(
      contextGraphId, MEMBER, 'member-peer',
    )).resolves.toBe(false);
  });

  it('rejects an out-of-order unregistered roster refresh after removal', async () => {
    const contextGraphId = `${AUTHOR}/private-roster-out-of-order` as ContextGraphIdV1;
    const curator = await startAgent({
      name: 'private-roster-out-of-order',
      config: {
        rfc64CatalogAccessPolicyAuthority: {
          localAgentAddress: AUTHOR,
          resolveRemoteAgentAddress: async () => null,
        },
      },
    });
    (curator as any).defaultAgentAddress = AUTHOR;
    await curator.createContextGraph({
      id: contextGraphId,
      name: 'Private out-of-order roster refresh',
      accessPolicy: 1,
      callerAgentAddress: AUTHOR,
    });
    await curator.whenRfc64CatalogResponsibilitiesIdleV1();

    let releaseStaleVersion!: () => void;
    let staleVersionEntered!: () => void;
    const staleVersionGate = new Promise<void>((resolve) => { releaseStaleVersion = resolve; });
    const staleVersionRead = new Promise<void>((resolve) => { staleVersionEntered = resolve; });
    vi.spyOn(curator, 'resolveRfc64VerifiedPrivateRosterV1')
      .mockResolvedValueOnce([AUTHOR, MEMBER])
      .mockResolvedValueOnce([AUTHOR]);
    vi.spyOn(curator, 'readRfc64PrivateRosterVersionV1')
      .mockImplementationOnce(async () => {
        staleVersionEntered();
        await staleVersionGate;
        return '1';
      })
      .mockResolvedValueOnce('2');
    vi.spyOn(curator, 'requestRfc64CatalogHeadReplaysFromConnectedPeersV1')
      .mockResolvedValue(Object.freeze({ requested: 0, failed: 0 }));

    const staleRefresh = curator.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId);
    await staleVersionRead;
    // A refresh must not create a transport outage while it reads the next
    // finalized generation. The already accepted snapshot remains the latest
    // finalized authority until this attempt either commits or blocks.
    expect(curator.resolveRfc64CatalogServingAuthorityV1(contextGraphId))
      .toMatchObject({ active: true, track2Enabled: true });
    expect(curator.resolveRfc64CatalogReceiverAuthorityV1(contextGraphId))
      .toMatchObject({ active: true, track2Enabled: true });
    expect(curator.resolveAcceptedRfc64SharedMemoryAuthorityV1(contextGraphId)).toBe('allowed');
    const currentAuthority = await curator.reconcileRfc64CatalogAccessAuthorityV1(
      contextGraphId,
    );
    expect(currentAuthority).toMatchObject({ roster: { version: '2' } });
    expect(curator.resolveRfc64CatalogServingAuthorityV1(contextGraphId))
      .toMatchObject({ active: true, track2Enabled: true });
    releaseStaleVersion();
    await expect(staleRefresh).resolves.toBeNull();
    expect((curator as any).rfc64PublicCatalogServiceV1.acceptedPolicySnapshot(
      NETWORK_ID,
      contextGraphId,
    )?.roster).toMatchObject({
      version: '2',
      members: [{ agentAddress: AUTHOR, roles: ['holder', 'provider'] }],
    });
    expect(curator.resolveRfc64CatalogServingAuthorityV1(contextGraphId))
      .toMatchObject({ active: true, track2Enabled: true });
    expect(curator.resolveRfc64CatalogReceiverAuthorityV1(contextGraphId))
      .toMatchObject({ active: true, track2Enabled: true });
    await expect(curator.readRfc64CatalogOperationalStatusV1()).resolves.toContainEqual(
      expect.objectContaining({
        contextGraphId,
        authorityState: 'accepted',
        policyDigest: currentAuthority?.policyDigest,
        stableReason: null,
      }),
    );
  });

  /**
   * A private unregistered graph whose authority this node has already
   * accepted, plus the reads that let a test move local authority facts while
   * one composition is in flight.
   */
  async function acceptedPrivateAuthorityFixture(name: string) {
    const contextGraphId = `${AUTHOR}/${name}` as ContextGraphIdV1;
    const curator = await startAgent({
      name,
      config: {
        rfc64CatalogAccessPolicyAuthority: {
          localAgentAddress: AUTHOR,
          resolveRemoteAgentAddress: async () => null,
        },
      },
    });
    (curator as any).defaultAgentAddress = AUTHOR;
    await curator.createContextGraph({
      id: contextGraphId,
      name,
      accessPolicy: 1,
      callerAgentAddress: AUTHOR,
    });
    await curator.whenRfc64CatalogResponsibilitiesIdleV1();
    const accepted = () => (curator as any).rfc64PublicCatalogServiceV1
      .acceptedPolicySnapshot(NETWORK_ID, contextGraphId);
    const rosterMembers = (snapshot: { roster: { members: readonly { agentAddress: string }[] } | null }) => (
      snapshot.roster?.members.map(({ agentAddress }) => agentAddress.toLowerCase()) ?? []
    );
    return {
      contextGraphId,
      curator,
      accepted,
      rosterMembers,
      projection: Reflect.get(curator, 'contextGraphMetaProjection') as {
        markDirty(contextGraphId: string): void;
        markDirtyForGraph(graphUri: string): void;
      },
    };
  }

  it('recomposes an unregistered roster when its own metadata changes during the read', async () => {
    const f = await acceptedPrivateAuthorityFixture('private-roster-revision-fence');
    const acceptedBefore = f.accepted();
    expect(f.rosterMembers(acceptedBefore)).toEqual([AUTHOR.toLowerCase()]);
    let releaseVersion!: () => void;
    let versionEntered!: () => void;
    const versionGate = new Promise<void>((resolve) => { releaseVersion = resolve; });
    const versionRead = new Promise<void>((resolve) => { versionEntered = resolve; });
    // Only the first composition sees this roster and version: they stand for
    // facts read before the change. The composition after it reads the real ones.
    vi.spyOn(f.curator, 'resolveRfc64VerifiedPrivateRosterV1')
      .mockResolvedValueOnce([AUTHOR, MEMBER]);
    vi.spyOn(f.curator, 'readRfc64PrivateRosterVersionV1')
      .mockImplementationOnce(async () => {
        versionEntered();
        await versionGate;
        return '9';
      });

    const refresh = f.curator.reconcileRfc64CatalogAccessAuthorityV1(f.contextGraphId);
    await versionRead;
    f.projection.markDirty(f.contextGraphId);
    releaseVersion();

    const authority = await refresh;
    expect(authority).not.toBeNull();
    expect(f.rosterMembers(authority!)).toEqual([AUTHOR.toLowerCase()]);
    expect(authority!.roster?.version).not.toBe('9');
    expect(f.rosterMembers(f.accepted())).toEqual([AUTHOR.toLowerCase()]);
    expect(f.accepted().policyDigest).toBe(acceptedBefore.policyDigest);
    // The graph is not left `resolving` until the next periodic refresh pass.
    expect((await f.curator.readRfc64CatalogOperationalStatusV1())
      .find((status) => status.contextGraphId === f.contextGraphId))
      .toMatchObject({ authorityState: 'accepted', policyDigest: acceptedBefore.policyDigest });
  });

  it('keeps an unregistered authority composition when only another graph changes', async () => {
    const f = await acceptedPrivateAuthorityFixture('private-roster-unrelated-write');
    let releaseVersion!: () => void;
    let versionEntered!: () => void;
    const versionGate = new Promise<void>((resolve) => { releaseVersion = resolve; });
    const versionRead = new Promise<void>((resolve) => { versionEntered = resolve; });
    const roster = vi.spyOn(f.curator, 'resolveRfc64VerifiedPrivateRosterV1')
      .mockResolvedValueOnce([AUTHOR, MEMBER]);
    vi.spyOn(f.curator, 'readRfc64PrivateRosterVersionV1')
      .mockImplementationOnce(async () => {
        versionEntered();
        await versionGate;
        return '9';
      });

    const refresh = f.curator.reconcileRfc64CatalogAccessAuthorityV1(f.contextGraphId);
    await versionRead;
    f.projection.markDirtyForGraph('urn:dkg:test:unrelated-graph');
    releaseVersion();

    await expect(refresh).resolves.toMatchObject({
      roster: { version: '9' },
    });
    expect(f.rosterMembers(f.accepted())).toEqual([
      AUTHOR.toLowerCase(), MEMBER.toLowerCase(),
    ]);
    expect(roster).toHaveBeenCalledOnce();
  });

  it('composes an unregistered authority generation again when metadata changes during the policy read', async () => {
    const f = await acceptedPrivateAuthorityFixture('private-policy-revision-fence');
    const acceptedBefore = f.accepted();
    let releasePolicy!: () => void;
    let policyEntered!: () => void;
    const policyGate = new Promise<void>((resolve) => { releasePolicy = resolve; });
    const policyRead = new Promise<void>((resolve) => { policyEntered = resolve; });
    const explicitPolicy = vi.spyOn(f.curator, 'getExplicitAccessPolicy')
      .mockImplementationOnce(async () => {
        policyEntered();
        await policyGate;
        return 'private';
      });

    const refresh = f.curator.reconcileRfc64CatalogAccessAuthorityV1(f.contextGraphId);
    await policyRead;
    // Simulate an owner/policy authority-fact generation landing after the
    // old owner was read but before this blocked policy read completes.
    f.projection.markDirty(f.contextGraphId);
    const policyReadsWhenMoved = explicitPolicy.mock.calls.length;
    releasePolicy();

    await expect(refresh).resolves.toMatchObject({ policyDigest: acceptedBefore.policyDigest });
    // The policy was read again after the change instead of being reused.
    expect(explicitPolicy.mock.calls.length).toBeGreaterThan(policyReadsWhenMoved);
    expect(f.accepted().policyDigest).toBe(acceptedBefore.policyDigest);
  });

  it('gives up after its bounded retries while local authority facts never stop moving', async () => {
    const f = await acceptedPrivateAuthorityFixture('private-authority-facts-never-settle');
    const acceptedBefore = f.accepted();
    const warnings: string[] = [];
    vi.spyOn(Reflect.get(f.curator, 'log') as { warn(ctx: unknown, message: string): void }, 'warn')
      .mockImplementation((_ctx, message) => { warnings.push(message); });
    let compositions = 0;
    vi.spyOn(f.curator, 'readRfc64PrivateRosterVersionV1')
      .mockImplementation(async () => {
        compositions += 1;
        f.projection.markDirty(f.contextGraphId);
        return '9';
      });

    await expect(f.curator.reconcileRfc64CatalogAccessAuthorityV1(f.contextGraphId))
      .resolves.toBeNull();

    expect(compositions).toBe(RFC64_AUTHORITY_FACTS_MOVED_RETRY_DELAYS_MS_V1.length + 1);
    expect(f.accepted()).toEqual(acceptedBefore);
    expect(warnings.filter((message) => message.includes('local authority facts kept changing')))
      .toHaveLength(1);
  }, 20_000);

  it('leaves the outcome to a refresh that starts while it waits to compose again', async () => {
    const f = await acceptedPrivateAuthorityFixture('private-authority-newer-refresh');
    let compositions = 0;
    let newerRefreshStarted = false;
    let compositionsAfterNewerRefresh = 0;
    let thirdDiscard!: () => void;
    const thirdDiscarded = new Promise<void>((resolve) => { thirdDiscard = resolve; });
    vi.spyOn(f.curator, 'readRfc64PrivateRosterVersionV1')
      .mockImplementation(async () => {
        compositions += 1;
        if (newerRefreshStarted) {
          compositionsAfterNewerRefresh += 1;
          return '9';
        }
        // Every composition of the first refresh is discarded.
        f.projection.markDirty(f.contextGraphId);
        if (compositions === 3) thirdDiscard();
        return '9';
      });

    const first = f.curator.reconcileRfc64CatalogAccessAuthorityV1(f.contextGraphId);
    await thirdDiscarded;
    // The first refresh now waits before a fourth composition. Let its third
    // one return, then start a newer refresh inside that wait.
    await new Promise((resolve) => setTimeout(resolve, 20));
    newerRefreshStarted = true;
    const newer = f.curator.reconcileRfc64CatalogAccessAuthorityV1(f.contextGraphId);

    await expect(newer).resolves.toMatchObject({ roster: { version: '9' } });
    await expect(first).resolves.toBeNull();
    // Only the newer refresh composed after it started.
    expect(compositionsAfterNewerRefresh).toBe(1);
    expect(f.accepted().roster.version).toBe('9');
  });

  it('propagates cancellation while it waits to compose again', async () => {
    const f = await acceptedPrivateAuthorityFixture('private-authority-cancelled-wait');
    const acceptedBefore = f.accepted();
    const owner = new AbortController();
    const cancelled = new Error('authority refresh owner stopped');
    let compositions = 0;
    vi.spyOn(f.curator, 'readRfc64PrivateRosterVersionV1')
      .mockImplementation(async () => {
        compositions += 1;
        f.projection.markDirty(f.contextGraphId);
        // The second discard is followed by a real wait; cancel inside it.
        if (compositions === 2) setTimeout(() => owner.abort(cancelled), 5);
        return '9';
      });

    await expect(f.curator.reconcileRfc64CatalogAccessAuthorityV1(f.contextGraphId, owner.signal))
      .rejects.toBe(cancelled);
    expect(compositions).toBe(2);
    expect(f.accepted()).toEqual(acceptedBefore);
  });

  it('keeps a blocked authority disabled throughout a stalled retry', async () => {
    const contextGraphId = `${AUTHOR}/blocked-authority-retry` as ContextGraphIdV1;
    const curator = await startAgent({ name: 'blocked-authority-retry' });
    (curator as any).defaultAgentAddress = AUTHOR;
    await curator.createContextGraph({
      id: contextGraphId,
      name: 'Blocked authority retry',
      accessPolicy: 0,
      callerAgentAddress: AUTHOR,
    });
    await curator.whenRfc64CatalogResponsibilitiesIdleV1();
    expect(curator.resolveRfc64CatalogReceiverAuthorityV1(contextGraphId))
      .toMatchObject({ active: true, track2Enabled: true });

    let releaseRetry!: () => void;
    let retryStarted!: () => void;
    const retryGate = new Promise<void>((resolve) => { releaseRetry = resolve; });
    const retryEntered = new Promise<void>((resolve) => { retryStarted = resolve; });
    vi.spyOn(curator, 'requestRfc64CatalogHeadReplaysFromConnectedPeersV1')
      .mockResolvedValue(Object.freeze({ requested: 0, failed: 0 }));
    vi.spyOn(curator, 'getContextGraphOwner')
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(async () => {
        retryStarted();
        await retryGate;
        return `did:dkg:agent:${AUTHOR}`;
      });

    await expect(curator.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId))
      .rejects.toThrow(/no canonical owner address/u);
    expect(curator.resolveRfc64CatalogServingAuthorityV1(contextGraphId))
      .toMatchObject({ active: false, track2Enabled: false });
    expect(curator.resolveRfc64CatalogReceiverAuthorityV1(contextGraphId))
      .toMatchObject({ active: false, track2Enabled: false });
    expect(curator.resolveAcceptedRfc64SharedMemoryAuthorityV1(contextGraphId)).toBe('pending');

    const retry = curator.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId);
    await retryEntered;
    expect(curator.resolveRfc64CatalogServingAuthorityV1(contextGraphId))
      .toMatchObject({ active: false, track2Enabled: false });
    expect(curator.resolveRfc64CatalogReceiverAuthorityV1(contextGraphId))
      .toMatchObject({ active: false, track2Enabled: false });
    expect(curator.resolveAcceptedRfc64SharedMemoryAuthorityV1(contextGraphId)).toBe('pending');

    releaseRetry();
    await expect(retry).resolves.toMatchObject({ source: 'owner-signed-unregistered' });
    expect(curator.resolveRfc64CatalogServingAuthorityV1(contextGraphId))
      .toMatchObject({ active: true, track2Enabled: true });
    expect(curator.resolveRfc64CatalogReceiverAuthorityV1(contextGraphId))
      .toMatchObject({ active: true, track2Enabled: true });
    expect(curator.resolveAcceptedRfc64SharedMemoryAuthorityV1(contextGraphId)).toBe('allowed');
  });

  it('reconciles private responsibility when refreshed ACL facts change without a subscription transition', async () => {
    const contextGraphId = `${AUTHOR}/private-acl-refresh`;
    const edge = await startAgent({ name: 'private-acl-refresh' });
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue('private');
    const hasMembership = vi.spyOn(edge, 'hasRfc64VerifiedPrivateMembershipV1')
      .mockResolvedValue(false);
    vi.spyOn(edge, 'hasConfirmedMetaState').mockResolvedValue(true);
    vi.spyOn(edge.store, 'query').mockResolvedValue({
      type: 'bindings',
      bindings: [],
    });

    (edge as any).setContextGraphSubscription(contextGraphId, {
      subscribed: true,
      synced: true,
      metaSynced: true,
      onChainId: '3',
    }, { persist: false });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();
    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual([]);

    // The curator projection now admits this local agent, but every canonical
    // subscription field is unchanged. Metadata completion itself must own the
    // responsibility refresh.
    hasMembership.mockResolvedValue(true);
    await (edge as any).refreshMetaSyncedFlags([contextGraphId]);

    expect(edge.readRfc64CatalogResponsibilitiesV1()).toEqual([
      expect.objectContaining({
        contextGraphId,
        responsibilityReason: 'private-membership',
        active: true,
        mode: 'catalog',
      }),
    ]);
  });

  it('uses durable public hosting and preserves explicit disabled rollback', async () => {
    const coreContextGraphId = `${AUTHOR}/core-hosted-responsibility`;
    const core = await startAgent({
      name: 'core-hosted-responsibility',
      config: {
        nodeRole: 'core',
        rfc64CatalogActivation: { enabled: false },
      },
    });
    vi.spyOn(core, 'getExplicitAccessPolicy').mockResolvedValue('public');

    (core as any).setContextGraphSubscription(coreContextGraphId, {
      syncMode: 'always-on',
      subscribed: false,
      synced: false,
      coreHosted: true,
    });
    await core.whenRfc64CatalogResponsibilitiesIdleV1();

    expect(core.readRfc64CatalogResponsibilitiesV1()).toEqual([
      expect.objectContaining({
        contextGraphId: coreContextGraphId,
        responsibilityReason: 'core-public',
        active: true,
        mode: 'legacy',
        selectionSource: 'operator-override',
      }),
    ]);
  });

  it('lets unified rollback suppress deprecated selected-public runtime lanes', async () => {
    const edge = await startAgent({
      name: 'unified-rollback-suppresses-public-alias',
      activation: activation('catalog'),
      config: { rfc64CatalogActivation: { enabled: false } },
    });
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue('public');
    await edge.reconcileRfc64CatalogResponsibilityV1(CONTEXT_GRAPH_ID);

    expect(edge.readRfc64CatalogResponsibilitiesV1()).toContainEqual(
      expect.objectContaining({
        contextGraphId: CONTEXT_GRAPH_ID,
        active: true,
        mode: 'legacy',
        selectionSource: 'operator-override',
      }),
    );
    expect((edge as any).config.rfc64CatalogExecutionPlan).toMatchObject({
      responsibilityDefaultMode: 'legacy',
      selectedAuthority: {},
      track2ContextGraphs: [],
      standaloneTrack2Enabled: false,
    });
    expect((edge as any).config.rfc64CatalogBootstrap).toBeUndefined();
    expect((edge as any).config.rfc64CatalogAuthoringPolicy).toBeUndefined();
    expect((edge as any).rfc64PublicCatalogServiceV1).toBeUndefined();
  });

  it('keeps the deprecated disabled rollback out of standalone Track-2 mode', async () => {
    const edge = await startAgent({
      name: 'deprecated-disabled-rollback',
      config: {
        rfc64PublicCatalogActivation: { enabled: false },
        // A rollback must remain usable while an operator removes stale
        // pre-activation controls in a later configuration change.
        rfc64CatalogDeploymentProfile: DEPLOYMENT,
        rfc64CatalogAccessPolicyAuthority: {
          localAgentAddress: AUTHOR,
          resolveRemoteAgentAddress: async () => AUTHOR,
        },
        rfc64PublicCatalogAutoPublish: {
          peers: [],
          catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
        },
      },
    });
    vi.spyOn(edge, 'getExplicitAccessPolicy').mockResolvedValue('public');
    await edge.createContextGraph({
      id: CONTEXT_GRAPH_ID,
      name: 'Deprecated disabled rollback',
      callerAgentAddress: AUTHOR,
    });
    await edge.whenRfc64CatalogResponsibilitiesIdleV1();

    expect(edge.readRfc64CatalogResponsibilitiesV1()).toContainEqual(
      expect.objectContaining({
        contextGraphId: CONTEXT_GRAPH_ID,
        active: true,
        mode: 'legacy',
        selectionSource: 'operator-override',
      }),
    );
    expect((edge as any).config.rfc64CatalogExecutionPlan).toMatchObject({
      responsibilityDefaultMode: 'legacy',
      selectedAuthority: {},
      track2ContextGraphs: [],
      standaloneTrack2Enabled: false,
    });
    expect((edge as any).config.rfc64CatalogDeploymentProfile).toBeUndefined();
    expect((edge as any).config.rfc64CatalogAccessPolicyAuthority).toBeUndefined();
    expect((edge as any).config.rfc64CatalogAuthoringPolicy).toBeUndefined();
    expect((edge as any).rfc64PublicCatalogServiceV1).toBeUndefined();
  });

  it('keeps an eligible edge CG dormant until subscribe and deactivates it on unsubscribe', async () => {
    const providerPeerId = '12D3KooWSubscriptionOwnedCatalogProvider';
    let synchronize!: ReturnType<typeof vi.spyOn>;
    const edge = await startAgent({
      name: 'subscription-owned-selection',
      activation: {
        ...activation('catalog'),
        bootstrap: {
          acceptedPublicPolicies: [{
            policyEnvelope: policyEnvelope(),
            targets: [{ authorAddress: AUTHOR, providers: [providerPeerId] }],
          }],
        },
      },
      beforeStart: (agent) => {
        synchronize = vi.spyOn(agent, 'synchronizeRfc64CatalogRolloutFromProvidersV1')
          .mockResolvedValue(null);
      },
      config: { syncContextGraphs: [] },
    });
    await edge.whenRfc64PublicCatalogBootstrapIdleV1();
    const initialPass = edge.readRfc64PublicCatalogBootstrapStatusV1()?.pass ?? 0;

    expect(edge.getSubscribedContextGraphs().has(CONTEXT_GRAPH_ID)).toBe(false);
    expect(edge.readRfc64CatalogRuntimeSelectionV1()).toEqual({
      subscriptionDriven: true,
      eligibleContextGraphs: [CONTEXT_GRAPH_ID],
      selectedContextGraphs: [],
    });
    expect(edge.rfc64PublicCatalogStatsV1()).toMatchObject({
      started: true,
      acceptedPolicies: 1,
    });
    expect(edge.readRfc64PublicCatalogBootstrapStatusV1()?.targets[0]).toMatchObject({
      outcome: 'inactive',
      attempts: 0,
    });
    expect(synchronize).not.toHaveBeenCalled();

    // Sync-scope bookkeeping is not a subscription and cannot independently
    // activate RFC-64 receiver work.
    expect(edge.trackSyncContextGraph(CONTEXT_GRAPH_ID)).toBe(false);
    await edge.whenRfc64PublicCatalogBootstrapIdleV1();
    expect(synchronize).not.toHaveBeenCalled();

    edge.subscribeToContextGraph(CONTEXT_GRAPH_ID);
    await edge.whenRfc64PublicCatalogBootstrapIdleV1();
    expect(edge.readRfc64CatalogRuntimeSelectionV1().selectedContextGraphs)
      .toEqual([CONTEXT_GRAPH_ID]);
    expect(edge.getSubscribedContextGraphs().has(CONTEXT_GRAPH_ID)).toBe(true);
    expect((edge as any).gossipRegistered.has(CONTEXT_GRAPH_ID)).toBe(false);
    expect(edge.readRfc64PublicCatalogBootstrapStatusV1()?.pass).toBeGreaterThan(initialPass);
    expect(synchronize).toHaveBeenCalledTimes(1);
    expect(edge.readRfc64PublicCatalogBootstrapStatusV1()?.targets[0]).toMatchObject({
      outcome: 'not-found',
      attempts: 1,
    });

    // An idempotent subscription cannot enqueue a duplicate invalidation.
    edge.subscribeToContextGraph(CONTEXT_GRAPH_ID);
    await edge.whenRfc64PublicCatalogBootstrapIdleV1();
    expect(synchronize).toHaveBeenCalledTimes(1);

    edge.unsubscribeFromContextGraph(CONTEXT_GRAPH_ID);
    await edge.whenRfc64PublicCatalogBootstrapIdleV1();
    expect(edge.readRfc64CatalogRuntimeSelectionV1().selectedContextGraphs).toEqual([]);
    expect(edge.readRfc64PublicCatalogBootstrapStatusV1()?.targets[0]).toMatchObject({
      outcome: 'inactive',
      attempts: 0,
    });
    expect(synchronize).toHaveBeenCalledTimes(1);

    edge.subscribeToContextGraph(CONTEXT_GRAPH_ID);
    await edge.whenRfc64PublicCatalogBootstrapIdleV1();
    expect(synchronize).toHaveBeenCalledTimes(2);
    expect(edge.deleteContextGraphSubscription(CONTEXT_GRAPH_ID)).toBe(true);
    await edge.whenRfc64PublicCatalogBootstrapIdleV1();
    expect(edge.readRfc64CatalogRuntimeSelectionV1().selectedContextGraphs).toEqual([]);
    expect(edge.readRfc64PublicCatalogBootstrapStatusV1()?.targets[0]).toMatchObject({
      outcome: 'inactive',
      attempts: 0,
    });
    expect(synchronize).toHaveBeenCalledTimes(2);
  });

  it('aborts a stale in-flight bootstrap pass and waits through the inactive rerun', async () => {
    const providerPeerId = '12D3KooWBlockedSubscriptionCatalogProvider';
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    let firstSignal: AbortSignal | undefined;
    let synchronize!: ReturnType<typeof vi.spyOn>;
    const edge = await startAgent({
      name: 'subscription-transition-during-bootstrap',
      activation: {
        ...activation('catalog'),
        bootstrap: {
          acceptedPublicPolicies: [{
            policyEnvelope: policyEnvelope(),
            targets: [{ authorAddress: AUTHOR, providers: [providerPeerId] }],
          }],
        },
      },
      beforeStart: (agent) => {
        synchronize = vi.spyOn(agent, 'synchronizeRfc64CatalogRolloutFromProvidersV1')
          .mockImplementationOnce(async ({ signal }) => {
            firstSignal = signal;
            markEntered();
            await new Promise<void>((resolve) => {
              signal?.addEventListener('abort', () => resolve(), { once: true });
            });
            return null;
          })
          .mockResolvedValue(null);
      },
      config: { syncContextGraphs: [] },
    });
    await edge.whenRfc64PublicCatalogBootstrapIdleV1();
    const initialPass = edge.readRfc64PublicCatalogBootstrapStatusV1()?.pass ?? 0;

    edge.subscribeToContextGraph(CONTEXT_GRAPH_ID);
    await entered;
    edge.unsubscribeFromContextGraph(CONTEXT_GRAPH_ID);
    await edge.whenRfc64PublicCatalogBootstrapIdleV1();

    expect(firstSignal?.aborted).toBe(true);
    expect(synchronize).toHaveBeenCalledTimes(1);
    expect(edge.readRfc64PublicCatalogBootstrapStatusV1()).toMatchObject({
      running: false,
      pass: initialPass + 2,
      targets: [expect.objectContaining({
        outcome: 'inactive',
        attempts: 0,
      })],
    });
  });

  it('retains manifest-wide RFC-64 selection on core nodes', async () => {
    const providerPeerId = '12D3KooWCoreManifestWideCatalogProvider';
    let synchronize!: ReturnType<typeof vi.spyOn>;
    let queueRecovery!: ReturnType<typeof vi.spyOn>;
    const core = await startAgent({
      name: 'core-manifest-selection',
      activation: {
        ...activation('catalog'),
        bootstrap: {
          acceptedPublicPolicies: [{
            policyEnvelope: policyEnvelope(),
            targets: [{ authorAddress: AUTHOR, providers: [providerPeerId] }],
            completeSwmProviders: [providerPeerId],
          }],
        },
      },
      beforeStart: (agent) => {
        vi.spyOn(agent, 'connectToPeerId').mockResolvedValue();
        queueRecovery = vi.spyOn(
          agent,
          'queueAuthorizedRfc64SwmRecoveryPlanFromPeerOnConnect',
        ).mockReturnValue(true);
        synchronize = vi.spyOn(agent, 'synchronizeRfc64CatalogRolloutFromProvidersV1')
          .mockResolvedValue(null);
      },
      config: { nodeRole: 'core', syncContextGraphs: [] },
    });
    await core.whenRfc64PublicCatalogBootstrapIdleV1();
    expect(core.readRfc64CatalogRuntimeSelectionV1()).toEqual({
      subscriptionDriven: false,
      eligibleContextGraphs: [CONTEXT_GRAPH_ID],
      selectedContextGraphs: [CONTEXT_GRAPH_ID],
    });
    expect(synchronize).toHaveBeenCalledWith(expect.objectContaining({
      remotePeerIds: [providerPeerId],
      scope: expect.objectContaining({
        authorAddress: AUTHOR,
        contextGraphId: CONTEXT_GRAPH_ID,
      }),
    }));
    vi.spyOn(core, 'getExplicitAccessPolicy').mockResolvedValue('public');
    core.subscribeToContextGraph(CONTEXT_GRAPH_ID);
    await core.whenRfc64CatalogResponsibilitiesIdleV1();
    expect(core.readRfc64CatalogResponsibilitiesV1()).toEqual([
      expect.objectContaining({
        contextGraphId: CONTEXT_GRAPH_ID,
        responsibilityReason: 'core-public',
        active: true,
      }),
    ]);

    const queuedRecoveryPasses = queueRecovery.mock.calls.length;
    expect(queuedRecoveryPasses).toBeGreaterThan(0);
    const configuredTargets = core.readRfc64PublicCatalogBootstrapStatusV1()?.targets;
    expect(configuredTargets).toEqual([
      expect.objectContaining({
        mode: 'catalog',
        scope: expect.objectContaining({ contextGraphId: CONTEXT_GRAPH_ID }),
      }),
    ]);
    const lease = core.acquireRfc64SwmRecoveryTargetLeaseV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      lane: 'selected-public',
    });
    expect(lease.isCurrent()).toBe(true);
    expect(lease.signal.aborted).toBe(false);

    // An ordinary host-only transition cannot abort manifest-wide core work.
    const deactivate = vi.spyOn(
      (core as any).rfc64PublicCatalogServiceV1,
      'deactivateReceiverContextGraph',
    );
    const clearTargets = vi.spyOn(core, 'clearRfc64CatalogOperationalTargetsV1');
    core.unsubscribeFromContextGraph(CONTEXT_GRAPH_ID);
    await core.whenRfc64CatalogResponsibilitiesIdleV1();
    await core.whenRfc64PublicCatalogBootstrapIdleV1();
    expect(core.readRfc64CatalogResponsibilitiesV1()).toEqual([]);
    expect(core.resolveRfc64CatalogReceiverAuthorityV1(CONTEXT_GRAPH_ID))
      .toMatchObject({ active: true, mode: 'catalog' });
    expect(core.readRfc64PublicCatalogBootstrapStatusV1()?.targets)
      .toEqual(configuredTargets);
    expect(deactivate).not.toHaveBeenCalled();
    expect(clearTargets).not.toHaveBeenCalled();
    expect(synchronize).toHaveBeenCalledTimes(1);
    expect(queueRecovery).toHaveBeenCalledTimes(queuedRecoveryPasses);
    expect(lease.isCurrent()).toBe(true);
    expect(lease.signal.aborted).toBe(false);
    expect(() => lease.assertCurrent()).not.toThrow();
  });

  it('enforces legacy, shadow, catalog, and kill-switch authority at startup', async () => {
    const legacy = await startAgent({ name: 'legacy', activation: activation('legacy') });
    expect(legacy.getSyncContextGraphIds()).toContain(CONTEXT_GRAPH_ID);
    // The process-wide service remains ready for later default-selected CGs;
    // this explicit graph itself is fenced to the legacy lane.
    expect(legacy.rfc64PublicCatalogStatsV1()).toMatchObject({ started: true });
    expect(legacy.resolveRfc64CatalogReceiverAuthorityV1(CONTEXT_GRAPH_ID))
      .toMatchObject({ reconciliationLane: 'legacy', track2Enabled: false });

    const shadow = await startAgent({ name: 'shadow', activation: activation('shadow') });
    expect(shadow.getSyncContextGraphIds()).toContain(CONTEXT_GRAPH_ID);
    expect(shadow.rfc64PublicCatalogStatsV1()).toMatchObject({ started: true });

    const catalog = await startAgent({ name: 'catalog', activation: activation('catalog') });
    expect(catalog.getSyncContextGraphIds()).not.toContain(CONTEXT_GRAPH_ID);
    expect(catalog.rfc64PublicCatalogStatsV1()).toMatchObject({ started: true });
    catalog.subscribeToContextGraph(CONTEXT_GRAPH_ID);
    expect(catalog.getSyncContextGraphIds()).not.toContain(CONTEXT_GRAPH_ID);
    expect((catalog as any).gossipRegistered.has(CONTEXT_GRAPH_ID)).toBe(false);

    const stopped = await startAgent({
      name: 'kill-switch',
      activation: {
        ...activation('catalog', true),
        bootstrap: {
          acceptedPublicPolicies: [{
            policyEnvelope: policyEnvelope(),
            targets: [],
            completeSwmProviders: ['12D3KooWKilledCompleteProvider'],
          }],
        },
      },
    });
    expect(stopped.resolveRfc64CatalogReceiverAuthorityV1(CONTEXT_GRAPH_ID)
      .legacySyncAllowed).toBe(false);
    await expect(stopped.canUseLegacySharedMemorySyncForContextGraphV1(CONTEXT_GRAPH_ID)).resolves.toBe(true);
    await expect(stopped.canUseLegacyDurableSyncForContextGraphV1(CONTEXT_GRAPH_ID)).resolves.toBe(true);
    expect(stopped.getSyncContextGraphIds()).toContain(CONTEXT_GRAPH_ID);
    expect(stopped.rfc64PublicCatalogStatsV1()).toBeNull();
    expect(stopped.readRfc64PublicCatalogBootstrapStatusV1()).toBeNull();
    expect(stopped.resolveRfc64CompleteSwmProviderPeerIdsV1(CONTEXT_GRAPH_ID))
      .toEqual([]);
    expect(stopped.resolveActiveRfc64SwmRecoveryPlanV1(
      '12D3KooWKilledCompleteProvider',
    ).targets).toEqual([]);
    vi.spyOn(stopped, 'canUseSharedMemoryForContextGraph').mockResolvedValue(true);
    await expect(stopped.planSharedMemorySyncContextGraphs(
      '12D3KooWAdmittedOrdinaryFallbackPeer',
      [CONTEXT_GRAPH_ID],
      createOperationContext('sync'),
    )).resolves.toEqual({
      targets: [{ contextGraphId: CONTEXT_GRAPH_ID, lane: 'selected-public' }],
    });
  });

  it('keeps the compatibility start dormant until RFC-64 persistence opens', async () => {
    const agent = await startAgent({
      name: 'compatibility-pre-persistence-start',
      beforeStart: (created) => {
        expect((created as any).rfc64PersistenceV1).toBeUndefined();
        created.startRfc64PublicCatalogServiceV1(createOperationContext('connect'));
        expect(created.rfc64PublicCatalogStatsV1()).toBeNull();
      },
    });

    expect(agent.rfc64PublicCatalogStatsV1()).toMatchObject({ started: true });
    agent.startRfc64PublicCatalogServiceV1(createOperationContext('connect'));
    expect(agent.rfc64PublicCatalogStatsV1()).toMatchObject({ started: true });
  });

  it('admits catalog-mode member transport immediately for the named-subgraph compatibility lane', async () => {
    const catalog = await startAgent({
      name: 'catalog-metadata-refresh-fence',
      activation: activation('catalog'),
    });
    catalog.subscribeToContextGraph(CONTEXT_GRAPH_ID);

    const internals = catalog as any;
    expect(catalog.getSubscribedContextGraphs().get(CONTEXT_GRAPH_ID)).toMatchObject({
      subscribed: true,
    });
    // Finalized RFC-64 authority is sufficient at the transport boundary, so
    // catalog-owned SWM no longer waits for a legacy metadata bootstrap read.
    await vi.waitFor(() => expect(internals.sharedMemoryGossipRegistered.has(CONTEXT_GRAPH_ID)).toBe(true));

    // Catalog mode owns the root lane, but named subgraphs still require the
    // authorized member transport. queueSharedMemoryGossipSubscription remains
    // fire-and-forget, so capture the concrete reconciliation promise.
    vi.spyOn(catalog, 'hasConfirmedMetaState').mockResolvedValue(true);
    const memberAuthority = vi.spyOn(catalog, 'canUseSharedMemoryForContextGraph')
      .mockResolvedValue(true);
    const reconciliations: Promise<void>[] = [];
    const reconcile = catalog.reconcileSharedMemoryGossipSubscription.bind(catalog);
    vi.spyOn(catalog, 'reconcileSharedMemoryGossipSubscription').mockImplementation((cg) => {
      const pending = reconcile(cg);
      reconciliations.push(pending);
      return pending;
    });

    await internals.refreshMetaSyncedFlags([CONTEXT_GRAPH_ID]);
    await vi.waitFor(() => expect(reconciliations).toHaveLength(1));
    await Promise.all(reconciliations);

    expect(catalog.getSubscribedContextGraphs().get(CONTEXT_GRAPH_ID)).toMatchObject({
      subscribed: true,
      metaSynced: true,
    });
    expect(memberAuthority).toHaveBeenCalledWith(
      CONTEXT_GRAPH_ID,
      { onAuthorityWait: expect.any(Function) },
    );
    expect(internals.sharedMemoryGossipRegistered.has(CONTEXT_GRAPH_ID)).toBe(true);

    // A core's ordinary host reconciliation is another legacy entry point.
    // Make every non-RFC prerequisite available so catalog authority is the
    // reason it stays unwired.
    internals.swmHostModeStore = {};
    const curated = vi.spyOn(catalog, 'isCuratedForHostMode').mockResolvedValue(true);
    await catalog.reconcileSwmHostModeSubscription(CONTEXT_GRAPH_ID);
    const hostKey = catalog.canonicalSwmHostModeKey(CONTEXT_GRAPH_ID);
    expect(curated).not.toHaveBeenCalled();
    expect(internals.swmHostModeSubscribed.has(hostKey)).toBe(false);
    expect(internals.swmHostModeHandlers.has(hostKey)).toBe(false);
  });

  it('admits catalog-owned SWM from the accepted RFC-64 snapshot without a legacy read', async () => {
    const catalog = await startAgent({
      name: 'catalog-accepted-swm-authority',
      activation: activation('catalog'),
    });
    catalog.subscribeToContextGraph(CONTEXT_GRAPH_ID);
    vi.spyOn(catalog, 'hasConfirmedMetaState').mockResolvedValue(true);
    await vi.waitFor(() => {
      expect(catalog.resolveAcceptedRfc64SharedMemoryAuthorityV1(CONTEXT_GRAPH_ID))
        .toBe('allowed');
    });

    const legacyRead = vi.spyOn(catalog, 'canReadContextGraph')
      .mockRejectedValue(new Error('legacy registered authority must not run'));
    await expect(catalog.canUseSharedMemoryForContextGraph(CONTEXT_GRAPH_ID))
      .resolves.toBe(true);
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it('keeps private catalog SWM admission bound to the accepted member roster', async () => {
    const privateContextGraphId = `${AUTHOR}/private-accepted-swm-authority` as ContextGraphIdV1;
    const catalog = await startAgent({
      name: 'private-catalog-accepted-swm-authority',
      activation: activation('catalog'),
    });
    const privateAuthority = composeRfc64UnregisteredCatalogAuthorityV1({
      networkId: NETWORK_ID,
      contextGraphId: privateContextGraphId,
      ownerAddress: AUTHOR,
      accessPolicy: 1,
      publishPolicy: 0,
      publishAuthorityAccountId: '0',
      memberAddresses: [AUTHOR, MEMBER],
      rosterVersion: '0',
    });
    catalog.acceptRfc64CatalogAccessSnapshotV1({
      policy: privateAuthority.policy,
      policyDigest: privateAuthority.policyDigest,
      roster: privateAuthority.roster,
    });

    const legacyRead = vi.spyOn(catalog, 'canReadContextGraph')
      .mockRejectedValue(new Error('legacy registered authority must not run'));
    await expect(catalog.canUseSharedMemoryForContextGraph(privateContextGraphId, {
      callerAgentAddress: MEMBER,
    })).resolves.toBe(true);
    await expect(catalog.canUseSharedMemoryForContextGraph(privateContextGraphId, {
      callerAgentAddress: NONMEMBER,
    })).resolves.toBe(false);
    expect(legacyRead).not.toHaveBeenCalled();
  });

  it('rehydrates persisted edge intent through exclusive catalog authority', async () => {
    const persisted = new Map<string, any>([[CONTEXT_GRAPH_ID, {
      id: CONTEXT_GRAPH_ID,
      name: 'persisted-before-rfc64',
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
      syncScoped: true,
      coreHosted: false,
    }]]);
    const catalog = await startAgent({
      name: 'catalog-rehydration-fence',
      activation: activation('catalog'),
      config: {
        contextGraphSubscriptionStore: {
          loadAll: async () => [...persisted.values()],
          save: async (record) => { persisted.set(record.id, { ...record }); },
          delete: async (contextGraphId) => { persisted.delete(contextGraphId); },
        },
      },
    });
    expect(catalog.getSubscribedContextGraphs().has(CONTEXT_GRAPH_ID)).toBe(true);
    expect(catalog.readRfc64CatalogRuntimeSelectionV1().selectedContextGraphs)
      .toEqual([CONTEXT_GRAPH_ID]);
    expect(catalog.getSyncContextGraphIds()).not.toContain(CONTEXT_GRAPH_ID);
    expect((catalog as any).gossipRegistered.has(CONTEXT_GRAPH_ID)).toBe(false);
    expect(catalog.getContextGraphSubscriptionRehydrationStatus()).toMatchObject({
      activated: 1,
      dormant: 0,
      dormantIds: [],
    });
    expect(persisted.get(CONTEXT_GRAPH_ID)).toMatchObject({ subscribed: true });
  });

  it('keeps complete-provider recovery live when every selected CG is legacy-mode', async () => {
    const providerPeerId = '12D3KooWAllLegacyCompleteProvider';
    let connect!: ReturnType<typeof vi.spyOn>;
    let queue!: ReturnType<typeof vi.spyOn>;
    const legacy = await startAgent({
      name: 'all-legacy-provider',
      activation: {
        ...activation('legacy'),
        bootstrap: {
          acceptedPublicPolicies: [{
            policyEnvelope: policyEnvelope(),
            targets: [],
            completeSwmProviders: [providerPeerId],
          }],
        },
      },
      beforeStart: (agent) => {
        connect = vi.spyOn(agent, 'connectToPeerId').mockResolvedValue();
        queue = vi.spyOn(agent, 'queueAuthorizedRfc64SwmRecoveryPlanFromPeerOnConnect')
          .mockReturnValue(true);
      },
    });
    await legacy.whenRfc64PublicCatalogBootstrapIdleV1();

    expect(legacy.readRfc64PublicCatalogBootstrapStatusV1()).toMatchObject({
      pass: expect.any(Number),
      targets: [],
    });
    expect(connect).toHaveBeenCalledWith(providerPeerId, { timeoutMs: 10_000 });
    expect(queue).toHaveBeenCalledWith(
      expect.objectContaining({ providerPeerId }),
      expect.any(Function),
      0,
    );
  });

  it.each(['legacy', 'shadow'] as const)(
    'semantically deactivates durable catalog authority before a %s restart',
    async (nextMode) => {
    const dataDir = await createDataDir('rollout-transition');
    const persistentStorePath = join(dataDir, 'oxigraph');
    const author = await startAgent({
      name: 'catalog-author',
      activation: {
        ...activation('catalog'),
        autoPublish: {
          peers: [],
          catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
        },
      },
      dataDir,
      persistentStorePath,
    });
    vi.spyOn(author, 'getCustodialAgentPrivateKey').mockReturnValue(AUTHOR_WALLET.privateKey);
    const seal = await authorSeal(81n);
    const applied = await author.recordRfc64PublicCatalogAssetV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      assertionCoordinate: 'rollout-restart-guard' as never,
      publicQuads: PROJECTION_QUADS,
      seal: assertionSealFromCanonical(seal),
    });
    expect(applied).toMatchObject({ catalogVersion: '1', inventoryRowCount: '1' });
    await seedCatalogSemanticClosure(author, seal, 'rollout-restart-guard');
    await expectCatalogSemanticClosure(
      author,
      seal,
      'rollout-restart-guard',
      true,
    );
    const producer = vi.spyOn(
      Rfc64PublicCatalogSuccessorProducerV1.prototype,
      'produceAndStageExactSet',
    );
    const restarted = await restartAgent(author, {
      name: `${nextMode}-after-catalog`,
      activation: activation(nextMode),
      dataDir,
      persistentStorePath,
    });
    expect(restarted.getSyncContextGraphIds()).toContain(CONTEXT_GRAPH_ID);
    expect(restarted.readRfc64AppliedCatalogHeadV1({
      catalogScopeDigest: catalogScopeDigest(),
      authorAddress: AUTHOR,
    })).toBeNull();
    await expectCatalogSemanticClosure(
      restarted,
      seal,
      'rollout-restart-guard',
      false,
    );
    expect(restarted.rfc64PublicCatalogStatsV1())
      .toEqual(expect.objectContaining({ started: true }));
    expect(producer).not.toHaveBeenCalled();
    },
    30_000,
  );

  it('preserves locally authored shadow discovery state and legacy material on restart', async () => {
    const dataDir = await createDataDir('rollout-shadow-author');
    const persistentStorePath = join(dataDir, 'oxigraph');
    const author = await startAgent({
      name: 'shadow-author-restart',
      activation: {
        ...activation('shadow'),
        autoPublish: {
          peers: [],
          catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
        },
      },
      dataDir,
      persistentStorePath,
    });
    vi.spyOn(author, 'getCustodialAgentPrivateKey').mockReturnValue(AUTHOR_WALLET.privateKey);
    const seal = await authorSeal(810n);
    const applied = await author.recordRfc64PublicCatalogAssetV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      assertionCoordinate: 'shadow-author-restart-guard' as never,
      publicQuads: PROJECTION_QUADS,
      seal: assertionSealFromCanonical(seal),
    });
    expect(applied).not.toBeNull();
    // Shadow catalog publication accompanies existing legacy material; it does
    // not grant catalog semantic authority over that material.
    await seedCatalogSemanticClosure(author, seal, 'shadow-author-restart-guard');
    const restarted = await restartAgent(author, {
      name: 'shadow-author-restarted',
      activation: activation('shadow'),
      dataDir,
      persistentStorePath,
    });
    expect(restarted.readRfc64AppliedCatalogHeadV1({
      catalogScopeDigest: catalogScopeDigest(),
      authorAddress: AUTHOR,
    })).toMatchObject({ currentCatalogHeadDigest: applied?.currentCatalogHeadDigest });
    await expectCatalogSemanticClosure(
      restarted,
      seal,
      'shadow-author-restart-guard',
      true,
    );
  }, 30_000);

  it('preserves later legacy semantic content while relinquishing stale catalog authority', async () => {
    const dataDir = await createDataDir('rollout-divergent');
    const persistentStorePath = join(dataDir, 'oxigraph');
    const author = await startAgent({
      name: 'catalog-divergent-author',
      activation: {
        ...activation('catalog'),
        autoPublish: {
          peers: [],
          catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
        },
      },
      dataDir,
      persistentStorePath,
    });
    vi.spyOn(author, 'getCustodialAgentPrivateKey').mockReturnValue(AUTHOR_WALLET.privateKey);
    const seal = await authorSeal(85n);
    const applied = await author.recordRfc64PublicCatalogAssetV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      assertionCoordinate: 'rollout-divergent-preservation' as never,
      publicQuads: PROJECTION_QUADS,
      seal: assertionSealFromCanonical(seal),
    });
    await seedCatalogSemanticClosure(author, seal, 'rollout-divergent-preservation');
    const store = (author as unknown as { store: OxigraphStore }).store;
    const swmGraph = deriveRfc64PublicSwmGraphV1(CONTEXT_GRAPH_ID, seal.reservedKaId as never);
    await store.insert([{
      subject: 'https://example.org/later-legacy-write',
      predicate: 'https://schema.org/name',
      object: '"must survive"',
      graph: swmGraph,
    }]);
    const restarted = await restartAgent(author, {
      name: 'legacy-after-divergent-catalog',
      activation: activation('legacy'),
      dataDir,
      persistentStorePath,
    });
    expect(restarted.readRfc64AppliedCatalogHeadV1({
      catalogScopeDigest: catalogScopeDigest(),
      authorAddress: AUTHOR,
    })).toBeNull();
    expect(applied).not.toBeNull();
    await expectCatalogSemanticClosure(
      restarted,
      seal,
      'rollout-divergent-preservation',
      true,
    );
    const preserved = await (restarted as unknown as { store: OxigraphStore }).store.query(
      `ASK { GRAPH <${swmGraph}> { <https://example.org/later-legacy-write> ?p ?o } }`,
    );
    expect(preserved).toEqual({ type: 'boolean', value: true });
  }, 30_000);

  it.each(['later semantic removal', 'inventory deletion'] as const)(
    'rolls back the whole CG after injected %s failure and retries cleanly',
    async (failureStage) => {
      const author = await startAgent({
        name: 'catalog-atomic-transition',
        activation: {
          ...activation('catalog'),
          autoPublish: {
            peers: [],
            catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
          },
        },
      });
      vi.spyOn(author, 'getCustodialAgentPrivateKey').mockReturnValue(AUTHOR_WALLET.privateKey);
      const seals = [await authorSeal(86n), await authorSeal(87n)] as const;
      for (const [index, seal] of seals.entries()) {
        await author.recordRfc64PublicCatalogAssetV1({
          contextGraphId: CONTEXT_GRAPH_ID,
          assertionCoordinate: `rollout-atomic-${index}` as never,
          publicQuads: PROJECTION_QUADS,
          seal: assertionSealFromCanonical(seal),
        });
        await seedCatalogSemanticClosure(author, seal, `rollout-atomic-${index}`);
      }
      const internals = author as unknown as {
        store: TripleStore;
        rfc64PersistenceV1: {
          controlObjects: Parameters<
            typeof prepareRfc64AppliedCatalogAuthorityDeactivationV1
          >[0]['controlObjects'];
          inventory: Parameters<
            typeof commitPreparedRfc64AppliedCatalogAuthorityDeactivationsV1
          >[0]['inventory'] & {
            listAppliedCatalogHeadsV1(): readonly any[];
          };
        };
      };
      const [appliedHead] = internals.rfc64PersistenceV1.inventory.listAppliedCatalogHeadsV1();
      expect(appliedHead).toBeDefined();
      const prepared = await prepareRfc64AppliedCatalogAuthorityDeactivationV1({
        store: internals.store,
        controlObjects: internals.rfc64PersistenceV1.controlObjects,
        appliedHead,
      });
      let semanticMutations = 0;
      const injectedStore = new Proxy(internals.store, {
        get(target, property, receiver) {
          if (property === 'replaceGraphAndSubject') {
            return async (...args: unknown[]) => {
              semanticMutations += 1;
              if (failureStage === 'later semantic removal' && semanticMutations === 2) {
                throw new Error('injected later semantic removal failure');
              }
              return (target.replaceGraphAndSubject as (...values: unknown[]) => unknown)
                .apply(target, args);
            };
          }
          const value = Reflect.get(target, property, receiver);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const injectedInventory = failureStage === 'inventory deletion'
        ? { deleteAppliedCatalogHeadsV1: () => { throw new Error('injected inventory failure'); } }
        : internals.rfc64PersistenceV1.inventory;

      await expect(commitPreparedRfc64AppliedCatalogAuthorityDeactivationsV1({
        store: injectedStore,
        inventory: injectedInventory,
        prepared: [prepared],
      })).rejects.toThrow('catalog semantic authority deactivation failed');
      for (const [index, seal] of seals.entries()) {
        await expectCatalogSemanticClosure(author, seal, `rollout-atomic-${index}`, true);
      }
      expect(author.readRfc64AppliedCatalogHeadV1({
        catalogScopeDigest: catalogScopeDigest(),
        authorAddress: AUTHOR,
      })).not.toBeNull();

      await commitPreparedRfc64AppliedCatalogAuthorityDeactivationsV1({
        store: internals.store,
        inventory: internals.rfc64PersistenceV1.inventory,
        prepared: [prepared],
      });
      for (const [index, seal] of seals.entries()) {
        await expectCatalogSemanticClosure(author, seal, `rollout-atomic-${index}`, false);
      }
      expect(author.readRfc64AppliedCatalogHeadV1({
        catalogScopeDigest: catalogScopeDigest(),
        authorAddress: AUTHOR,
      })).toBeNull();
    },
    30_000,
  );

  it('pauses and resumes existing catalog authority without deleting it', async () => {
    const dataDir = await createDataDir('rollout-kill-switch');
    const persistentStorePath = join(dataDir, 'oxigraph');
    const author = await startAgent({
      name: 'kill-switch-author',
      activation: {
        ...activation('catalog'),
        autoPublish: {
          peers: [],
          catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
        },
      },
      dataDir,
      persistentStorePath,
    });
    vi.spyOn(author, 'getCustodialAgentPrivateKey').mockReturnValue(AUTHOR_WALLET.privateKey);
    const seal = await authorSeal(84n);
    const applied = await author.recordRfc64PublicCatalogAssetV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      assertionCoordinate: 'kill-switch-preservation' as never,
      publicQuads: PROJECTION_QUADS,
      seal: assertionSealFromCanonical(seal),
    });
    expect(applied).not.toBeNull();
    await seedCatalogSemanticClosure(author, seal, 'kill-switch-preservation');
    await expectCatalogSemanticClosure(author, seal, 'kill-switch-preservation', true);
    const stopped = await restartAgent(author, {
      name: 'kill-switch-active',
      activation: activation('catalog', true),
      dataDir,
      persistentStorePath,
    });
    expect(stopped.rfc64PublicCatalogStatsV1()).toBeNull();
    expect(stopped.getSyncContextGraphIds()).toContain(CONTEXT_GRAPH_ID);
    expect(stopped.readRfc64AppliedCatalogHeadV1({
      catalogScopeDigest: catalogScopeDigest(),
      authorAddress: AUTHOR,
    })).toMatchObject({ currentCatalogHeadDigest: applied?.currentCatalogHeadDigest });
    await expectCatalogSemanticClosure(stopped, seal, 'kill-switch-preservation', true);
    const resumed = await restartAgent(stopped, {
      name: 'kill-switch-cleared',
      activation: activation('catalog'),
      dataDir,
      persistentStorePath,
    });
    expect(resumed.rfc64PublicCatalogStatsV1()).toMatchObject({ started: true });
    expect(resumed.getSyncContextGraphIds()).not.toContain(CONTEXT_GRAPH_ID);
    expect(resumed.readRfc64AppliedCatalogHeadV1({
      catalogScopeDigest: catalogScopeDigest(),
      authorAddress: AUTHOR,
    })).toMatchObject({ currentCatalogHeadDigest: applied?.currentCatalogHeadDigest });
    await expectCatalogSemanticClosure(resumed, seal, 'kill-switch-preservation', true);
  }, 30_000);

  it('retains durable catalog authority for pre-activation standalone controls', async () => {
    const dataDir = await createDataDir('rollout-standalone');
    const persistentStorePath = join(dataDir, 'oxigraph');
    const author = await startAgent({
      name: 'standalone-author',
      activation: {
        ...activation('catalog'),
        autoPublish: {
          peers: [],
          catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
        },
      },
      dataDir,
      persistentStorePath,
    });
    vi.spyOn(author, 'getCustodialAgentPrivateKey').mockReturnValue(AUTHOR_WALLET.privateKey);
    const applied = await author.recordRfc64PublicCatalogAssetV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      assertionCoordinate: 'rollout-standalone-compatibility' as never,
      publicQuads: PROJECTION_QUADS,
      seal: assertionSealFromCanonical(await authorSeal(83n)),
    });
    expect(applied).not.toBeNull();
    const restarted = await restartAgent(author, {
      name: 'standalone-compatibility',
      dataDir,
      persistentStorePath,
      config: {
        rfc64CatalogDeploymentProfile: DEPLOYMENT,
        rfc64PublicCatalogBootstrap: {
          acceptedPublicPolicies: [{ policyEnvelope: policyEnvelope(), targets: [] }],
        },
      },
    });
    expect(restarted.rfc64PublicCatalogStatsV1()).toMatchObject({ started: true });
    expect(restarted.readRfc64AppliedCatalogHeadV1({
      catalogScopeDigest: catalogScopeDigest(),
      authorAddress: AUTHOR,
    })).toMatchObject({
      currentCatalogHeadDigest: applied?.currentCatalogHeadDigest,
      catalogVersion: '1',
      inventoryRowCount: '1',
    });
  }, 30_000);

  it('cold-bootstraps a valid shadow head as staged-only with no applied head', async () => {
    const author = await startAgent({
      name: 'shadow-author',
      activation: {
        ...activation('catalog'),
        autoPublish: {
          peers: [],
          catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
        },
      },
    });
    vi.spyOn(author, 'getCustodialAgentPrivateKey').mockReturnValue(AUTHOR_WALLET.privateKey);
    const published = await author.recordRfc64PublicCatalogAssetV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      assertionCoordinate: 'rollout-shadow-bootstrap' as never,
      publicQuads: PROJECTION_QUADS,
      seal: assertionSealFromCanonical(await authorSeal(82n)),
    });
    const shadow = await startAgent({
      name: 'shadow-receiver',
      activation: {
        ...activation('shadow'),
        bootstrap: {
          acceptedPublicPolicies: [{
            policyEnvelope: policyEnvelope(),
            targets: [{ authorAddress: AUTHOR, providers: [author.peerId] }],
          }],
          retryIntervalMs: 1_000,
        },
      },
      config: { syncContextGraphs: [] },
    });
    // Subscribe only after the provider connection exists. Otherwise the first
    // pass probes a provider it can only find through mDNS; where multicast is
    // unavailable (e.g. macOS without Local Network access) that probe times
    // out and admission backs the provider off for 15s.
    await connectBothWays(author, shadow);
    shadow.subscribeToContextGraph(CONTEXT_GRAPH_ID);
    await vi.waitFor(() => {
      expect(shadow.readRfc64PublicCatalogBootstrapStatusV1()?.targets[0]).toMatchObject({
        mode: 'shadow',
        outcome: 'shadow-staged',
        stagedHeadDigest: published?.currentCatalogHeadDigest,
        appliedHeadDigest: null,
      });
    }, { timeout: 20_000, interval: 100 });
    const shadowExecution = shadow.readRfc64CatalogShadowExecutionStatusV1();
    expect(shadowExecution).toMatchObject({
      receiverStaging: {
        authoritativeApplyCount: 0,
        stagingObserved: true,
        stageOnlyInvariantSatisfied: true,
      },
    });
    expect(shadowExecution!.receiverStaging.trackedTargets).toBeGreaterThanOrEqual(1);
    expect(shadowExecution!.receiverStaging.staged).toBeGreaterThanOrEqual(1);
    expect(shadow.readRfc64AppliedCatalogHeadV1({
      catalogScopeDigest: catalogScopeDigest(),
      authorAddress: AUTHOR,
    })).toBeNull();
  }, 30_000);

  it('records staging from normal announcements for a rollout-only lifecycle canary', async () => {
    const shadow = await startAgent({
      name: 'lifecycle-shadow-receiver',
      config: {
        ...custodialAuthorConfig(),
        rfc64CatalogActivation: {
          deploymentProfile: DEPLOYMENT,
          rollout: {
            defaultMode: 'legacy',
            contextGraphModes: { [CONTEXT_GRAPH_ID]: 'shadow' },
          },
        },
      },
    });
    await shadow.createContextGraph({
      id: CONTEXT_GRAPH_ID,
      name: 'Lifecycle shadow receiver',
      callerAgentAddress: AUTHOR,
    });
    await shadow.whenRfc64CatalogResponsibilitiesIdleV1();

    const author = await startAgent({
      name: 'lifecycle-shadow-author',
      activation: {
        ...activation('catalog'),
        autoPublish: {
          peers: [shadow.peerId],
          catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
        },
      },
    });
    vi.spyOn(author, 'getCustodialAgentPrivateKey').mockReturnValue(AUTHOR_WALLET.privateKey);
    await connectBothWays(author, shadow);
    const published = await author.recordRfc64PublicCatalogAssetV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      assertionCoordinate: 'rollout-lifecycle-shadow-announcement' as never,
      publicQuads: PROJECTION_QUADS,
      seal: assertionSealFromCanonical(await authorSeal(85n)),
    });
    expect(published).not.toBeNull();

    await vi.waitFor(() => {
      const shadowExecution = shadow.readRfc64CatalogShadowExecutionStatusV1();
      expect(shadowExecution).toMatchObject({
        contextGraphCount: 1,
        receiverStaging: {
          authoritativeApplyCount: 0,
          stagingObserved: true,
          stageOnlyInvariantSatisfied: true,
        },
      });
      expect(shadowExecution!.receiverStaging.trackedTargets).toBeGreaterThanOrEqual(1);
      expect(shadowExecution!.receiverStaging.staged).toBeGreaterThanOrEqual(1);
    }, { timeout: 20_000, interval: 100 });
    expect(shadow.readRfc64AppliedCatalogHeadV1({
      catalogScopeDigest: catalogScopeDigest(),
      authorAddress: AUTHOR,
    })).toBeNull();
  }, 30_000);
});

async function connectBothWays(a: DKGAgent, b: DKGAgent): Promise<void> {
  const address = (agent: DKGAgent) => {
    const tcp = agent.multiaddrs.find((candidate) => candidate.includes('/tcp/'));
    if (tcp === undefined) throw new Error('agent has no TCP multiaddr');
    return tcp;
  };
  await a.node.libp2p.dial(multiaddr(address(b)));
  await b.node.libp2p.dial(multiaddr(address(a)));
}

async function expectCatalogSemanticClosure(
  agent: DKGAgent,
  seal: CanonicalGraphScopedAuthorSealV1,
  assertionCoordinate: string,
  present: boolean,
): Promise<void> {
  const swmGraph = deriveRfc64PublicSwmGraphV1(
    CONTEXT_GRAPH_ID,
    seal.reservedKaId as never,
  );
  const placement = deriveCanonicalGraphScopedAuthorSealPlacementV1({
    contextGraphId: CONTEXT_GRAPH_ID,
    subGraphName: null,
    authorAddress: AUTHOR,
    assertionCoordinate: assertionCoordinate as never,
  });
  const store = (agent as unknown as { store: OxigraphStore }).store;
  await expect(store.hasGraph(swmGraph)).resolves.toBe(present);
  const sealRows = await store.query(
    `SELECT ?p ?o WHERE { GRAPH <${placement.metaGraph}> { `
      + `<${placement.subject}> ?p ?o } } LIMIT 1`,
  );
  expect(sealRows.type).toBe('bindings');
  if (sealRows.type !== 'bindings') throw new Error('expected seal bindings');
  expect(sealRows.bindings.length > 0).toBe(present);
}

async function seedCatalogSemanticClosure(
  agent: DKGAgent,
  seal: CanonicalGraphScopedAuthorSealV1,
  assertionCoordinate: string,
): Promise<void> {
  const swmGraph = deriveRfc64PublicSwmGraphV1(
    CONTEXT_GRAPH_ID,
    seal.reservedKaId as never,
  );
  const store = (agent as unknown as { store: OxigraphStore }).store;
  await store.insert([
    ...PROJECTION_QUADS.map((quad) => ({ ...quad, graph: swmGraph })),
    ...projectCanonicalGraphScopedAuthorSealRowsV1(seal, {
      contextGraphId: CONTEXT_GRAPH_ID,
      subGraphName: null,
      authorAddress: AUTHOR,
      assertionCoordinate: assertionCoordinate as never,
    }),
  ]);
}

async function prepareLateAuthorityPromotionFixtureV1(params: Readonly<{
  name: string;
  assertionCoordinate: string;
  shareOperationId: string;
  kaNumber: bigint;
  projectOwnerCatalog?: boolean;
  deferFinalizedAuthority?: boolean;
}>) {
  const chainAdapter = Object.assign(new NoChainAdapter(), {
    getEvmChainId: vi.fn(async () => 20430n),
    contextGraphAuthorityIndexRevisionReader: {
      resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes:
        vi.fn(async () => new Map()),
      readContextGraphAuthorityIndexSnapshots: vi.fn(async () => new Map()),
      readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
      whenIdle: vi.fn(async () => undefined),
    },
  });
  const agent = await startAgent({
    name: params.name,
    config: {
      ...custodialAuthorConfig(chainAdapter),
      rfc64CatalogDeploymentProfile: DEPLOYMENT,
    },
  });
  await installRfc64UnregisteredAuthorityEvidenceV1(agent);
  await agent.reconcileRfc64CatalogAccessAuthorityV1(
    CONTEXT_GRAPH_ID,
    undefined,
    { kind: 'finalized-absence' },
  );
  agent.subscribeToContextGraph(CONTEXT_GRAPH_ID);
  await agent.whenRfc64CatalogResponsibilitiesIdleV1();
  await seedRfc64SwmWorkspaceV1(agent, params);
  if (params.projectOwnerCatalog === true) {
    await agent.afterDurableSwmPromotionV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      assertionCoordinate: params.assertionCoordinate,
      lifecycleAgentAddress: AUTHOR,
      shareOperationId: params.shareOperationId,
      ctx: createOperationContext('share'),
    });
    await agent.awaitInFlightRfc64SwmInventoryObserversV1();
    await agent.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
  } else {
    const recorded = await agent.recordRfc64SwmAuthorInventoryShadowV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      assertionCoordinate: params.assertionCoordinate,
      lifecycleAgentAddress: AUTHOR,
      shareOperationId: params.shareOperationId,
    });
    if (recorded.status !== 'applied') {
      throw new Error(`fixture owner inventory row was not applied: ${JSON.stringify(recorded)}`);
    }
  }

  const ownerScope = Object.freeze({
    networkId: NETWORK_ID,
    contextGraphId: CONTEXT_GRAPH_ID,
    governanceChainId: null,
    governanceContractAddress: null,
    ownershipTransitionDigest: null,
    subGraphName: null,
    authorAddress: AUTHOR,
    era: '0',
  });
  const ownerScopeDigest = computeSwmAuthorInventoryScopeDigestV1(ownerScope);
  const finalizedAuthority = composeRfc64FinalizedCatalogAuthorityV1({
    networkId: NETWORK_ID,
    contextGraphId: CONTEXT_GRAPH_ID,
    snapshot: parseRfc64AuthoritySnapshotV1(
      {
        ...finalizedAuthoritySnapshot(CONTEXT_GRAPH_ID, [], '0'),
        accessPolicy: 0,
      },
      9n,
    ),
  });
  const acceptFinalizedAuthority = () => {
    (agent as any).rfc64PublicCatalogServiceV1.acceptAuthoritativePolicySnapshot({
      policy: finalizedAuthority.policy,
      policyDigest: finalizedAuthority.policyDigest,
      roster: finalizedAuthority.roster,
    });
  };
  if (params.deferFinalizedAuthority !== true) acceptFinalizedAuthority();
  const targetScope = Object.freeze({
    networkId: NETWORK_ID,
    contextGraphId: CONTEXT_GRAPH_ID,
    governanceChainId: finalizedAuthority.policy.governanceChainId,
    governanceContractAddress: finalizedAuthority.policy.governanceContractAddress,
    ownershipTransitionDigest: finalizedAuthority.policy.ownershipTransitionDigest,
    subGraphName: null,
    authorAddress: AUTHOR,
    era: finalizedAuthority.policy.era,
  });
  return Object.freeze({
    agent,
    assertionCoordinate: params.assertionCoordinate,
    shareOperationId: params.shareOperationId,
    kaNumber: params.kaNumber,
    kaUal: `did:dkg:${NETWORK_ID}/${AUTHOR}/${params.kaNumber}`,
    ownerScope,
    ownerScopeDigest,
    targetScope,
    targetScopeDigest: computeSwmAuthorInventoryScopeDigestV1(targetScope),
    acceptFinalizedAuthority,
  });
}

type LateAuthorityFixtureV1 = Awaited<ReturnType<typeof prepareLateAuthorityPromotionFixtureV1>>;

const LATE_AUTHORITY_SECOND_SHARE = Object.freeze({
  assertionCoordinate: 'late-authority-second-share',
  shareOperationId: 'late-authority-second-share-operation',
  kaNumber: 98n,
});

function readOwnerSignedListV1(fixture: LateAuthorityFixtureV1) {
  return fixture.agent.readRfc64SwmAuthorInventorySnapshotV1({
    inventoryScopeDigest: fixture.ownerScopeDigest,
    authorAddress: AUTHOR,
  });
}

/** Name a share on the owner-signed list, also when the graph's finalized policy is accepted already. */
async function addToOwnerSignedListV1(
  fixture: LateAuthorityFixtureV1,
  share: Readonly<{ assertionCoordinate: string; shareOperationId: string }>,
): Promise<void> {
  const prepared = await (fixture.agent as any).prepareRfc64SwmAuthorInventoryRowV1({
    contextGraphId: CONTEXT_GRAPH_ID,
    assertionCoordinate: share.assertionCoordinate,
    lifecycleAgentAddress: AUTHOR,
    shareOperationId: share.shareOperationId,
  });
  expect(prepared).toMatchObject({ status: 'live' });
  await maintainRfc64SwmAuthorInventoryV1((fixture.agent as any).rfc64PersistenceV1.swmAuthorInventory, {
    scope: fixture.ownerScope as never,
    row: prepared.row,
    issuedAt: prepared.issuedAt,
    signer: Object.freeze({
      issuer: AUTHOR,
      signDigest: (digest: Uint8Array) => AUTHOR_WALLET.signMessage(digest),
    }),
  });
}

/** The same version of the fixture's asset, stored once more under another operation that the head then names. */
async function moveHeadToOtherOperationV1(
  fixture: LateAuthorityFixtureV1, shareOperationId: string, quads: readonly Quad[],
): Promise<void> {
  const common = {
    store: fixture.agent.store,
    graphManager: new GraphManager(fixture.agent.store),
    contextGraphId: CONTEXT_GRAPH_ID,
    kaUal: fixture.kaUal,
    assertionVersion: '1',
    shareOperationId,
  };
  await storeKnowledgeAssetOperationPublicQuads({
    ...common,
    quads: [...quads],
    privateTripleCount: 0,
    publisherPeerId: 'another-peer',
    accessPolicy: 'public',
    agentAddress: AUTHOR,
    timestamp: new Date(),
  });
  await storeKnowledgeAssetWorkspaceHead(common);
}

/** The new inventory and the catalog that peers get name exactly these shares; the former list is done. */
function expectCarriedOverV1(fixture: LateAuthorityFixtureV1, assertionCoordinates: readonly string[]): void {
  expect(fixture.agent.readRfc64SwmAuthorInventorySnapshotV1({
    inventoryScopeDigest: fixture.targetScopeDigest,
    authorAddress: AUTHOR,
  })?.rows.map(({ assertionCoordinate }) => assertionCoordinate).sort()).toEqual([...assertionCoordinates].sort());
  expect(fixture.agent.readRfc64AppliedCatalogHeadV1({
    catalogScopeDigest: computeAuthorCatalogScopeDigestV1({ ...fixture.targetScope, bucketCount: '1' } as never),
    authorAddress: AUTHOR,
  })).toMatchObject({ inventoryRowCount: String(assertionCoordinates.length) });
  expect(readOwnerSignedListV1(fixture)).toBeNull();
}

async function installRfc64UnregisteredAuthorityEvidenceV1(
  agent: DKGAgent,
): Promise<void> {
  const evidence = await mintRfc64UnregisteredReplicaAuthorityEvidenceV1({
    networkId: NETWORK_ID,
    contextGraphId: CONTEXT_GRAPH_ID,
    ownerAddress: AUTHOR,
    accessPolicy: 0,
    publishPolicy: 0,
    publishAuthorityAccountId: '0',
    memberAddresses: [],
    rosterVersion: '0',
    signer: {
      issuer: AUTHOR,
      signDigest: (digest) => AUTHOR_WALLET.signMessage(digest),
    },
  });
  const subject = contextGraphDataGraphUri(CONTEXT_GRAPH_ID);
  const ontologyGraph = contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);
  await (agent as unknown as { store: TripleStore }).store.insert([
    {
      subject,
      predicate: RFC64_UNREGISTERED_REPLICA_AUTHORITY_PREDICATE_V1,
      object: `"${evidence}"`,
      graph: ontologyGraph,
    },
  ]);
}

async function seedRfc64SwmWorkspaceV1(
  agent: DKGAgent,
  params: Readonly<{
    assertionCoordinate: string;
    shareOperationId: string;
    kaNumber: bigint;
  }>,
  assertionVersion = '1',
): Promise<void> {
  const canonicalSeal = await authorSeal(params.kaNumber, assertionVersion);
  const seal = assertionSealFromCanonical(canonicalSeal);
  const assertionUri = contextGraphAssertionUri(
    CONTEXT_GRAPH_ID,
    AUTHOR,
    params.assertionCoordinate as never,
  );
  const metaGraph = contextGraphMetaUri(CONTEXT_GRAPH_ID);
  // A later version takes the place of the seal before it.
  await agent.store.deleteByPattern({ graph: metaGraph, subject: assertionUri });
  await agent.store.insert(buildAssertionSealQuads({
    assertionUri,
    metaGraph,
    merkleRoot: seal.merkleRoot,
    authorAddress: seal.authorAddress,
    authorAttestationR: seal.authorAttestationR,
    authorAttestationVS: seal.authorAttestationVS,
    authorSchemeVersion: seal.authorSchemeVersion,
    chainId: seal.chainId,
    kav10Address: seal.kav10Address,
    reservedKaId: seal.reservedKaId!,
    finalizedAtIso: seal.finalizedAtIso,
    contentScopeVersion: seal.contentScopeVersion!,
    kaUal: seal.kaUal!,
    assertionVersion: seal.assertionVersion!,
    publicTripleCount: seal.publicTripleCount!,
    privateTripleCount: seal.privateTripleCount!,
  }));
  const graphManager = new GraphManager(agent.store);
  await storeKnowledgeAssetOperationPublicQuads({
    store: agent.store,
    graphManager,
    contextGraphId: CONTEXT_GRAPH_ID,
    shareOperationId: params.shareOperationId,
    kaUal: canonicalSeal.kaUal,
    assertionVersion: canonicalSeal.assertionVersion,
    quads: PROJECTION_QUADS,
    privateTripleCount: 0,
    publisherPeerId: agent.peerId,
    accessPolicy: 'public',
    agentAddress: AUTHOR,
    timestamp: new Date(canonicalSeal.assertionFinalizedAt),
  });
  await storeKnowledgeAssetWorkspaceHead({
    store: agent.store,
    graphManager,
    contextGraphId: CONTEXT_GRAPH_ID,
    kaUal: canonicalSeal.kaUal,
    assertionVersion: canonicalSeal.assertionVersion,
    shareOperationId: params.shareOperationId,
  });
}

function catalogScopeDigest() {
  return computeAuthorCatalogScopeDigestV1({
    networkId: NETWORK_ID,
    contextGraphId: CONTEXT_GRAPH_ID,
    governanceChainId: null,
    governanceContractAddress: null,
    ownershipTransitionDigest: null,
    subGraphName: null,
    authorAddress: AUTHOR,
    era: '0' as never,
    bucketCount: '1' as never,
  });
}

async function authorSeal(kaNumber: bigint, assertionVersion = '1'): Promise<CanonicalGraphScopedAuthorSealV1> {
  const kaId = ((BigInt(AUTHOR) << 96n) | kaNumber).toString();
  const assertionMerkleRoot = ethers.hexlify(
    computeFlatKCRootV10([...PROJECTION_QUADS], []),
  ) as Digest32V1;
  const typedData = buildAuthorAttestationTypedData({
    chainId: BigInt(DEPLOYMENT.assertedAtChainId),
    kav10Address: DEPLOYMENT.assertedAtKav10Address,
    merkleRoot: ethers.getBytes(assertionMerkleRoot),
    authorAddress: AUTHOR,
    reservedKaId: BigInt(kaId),
  });
  const signature = ethers.Signature.from(await AUTHOR_WALLET.signTypedData(
    typedData.domain,
    typedData.types,
    typedData.message,
  ));
  const seal = {
    assertionMerkleRoot,
    authorAddress: AUTHOR,
    authorAttestationR: signature.r,
    authorAttestationVS: signature.yParityAndS,
    authorSchemeVersion: '1',
    assertedAtChainId: DEPLOYMENT.assertedAtChainId,
    assertedAtKav10Address: KAV10,
    reservedKaId: kaId,
    assertionFinalizedAt: '2026-07-19T12:34:56.789Z',
    contentScopeVersion: '2',
    kaUal: `did:dkg:${NETWORK_ID}/${AUTHOR}/${kaNumber}`,
    assertionVersion,
    publicTripleCount: String(PROJECTION_QUADS.length),
    privateTripleCount: '0',
    privateMerkleRoot: null,
  } as unknown as CanonicalGraphScopedAuthorSealV1;
  assertCanonicalGraphScopedAuthorSealV1(seal);
  return seal;
}

function assertionSealFromCanonical(seal: CanonicalGraphScopedAuthorSealV1): AssertionSeal {
  return {
    merkleRoot: ethers.getBytes(seal.assertionMerkleRoot),
    authorAddress: seal.authorAddress,
    authorAttestationR: ethers.getBytes(seal.authorAttestationR),
    authorAttestationVS: ethers.getBytes(seal.authorAttestationVS),
    authorSchemeVersion: 1,
    chainId: BigInt(seal.assertedAtChainId),
    kav10Address: seal.assertedAtKav10Address,
    reservedKaId: BigInt(seal.reservedKaId),
    finalizedAtIso: seal.assertionFinalizedAt,
    contentScopeVersion: 2,
    kaUal: seal.kaUal,
    assertionVersion: seal.assertionVersion,
    publicTripleCount: Number(seal.publicTripleCount),
    privateTripleCount: Number(seal.privateTripleCount),
    rootEntities: [],
  };
}


it('retains a genuine last-close reconnect raised during the receiver drain', async () => {
  const edge = await startAgent({ name: 'replay-last-close-successor', activation: activation('catalog') });
  const peer = '12D3KooWReconnectDuringReceiverDrain';
  const remotePeer = { toString: () => peer };
  let connected = true;
  vi.spyOn(edge.node.libp2p, 'getPeers').mockImplementation(() => connected ? [remotePeer] as never : []);
  vi.spyOn((edge as any).networkAdmissionCoordinator, 'ensureAdmitted').mockResolvedValue(true);
  vi.spyOn(edge as any, 'enrichPeerStoreFromInboundCircuit').mockResolvedValue(undefined);
  vi.spyOn(edge as any, 'drainPendingSenderKeyForPeer').mockResolvedValue(0);
  vi.spyOn(edge, 'queueSyncFromPeerOnConnect').mockReturnValue(true);
  vi.spyOn(edge, 'reannounceRfc64CatalogHeadsToPeerV1').mockResolvedValue({ announced: 0, failed: 0, manifest: [] });
  const service = (edge as any).rfc64PublicCatalogServiceV1;
  const reserve = vi.spyOn(Rfc64CatalogReplayRecoveryRuntimeV1.prototype, 'reservePeer');
  const deferred = vi.spyOn(Rfc64CatalogReplayRecoveryRuntimeV1.prototype, 'reserveDeferred');
  const request = vi.spyOn(service, 'requestCatalogHeadReplay').mockResolvedValue({
    kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_COMPLETION_KIND_V2, heads: [],
  });
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  vi.spyOn(service, 'whenReceiverIdleForContextGraph').mockImplementationOnce(async () => { entered(); await held; });
  let now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
  const open = () => edge.node.libp2p.dispatchEvent(new CustomEvent('connection:open', { detail: {
    remotePeer, remoteAddr: { toString: () => '/ip4/127.0.0.1/tcp/1' },
    direction: 'inbound', timeline: { open: now },
  } } as any));
  try {
    open(); await started;
    for (let i = 0; i < 20; i++) open();
    expect(request).toHaveBeenCalledOnce();
    // Closing one of several live connections is not a new peer generation.
    edge.node.libp2p.dispatchEvent(new CustomEvent('connection:close', { detail: { remotePeer, timeline: { open: now, close: now } } } as any));
    open();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(edge.readRfc64CatalogRuntimeSelectionV1().connectionReplay?.pendingScopes).toBe(1);
    expect(reserve.mock.calls.filter(call => call[2] === peer)).toHaveLength(1);
    const currentFence = reserve.mock.results.find((_, i) => reserve.mock.calls[i][2] === peer)?.value;
    expect(currentFence).not.toBeNull();
    connected = false;
    edge.node.libp2p.dispatchEvent(new CustomEvent('connection:close', { detail: { remotePeer, timeline: { open: now, close: now } } } as any));
    connected = true; open();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(edge.readRfc64CatalogRuntimeSelectionV1().connectionReplay?.pendingScopes).toBe(2);
    const peerFences = reserve.mock.results.filter((_, i) => reserve.mock.calls[i][2] === peer).map(result => result.value);
    expect(peerFences).toEqual([currentFence]);
    expect(deferred.mock.calls.some(call => call[0] === CONTEXT_GRAPH_ID)).toBe(true);
    release();
    await vi.waitFor(() => expect(edge.readRfc64CatalogRuntimeSelectionV1().connectionReplay?.activePeers).toBe(0));
    expect(request).toHaveBeenCalledOnce();
    expect(edge.readRfc64CatalogRuntimeSelectionV1().connectionReplay?.pendingScopes).toBe(1);
    now += 60_001;
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2), { timeout: 3_000 });
    const completedFences = reserve.mock.results.filter((_, i) => reserve.mock.calls[i][2] === peer).map(result => result.value);
    expect(completedFences).toHaveLength(2);
    expect(completedFences[1]).not.toBe(currentFence);
    await vi.waitFor(() => expect(edge.readRfc64CatalogRuntimeSelectionV1().connectionReplay?.pendingScopes).toBe(0));
  } finally { release(); clock.mockRestore(); }
}, 15_000);

it('reads SWM authority selection without traversing connection replay diagnostics', async () => {
  const edge = await startAgent({ name: 'replay-lightweight-selection', activation: activation('catalog') });
  const reservation = edge.prepareRfc64CatalogConnectionReplayV1('12D3KooWSelectionProbe');
  reservation?.reject();
  const status = vi.spyOn(Rfc64CatalogReplayConnectionRuntimeV1.prototype, 'status');
  const authority = edge.resolveRfc64SwmRecoveryRuntimeAuthorityV1(CONTEXT_GRAPH_ID);
  expect(authority.active).toBe(true);
  expect(status).not.toHaveBeenCalled();
  expect(edge.readRfc64CatalogRuntimeSelectionV1().connectionReplay).toBeDefined();
  expect(status).toHaveBeenCalledOnce();
});


function twoReplayGraphsActivation(): ReturnType<typeof activation> {
  const graphA = `${AUTHOR}/receiving-a` as ContextGraphIdV1;
  const input = activation('catalog');
  return { ...input,
    rollout: { ...input.rollout, contextGraphModes: { [CONTEXT_GRAPH_ID]: 'catalog', [graphA]: 'catalog' } },
    bootstrap: { acceptedPublicPolicies: [{ policyEnvelope: policyEnvelope(), targets: [] }, { policyEnvelope: unsignedOpenContextGraphPolicyEnvelopeV1(
      buildOpenOwnerContextGraphPolicyV1({ networkId: NETWORK_ID, contextGraphId: graphA, ownerAddress: AUTHOR })), targets: [] }] },
  };
}

it.each(['configured', 'compatibility'] as const)('announces durable serving B via %s while the edge receives A', async mode => {
  const graphA = `${AUTHOR}/receiving-a`;
  const both = twoReplayGraphsActivation();
  const input = mode === 'configured' ? both : { ...both,
    rollout: { ...both.rollout, contextGraphModes: { [graphA]: 'catalog' as const } },
    bootstrap: { ...both.bootstrap, acceptedPublicPolicies: both.bootstrap!.acceptedPublicPolicies!.slice(1) },
  };
  const { provider } = await startAppliedOpenReplayProvider('serving-only-connection-' + mode, input);
  if (mode === 'compatibility') provider.acceptOpenContextGraphPolicyV1({ networkId: NETWORK_ID, contextGraphId: CONTEXT_GRAPH_ID, ownerAddress: AUTHOR });
  provider.subscribeToContextGraph(graphA);
  if (mode === 'configured') { provider.subscribeToContextGraph(CONTEXT_GRAPH_ID); provider.unsubscribeFromContextGraph(CONTEXT_GRAPH_ID); }
  await provider.whenRfc64PublicCatalogBootstrapIdleV1();
  expect(provider.listActiveRfc64CatalogReplayContextGraphIdsV1()).toContain(graphA);
  expect(provider.listActiveRfc64CatalogReplayContextGraphIdsV1()).not.toContain(CONTEXT_GRAPH_ID);
  expect(provider.listServingRfc64CatalogReplayContextGraphIdsV1()).toContain(CONTEXT_GRAPH_ID);
  const sent = vi.spyOn((provider as any).router, 'send').mockResolvedValue(Uint8Array.of(1));
  const service = (provider as any).rfc64PublicCatalogServiceV1;
  const request = vi.spyOn(service, 'requestCatalogHeadReplay').mockResolvedValue({ kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_COMPLETION_KIND_V2, heads: [] });
  const peer = '12D3KooWServingOnlyConnection';
  provider.prepareRfc64CatalogConnectionReplayV1(peer)!.admit();
  await vi.waitFor(() => expect(provider.readRfc64CatalogRuntimeSelectionV1().connectionReplay?.pendingScopes).toBe(0));
  expect(sent.mock.calls.map(([, , data]) => parseRfc64PublicCatalogHeadAnnouncementV1(data).contextGraphId)).toContain(CONTEXT_GRAPH_ID);
  expect(request.mock.calls.some(([input]) => (input as { contextGraphId: string }).contextGraphId === CONTEXT_GRAPH_ID)).toBe(false);
});

it('shares the agent transport limit between full recovery and connection announcements across graphs', async () => {
  const { provider } = await startAppliedOpenReplayProvider('agent-shared-transport', twoReplayGraphsActivation());
  const graphA = `${AUTHOR}/receiving-a`;
  provider.subscribeToContextGraph(graphA);
  provider.subscribeToContextGraph(CONTEXT_GRAPH_ID);
  await provider.whenRfc64PublicCatalogBootstrapIdleV1();
  const peers = ['12D3KooWBoundA', '12D3KooWBoundB', '12D3KooWBoundC'];
  vi.spyOn(provider.node.libp2p, 'getPeers').mockReturnValue(peers.map(peer => ({ toString: () => peer })) as never);
  const active = new Set<string>(); let maximum = 0; let overlap = false; let entered = 0; let draining = false;
  const releases: (() => void)[] = [];
  const hold = async (peer: string) => {
    overlap ||= active.has(peer); active.add(peer); maximum = Math.max(maximum, active.size); entered++;
    if (!draining) await new Promise<void>(resolve => releases.push(resolve)); active.delete(peer);
  };
  const service = (provider as any).rfc64PublicCatalogServiceV1;
  vi.spyOn(service, 'requestCatalogHeadReplay').mockImplementation(async (input: any) => {
    await hold(input.remotePeerId); return { kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_COMPLETION_KIND_V2, heads: [] };
  });
  const sent = vi.spyOn((provider as any).router, 'send').mockImplementation(async (peer: any) => {
    await hold(peer.toString()); return Uint8Array.of(1);
  });
  const recovery = provider.requestRfc64CatalogHeadReplaysFromConnectedPeersV1(graphA);
  try {
    await vi.waitFor(() => expect(entered).toBe(2));
    provider.prepareRfc64CatalogConnectionReplayV1(peers[0])!.admit();
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(entered).toBe(2); expect(sent).not.toHaveBeenCalled();
    // Drain deterministically, retaining assertions outside mocked best-effort ports.
    for (let pass = 0; pass < 40; pass++) {
      releases.splice(0).forEach(release => release());
      await new Promise(resolve => setTimeout(resolve, 5));
      if (active.size === 0 && provider.readRfc64CatalogRuntimeSelectionV1().connectionReplay?.pendingScopes === 0) break;
    }
    await recovery;
    expect(sent).toHaveBeenCalled(); expect(maximum).toBe(2); expect(overlap).toBe(false);
    expect(provider.readRfc64CatalogRuntimeSelectionV1().connectionReplay?.pendingScopes).toBe(0);
  } finally { draining = true; releases.splice(0).forEach(release => release()); await recovery; }
}, 15_000);
