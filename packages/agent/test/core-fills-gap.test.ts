import type { VmRecoveryRotationTarget } from '../src/vm-recovery-rotation-policy.js';
/**
 * Phase D — Cores fill their own gaps.
 *
 * When a Core signs a StorageACK for a PUBLIC CG it becomes a storage node for
 * it. The chain-driven VM reconciler (Phase B) must then run for that CG even
 * without a member subscription, so a Core that was offline during the next
 * publish learns the missed KA from chain on restart and pulls it core-first.
 *
 * This file pins the Phase-D-specific agent seams that the pure
 * reconcile-cursor / chain-reconciler unit tests can't reach:
 *
 *   1. `recordCoreHostedPublicCg` — the StorageACK pre-sign chokepoint. Marks
 *      PUBLIC CGs `coreHosted` (persisted), skips curated/unknown/non-numeric.
 *   2. The lifted reconcile gate — sweep + per-CG reconcile run for a
 *      `coreHosted` CG that has NO member subscription.
 *   3. The `core-fill` telemetry — a host-only reconcile that promotes KAs to
 *      VM emits the distinct `core-fill` replication event.
 *
 * The reconcile→VM engine itself is covered by `chain-reconcile-e2e.test.ts`;
 * here we only prove the host-only path lights it up end-to-end.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { MockChainAdapter, buildKnowledgeAssetUal } from '@origintrail-official/dkg-chain';
import { ethers } from 'ethers';

// Hand-rolled call recorder (replaces vitest spy factories): wraps an
// implementation, records every argument tuple on `.calls`, and returns the
// implementation's result. `vi` is retained ONLY for deterministic fake-timer
// clock control (legitimate time, not a behavior mock).
function recorder<A extends unknown[], R>(impl: (...args: A) => R) {
  const calls: A[] = [];
  const fn = (...args: A): R => {
    calls.push(args);
    return impl(...args);
  };
  return Object.assign(fn, { calls });
}

/** Model admitted exact (argument four) or legacy (argument seven) work explicitly.
 * Uncalled readiness/cancellation sentinels remain outside this boundary. */
function admittedRecoveryWork<Args extends unknown[], Result extends object>(
  work: (...args: Args) => Promise<Result>,
  optionsIndex: 3 | 6 = 3,
) {
  return async (...args: Args) => {
    const options = args[optionsIndex] as { onWorkStarted?: () => void } | undefined;
    options?.onWorkStarted?.();
    return { ...await work(...args), admission: 'work-started' as const };
  };
}
import {
  KnowledgeAssetWorkspaceHeadCorruptError,
  computeFlatKCRootV10,
} from '@origintrail-official/dkg-publisher';
import {
  DKG_ONTOLOGY,
  SYSTEM_CONTEXT_GRAPHS,
  contextGraphDataGraphUri, contextGraphDataUri, contextGraphMetaUri,
  contextGraphWorkspaceGraphUri,
  contextGraphWorkspaceMetaGraphUri,
  createGraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, type TripleStore } from '@origintrail-official/dkg-storage';
import type {
  ReplicationEvent,
  ContextGraphSubscriptionRecord,
  ContextGraphSubscriptionStore,
} from '../src/dkg-agent-types.js';
import { DKGAgent } from '../src/index.js';
import { DKGAgentBase } from '../src/dkg-agent-base.js';
import {
  VmReconcileSchedulingRuntime,
  type OrdinalOutcome,
  type OrdinalRecoveryTarget,
  type PendingOrdinalRecoveryResult,
} from '../src/chain-reconciler.js';
import { buildReconciledKnowledgeAssetUal, packKnowledgeAssetIdFromIdentity } from '../src/ka-identity.js';
import { CONFIRMATION_AGE_MS } from '../src/reconcile-cursor.js';
import {
  graphHoldsTriple,
  knowledgeAssetSharedMemoryGraph,
  knowledgeAssetVerifiedMemoryGraph,
  stageKnowledgeAssetInSharedMemory,
} from './_helpers/staged-knowledge-asset.js';
import { storeKnowledgeAssetThroughSync } from './_helpers/synced-knowledge-asset.js';
import type { ContextGraphReconcileResult } from '../src/vm-reconcile-service.js';
import { VmRecoveryProviderPolicy } from '../src/vm-recovery-provider-policy.js';

interface AgentInternals {
  createContextGraph(opts: { id: string; name: string; description?: string; private?: boolean; callerAgentAddress?: string }): Promise<void>;
  registerContextGraph(id: string, opts?: { callerAgentAddress?: string }): Promise<{ onChainId: string; txHash?: string }>;
  recordCoreHostedPublicCg(cgId: string, swmGraphId?: string): Promise<string>;
  reconcileChainOrdinal(
    localCgId: string,
    onChainCgId: bigint,
    ordinal: number,
    headBlock: number | undefined,
    options?: {
      isTargetCurrent?: () => boolean;
    },
  ): Promise<OrdinalOutcome>;
  recoverVmReconcileBatch(
    localCgId: string,
    onChainCgId: bigint,
    targets: readonly OrdinalRecoveryTarget[],
    headBlock: number | undefined,
    isTargetCurrent: () => boolean,
    signal?: AbortSignal,
  ): Promise<PendingOrdinalRecoveryResult>;
  syncContextGraphFromConnectedPeers(contextGraphId: string, options?: { includeSharedMemory?: boolean; maxPeers?: number; peerRotationKey?: string }): Promise<unknown>;
  runVmReconcileForCg(
    localCgId: string,
    source?: 'live' | 'periodic' | 'manual',
  ): Promise<ContextGraphReconcileResult>;
  executeVmReconcileForCg(
    localCgId: string,
    source: 'live' | 'periodic' | 'manual',
  ): Promise<ContextGraphReconcileResult>;
  runVmReconcileSweep(): Promise<void>;
  scheduleVmReconcileSweep(): void;
  subscribedContextGraphs: Map<string, { subscribed: boolean; syncMode?: 'on-demand' | 'always-on'; coreHosted?: boolean; onChainId?: string; lastReconciledOrdinal?: number }>;
  gossipRegistered: Set<string>;
  vmReconcileScheduling: VmReconcileSchedulingRuntime<unknown>;
  store: TripleStore;
  chain: MockChainAdapter & {
    getContextGraphAccessPolicy?: (id: bigint) => Promise<number>;
    isContextGraphActiveOnChain?: (id: bigint) => Promise<boolean>;
  };
}

/**
 * Without a real `start()` the `DKGNode` getter throws on `peerId` access,
 * which `setContextGraphSubscription`'s membership bookkeeping hits. Stub a
 * structurally-typed node so the subscription map mutation path runs. Mirrors
 * `v10-ack-provider-wiring.test.ts`.
 */
function stubNode(agent: DKGAgent): void {
  (agent as unknown as { node: unknown }).node = {
    peerId: '12D3KooWCoreFillTestPeer',
    libp2p: { getPeers: () => [] },
  };
  // These fixtures exercise reconcile mechanics after target admission. Their
  // synthetic CG ids do not have corresponding live policy slots, so model the
  // independent read-authority prerequisite explicitly. Denial is covered by
  // vm-reconcile-self-prime.test.ts and private-read-chain-authority.test.ts.
  agent.canReadContextGraph = async () => true;
}

function emptyCatchupStats() {
  return {
    connectedPeers: 1,
    totalPeers: 1,
    syncCapablePeers: 1,
    peersTried: 1,
    peersSucceeded: 1,
    dataSynced: 0,
    sharedMemorySynced: 0,
    denied: false,
    diagnostics: {
      noProtocolPeers: 0,
      durable: {
        fetchedMetaTriples: 0,
        fetchedDataTriples: 0,
        insertedMetaTriples: 0,
        insertedDataTriples: 0,
        bytesReceived: 0,
        resumedPhases: 0,
        emptyResponses: 1,
        metaOnlyResponses: 0,
        dataRejectedMissingMeta: 0,
        rejectedKcs: 0,
        failedPeers: 0,
      },
      sharedMemory: {
        fetchedMetaTriples: 0,
        fetchedDataTriples: 0,
        insertedMetaTriples: 0,
        insertedDataTriples: 0,
        bytesReceived: 0,
        resumedPhases: 0,
        emptyResponses: 1,
        droppedDataTriples: 0,
        failedPeers: 0,
      },
    },
  };
}

function vmRecoveryTarget(
  localCgId: string,
  ordinal: number,
  kaId = String(ordinal),
): VmRecoveryRotationTarget {
  return {
    localCgId,
    onChainCgId: '1',
    ordinal,
    ual: `did:dkg:base:84532/0x0000000000000000000000000000000000000001/${kaId}`,
    merkleRoot: `root-${kaId}`,
    kaId,
    reason: 'no-swm' as const,
  };
}

/** Seed a local SWM snapshot for one KA under a CG and return its flat-KC root. */
async function seedSwmSnapshot(store: TripleStore, localCgId: string, entity: string, value: string): Promise<Uint8Array> {
  const wsGraph = contextGraphWorkspaceGraphUri(localCgId);
  const wsMetaGraph = contextGraphWorkspaceMetaGraphUri(localCgId);
  await store.insert([
    { subject: entity, predicate: 'http://schema.org/name', object: `"${value}"`, graph: wsGraph },
    { subject: `urn:dkg:share:${entity}`, predicate: 'http://dkg.io/ontology/rootEntity', object: entity, graph: wsMetaGraph },
  ]);
  return computeFlatKCRootV10(
    [{ subject: entity, predicate: 'http://schema.org/name', object: `"${value}"`, graph: '' }],
    [],
  );
}

const STAGED_KA_AUTHOR = '0x9277a1a194fcadbb60d8df0c472e7909ead50e33';

/** Register one KA on chain under the root of a single name triple. */
function registerKnowledgeAsset(
  chain: MockChainAdapter,
  onChainCgId: bigint,
  kaNumber: bigint,
  entity: string,
  value: string,
): bigint {
  chain.getLatestMerkleRootAuthor = async () => STAGED_KA_AUTHOR;
  const kaId = packKnowledgeAssetIdFromIdentity({ agentAddress: STAGED_KA_AUTHOR, kaNumber });
  chain.__registerKC({
    kaId,
    contextGraphId: onChainCgId,
    merkleRootHex: ethers.hexlify(computeFlatKCRootV10(
      [{ subject: entity, predicate: 'http://schema.org/name', object: `"${value}"`, graph: '' }],
      [],
    )),
    chunks: [],
  });
  return kaId;
}

const nameTriple = (entity: string, value: string) => ({
  subject: entity,
  predicate: 'http://schema.org/name',
  object: `"${value}"`,
});

function stagedKnowledgeAssetScope(chain: MockChainAdapter, kaNumber: bigint, author = STAGED_KA_AUTHOR) {
  return createGraphKnowledgeAssetScope(buildKnowledgeAssetUal(chain.chainId, author, kaNumber), '1');
}

/** The Verified Memory graph a promotion of that KA must land in. */
function stagedVerifiedMemoryGraph(
  chain: MockChainAdapter,
  localCgId: string,
  kaNumber: bigint,
  author = STAGED_KA_AUTHOR,
): string {
  return knowledgeAssetVerifiedMemoryGraph(localCgId, stagedKnowledgeAssetScope(chain, kaNumber, author));
}

/** Stage that KA's shared-memory copy in its own graph, with its workspace head. */
function stageKnowledgeAssetSharedMemory(
  store: TripleStore,
  chain: MockChainAdapter,
  localCgId: string,
  kaNumber: bigint,
  entity: string,
  value: string,
): Promise<void> {
  return stageKnowledgeAssetInSharedMemory({
    store,
    contextGraphId: localCgId,
    scope: stagedKnowledgeAssetScope(chain, kaNumber),
    triples: [nameTriple(entity, value)],
    shareOperationId: `staged-share-${kaNumber}`,
  });
}

/** Register a KA on chain and stage its shared-memory copy. */
async function stageRegisteredKnowledgeAsset(
  store: TripleStore,
  chain: MockChainAdapter,
  localCgId: string,
  onChainCgId: bigint,
  kaNumber: bigint,
  entity: string,
  value: string,
): Promise<bigint> {
  const kaId = registerKnowledgeAsset(chain, onChainCgId, kaNumber, entity, value);
  await stageKnowledgeAssetSharedMemory(store, chain, localCgId, kaNumber, entity, value);
  return kaId;
}

describe('Phase D — recordCoreHostedPublicCg', () => {
  let agent: DKGAgent | null = null;
  const saved: ContextGraphSubscriptionRecord[] = [];
  const deleted: string[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    if (agent) {
      await agent.stop().catch(() => undefined);
      agent = null;
    }
    saved.length = 0;
    deleted.length = 0;
  });

  async function boot(): Promise<AgentInternals> {
    const chain = new MockChainAdapter();
    const retained = new Map<string, ContextGraphSubscriptionRecord>();
    agent = await DKGAgent.create({
      name: 'CoreFillTest',
      chainAdapter: chain,
      contextGraphSubscriptionStore: {
        loadAll: async () => [...retained.values()].map((row) => ({ ...row })),
        save: async (record) => { saved.push(record); retained.set(record.id, { ...record }); },
        delete: async (id) => { deleted.push(id); retained.delete(id); },
      },
    });
    stubNode(agent);
    chain.isContextGraphActiveOnChain = async () => true;
    return agent as unknown as AgentInternals;
  }

  it('marks a PUBLIC CG core-hosted (subscribed=false) and persists it', async () => {
    const internals = await boot();
    internals.chain.getContextGraphAccessPolicy = async () => 0; // public

    await internals.recordCoreHostedPublicCg('42');

    const sub = internals.subscribedContextGraphs.get('42');
    expect(sub).toBeDefined();
    expect(sub!.coreHosted).toBe(true);
    expect(sub!.subscribed).toBe(false);
    expect(sub!.onChainId).toBe('42');

    // Persisted across restart — the whole point of Phase D.
    const persisted = saved.find((r) => r.id === '42');
    expect(persisted?.coreHosted).toBe(true);
    expect(persisted?.subscribed).toBe(false);
  });

  it('records a public hosted CG for ACK-backed adapters without a liveness probe', async () => {
    const internals = await boot();
    internals.chain.getContextGraphAccessPolicy = async () => 0; // public
    (internals.chain as { isContextGraphActiveOnChain?: unknown }).isContextGraphActiveOnChain = undefined;

    await internals.recordCoreHostedPublicCg('43');

    const sub = internals.subscribedContextGraphs.get('43');
    expect(sub?.coreHosted).toBe(true);
    expect(sub?.onChainId).toBe('43');
    expect(saved.find((r) => r.id === '43')?.coreHosted).toBe(true);
  });

  it('memoizes ACK-backed access-policy reads when the adapter has no liveness probe', async () => {
    const internals = await boot();
    const getContextGraphAccessPolicy = recorder(async () => 0);
    internals.chain.getContextGraphAccessPolicy = getContextGraphAccessPolicy;
    (internals.chain as { isContextGraphActiveOnChain?: unknown }).isContextGraphActiveOnChain = undefined;

    await internals.recordCoreHostedPublicCg('43');
    await internals.recordCoreHostedPublicCg('43');

    expect(getContextGraphAccessPolicy.calls).toHaveLength(1);
    expect((internals as any).onChainAccessPolicyCache.get('43')).toBe(0);
  });

  it('falls back to ACK-backed policy read when the liveness probe times out', async () => {
    const internals = await boot();
    const getContextGraphAccessPolicy = recorder(async () => 0);
    internals.chain.getContextGraphAccessPolicy = getContextGraphAccessPolicy;
    internals.chain.isContextGraphActiveOnChain = recorder(() => new Promise<boolean>(() => undefined));

    vi.useFakeTimers();
    try {
      const recorded = internals.recordCoreHostedPublicCg('45');
      await vi.advanceTimersByTimeAsync(2_500);
      await recorded;
    } finally {
      vi.useRealTimers();
    }

    expect(getContextGraphAccessPolicy.calls.at(-1)).toEqual([45n]);
    expect(internals.subscribedContextGraphs.get('45')?.coreHosted).toBe(true);
  });

  it('closes namespace verification before a durable recording can begin policy work', async () => {
    const agent = await boot();
    const host = agent as any;
    const generation = host.coreHostRecordingGeneration;
    const name = 'closing-during-name-read';
    const pending = Promise.withResolvers<string>();
    const started = Promise.withResolvers<void>();
    host.chain.getContextGraphNameHash = async () => { started.resolve(); return pending.promise; };
    const policy = recorder(async () => 0);
    agent.chain.getContextGraphAccessPolicy = policy;
    const recording = host.recordCoreHostedPublicCg('47', name, { namespaceVerified: true, durable: true });
    await started.promise;
    host.coreHostRecordingsClosed = true;
    pending.resolve(ethers.keccak256(ethers.toUtf8Bytes(name)));
    await expect(recording).resolves.toBe('closed');
    expect(host.coreHostRecordingGeneration).toBe(generation);
    expect(policy.calls).toHaveLength(0);
    expect(agent.subscribedContextGraphs.has(name)).toBe(false);
    expect(saved.some(row => row.id === name)).toBe(false);
  });

  it('lets in-flight core-host recordings finish while shutdown is draining', async () => {
    const internals = await boot();
    let resolvePolicy!: (value: number) => void;
    internals.chain.getContextGraphAccessPolicy = recorder(() => new Promise<number>((resolve) => {
      resolvePolicy = resolve;
    }));
    (internals.chain as { isContextGraphActiveOnChain?: unknown }).isContextGraphActiveOnChain = undefined;

    const recording = internals.recordCoreHostedPublicCg('48', 'late-hosted');
    (internals as any).coreHostRecordingsClosed = true;
    resolvePolicy(0);
    await recording;

    expect(internals.subscribedContextGraphs.get('late-hosted')?.coreHosted).toBe(true);
    expect(saved.find((r) => r.id === 'late-hosted')?.coreHosted).toBe(true);
  });

  it('ignores late core-host recording completions from abandoned drain generations after restart', async () => {
    const internals = await boot();
    let resolvePolicy!: (value: number) => void;
    internals.chain.getContextGraphAccessPolicy = recorder(() => new Promise<number>((resolve) => {
      resolvePolicy = resolve;
    }));
    (internals.chain as { isContextGraphActiveOnChain?: unknown }).isContextGraphActiveOnChain = undefined;

    const recording = internals.recordCoreHostedPublicCg('49', 'late-after-timeout');
    (internals as any).coreHostRecordingGeneration += 1;
    // Simulate a later restart opening new recordings; the abandoned
    // continuation captured the previous generation and must still be ignored.
    (internals as any).coreHostRecordingsClosed = false;
    resolvePolicy(0);
    await recording;

    expect(internals.subscribedContextGraphs.get('late-after-timeout')).toBeUndefined();
    expect(saved.find((r) => r.id === 'late-after-timeout')).toBeUndefined();
  });

  it('uses cached public access policy when liveness fails and the fallback policy read flakes', async () => {
    const internals = await boot();
    ((internals as any).onChainAccessPolicyCache as Map<string, 0 | 1>).set('50', 0);
    internals.chain.isContextGraphActiveOnChain = recorder(async () => {
      throw new Error('liveness rpc unavailable');
    });
    const getContextGraphAccessPolicy = recorder(async (): Promise<number> => {
      throw new Error('rpc unavailable');
    });
    internals.chain.getContextGraphAccessPolicy = getContextGraphAccessPolicy;

    await internals.recordCoreHostedPublicCg('50', 'cached-public');

    expect(getContextGraphAccessPolicy.calls).toEqual([]);
    expect(internals.subscribedContextGraphs.get('cached-public')?.coreHosted).toBe(true);
    expect(saved.find((r) => r.id === 'cached-public')?.coreHosted).toBe(true);
  });

  it('forces a fresh policy read after liveness proves the slot is live', async () => {
    const internals = await boot();
    ((internals as any).onChainAccessPolicyCache as Map<string, 0 | 1>).set('51', 0);
    internals.chain.isContextGraphActiveOnChain = recorder(async () => true);
    const getContextGraphAccessPolicy = recorder(async () => 1);
    internals.chain.getContextGraphAccessPolicy = getContextGraphAccessPolicy;

    await internals.recordCoreHostedPublicCg('51', 'stale-cache-curated');

    expect(getContextGraphAccessPolicy.calls.at(-1)).toEqual([51n]);
    expect(internals.subscribedContextGraphs.get('stale-cache-curated')).toBeUndefined();
    expect(saved.find((r) => r.id === 'stale-cache-curated')).toBeUndefined();
  });

  it('falls back to ACK-backed policy read when the liveness probe rejects', async () => {
    const internals = await boot();
    const getContextGraphAccessPolicy = recorder(async () => 0);
    internals.chain.getContextGraphAccessPolicy = getContextGraphAccessPolicy;
    internals.chain.isContextGraphActiveOnChain = recorder(async () => {
      throw new Error('rpc unavailable');
    });

    await internals.recordCoreHostedPublicCg('46');

    expect(getContextGraphAccessPolicy.calls.at(-1)).toEqual([46n]);
    expect(internals.subscribedContextGraphs.get('46')?.coreHosted).toBe(true);
    expect(saved.find((r) => r.id === '46')?.coreHosted).toBe(true);
  });

  it('bounds ACK-backed access-policy reads when the adapter has no liveness probe', async () => {
    const internals = await boot();
    internals.chain.getContextGraphAccessPolicy = async () => new Promise<number>(() => undefined);
    (internals.chain as { isContextGraphActiveOnChain?: unknown }).isContextGraphActiveOnChain = undefined;
    vi.useFakeTimers();
    try {
      let settled = false;
      const recording = internals.recordCoreHostedPublicCg('44')
        .finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(2_499);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await recording;

      expect(settled).toBe(true);
      expect(internals.subscribedContextGraphs.get('44')).toBeUndefined();
      expect(saved.find((r) => r.id === '44')).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops accepting and drains core-host recordings deterministically', async () => {
    const internals = await boot();
    const getContextGraphAccessPolicy = recorder(async () => 0);
    internals.chain.getContextGraphAccessPolicy = getContextGraphAccessPolicy;
    (internals as any).coreHostRecordingsClosed = true;
    await expect(internals.recordCoreHostedPublicCg('47')).resolves.toBe('closed');
    expect(getContextGraphAccessPolicy.calls).toHaveLength(0);
    expect(internals.subscribedContextGraphs.has('47')).toBe(false);

    (internals as any).coreHostRecordingsClosed = false;
    const recordings = (internals as any).coreHostRecordings as Set<Promise<void>>;
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstBase = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let firstTracked!: Promise<void>;
    firstTracked = firstBase.finally(() => {
      recordings.delete(firstTracked);
      let secondTracked!: Promise<void>;
      secondTracked = new Promise<void>((resolve) => { releaseSecond = resolve; })
        .finally(() => { recordings.delete(secondTracked); });
      recordings.add(secondTracked);
    });
    recordings.add(firstTracked);

    const drained = (internals as any).drainCoreHostRecordings();
    releaseFirst();
    await Promise.resolve();
    await Promise.resolve();
    expect(recordings.size).toBe(1);
    releaseSecond();
    await drained;

    expect(recordings.size).toBe(0);
  });

  it('bounds core-host recording drain during shutdown', async () => {
    const internals = await boot();
    const recordings = (internals as any).coreHostRecordings as Set<Promise<void>>;
    recordings.add(new Promise<void>(() => undefined));
    const log = (internals as any).log;
    const origWarn = log.warn.bind(log);
    const warn = recorder((...a: unknown[]) => origWarn(...a));
    log.warn = warn;
    const generationBeforeDrain = (internals as any).coreHostRecordingGeneration;

    vi.useFakeTimers();
    try {
      const drained = (internals as any).drainCoreHostRecordings();
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(drained).resolves.toBeUndefined();

      expect(recordings.size).toBe(0);
      expect((internals as any).coreHostRecordingGeneration).toBe(generationBeforeDrain + 1);
      expect(warn.calls).toContainEqual([
        expect.anything(),
        expect.stringContaining('timed out draining 1 core-host recording'),
      ]);
    } finally {
      recordings.clear();
      vi.useRealTimers();
    }
  });

  it('keys the host row under the cleartext swmGraphId (not the numeric id) on first ACK', async () => {
    // Regression: on the first ACK for a CG we only host, there is no local
    // mapping yet, so without the cleartext hint the row would land under the
    // numeric id ("1") instead of the local CG name ("devnet-test"), and the
    // reconciler would sync against the wrong namespace.
    const internals = await boot();
    internals.chain.getContextGraphAccessPolicy = async () => 0; // public

    await internals.recordCoreHostedPublicCg('1', 'devnet-test');

    // Recorded under the cleartext local id, with the numeric on-chain id bound.
    const sub = internals.subscribedContextGraphs.get('devnet-test');
    expect(sub).toBeDefined();
    expect(sub!.coreHosted).toBe(true);
    expect(sub!.onChainId).toBe('1');
    // NOT under the numeric id.
    expect(internals.subscribedContextGraphs.get('1')).toBeUndefined();
    const persisted = saved.find((r) => r.id === 'devnet-test');
    expect(persisted?.coreHosted).toBe(true);
  });

  it('uses an equal numeric swmGraphId hint as the same local id', async () => {
    const internals = await boot();
    internals.chain.getContextGraphAccessPolicy = async () => 0;

    await internals.recordCoreHostedPublicCg('8', '8');

    expect(internals.subscribedContextGraphs.get('8')?.coreHosted).toBe(true);
  });

  it('keeps an all-digit cleartext hint that differs from the on-chain id', async () => {
    const internals = await boot();
    internals.chain.getContextGraphAccessPolicy = async () => 0;

    await internals.recordCoreHostedPublicCg('5', '99');

    expect(internals.subscribedContextGraphs.get('99')).toMatchObject({
      coreHosted: true,
      onChainId: '5',
    });
    expect(internals.subscribedContextGraphs.get('5')).toBeUndefined();
  });

  describe('when ContextGraphCreated staged a name-hash placeholder first (Base #33)', () => {
    const cleartext = 'acme-fun-facts';
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(cleartext)).toLowerCase();

    /** Durable writes are queued asynchronously; wait for them, not for a fixed time. */
    async function waitForCondition(check: () => boolean): Promise<void> {
      const deadline = Date.now() + 5_000;
      while (!check()) {
        if (Date.now() > deadline) throw new Error('condition not met in time');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }

    async function bootWithPlaceholder(): Promise<AgentInternals & Record<string, any>> {
      const internals = await boot() as AgentInternals & Record<string, any>;
      internals.chain.getContextGraphAccessPolicy = async () => 0;
      expect(internals.stageOnChainContextGraphBindingFromNameHash(nameHash, '7')).toBe(nameHash);
      return internals;
    }

    it('hosts under the cleartext swmGraphId whose commitment is the placeholder hash', async () => {
      const internals = await bootWithPlaceholder();

      await internals.recordCoreHostedPublicCg('7', cleartext);

      expect(internals.subscribedContextGraphs.get(cleartext)).toMatchObject({
        coreHosted: true,
        subscribed: false,
        onChainId: '7',
        onChainHash: nameHash,
      });
      expect(internals.subscribedContextGraphs.has(nameHash)).toBe(false);
      expect(internals.resolveLocalCgIdByOnChainId(7n)).toBe(cleartext);
      expect(saved.find((row) => row.id === cleartext)).toMatchObject({ coreHosted: true, onChainHash: nameHash });
    });

    it('self-heals a hosted row trapped under the hash by an earlier release', async () => {
      const internals = await bootWithPlaceholder();
      // 10.0.18 recorded the hosting obligation under the placeholder.
      internals.setContextGraphSubscription(nameHash, {
        ...internals.subscribedContextGraphs.get(nameHash),
        syncMode: 'always-on',
        coreHosted: true,
      });
      await waitForCondition(() => saved.some((row) => row.id === nameHash && row.coreHosted === true));

      await internals.recordCoreHostedPublicCg('7', cleartext);

      expect(internals.subscribedContextGraphs.has(nameHash)).toBe(false);
      expect(internals.subscribedContextGraphs.get(cleartext)).toMatchObject({ coreHosted: true, onChainId: '7' });
      // The durable hash row is gone too, or restart would resurrect the trap.
      await waitForCondition(() => deleted.includes(nameHash));
    });

    it('keeps the placeholder when the hint is not the committed name', async () => {
      const internals = await bootWithPlaceholder();

      // Rows are keyed by the namespace holding the ACK copy; a namespace that
      // is not the graph's committed name is refused (the StorageACK gate
      // declines such a request before any copy exists), and the placeholder
      // is left for name resolution to adopt.
      await expect(internals.recordCoreHostedPublicCg('7', 'somebody-elses-name'))
        .resolves.toBe('namespace-conflict');

      expect(internals.subscribedContextGraphs.get(nameHash)).toMatchObject({ onChainId: '7' });
      expect(internals.subscribedContextGraphs.get(nameHash)?.coreHosted).toBeUndefined();
      expect(internals.subscribedContextGraphs.has('somebody-elses-name')).toBe(false);
    });
  });

  it('does NOT mark a CURATED CG (Cores host curated as opaque ciphertext, not VM)', async () => {
    const internals = await boot();
    internals.chain.getContextGraphAccessPolicy = async () => 1; // curated

    await internals.recordCoreHostedPublicCg('99');

    expect(internals.subscribedContextGraphs.get('99')?.coreHosted).toBeUndefined();
    expect(saved.find((r) => r.id === '99')).toBeUndefined();
  });

  it('does NOT mark an UNKNOWN CG even when the policy getter defaults to public', async () => {
    const internals = await boot();
    internals.chain.getContextGraphAccessPolicy = async () => 0;
    internals.chain.isContextGraphActiveOnChain = async () => false;

    await internals.recordCoreHostedPublicCg('123456');

    expect(internals.subscribedContextGraphs.get('123456')).toBeUndefined();
    expect(saved.find((r) => r.id === '123456')).toBeUndefined();
  });

  it('ignores a non-numeric id (cannot index the on-chain ordinal list)', async () => {
    const internals = await boot();
    internals.chain.getContextGraphAccessPolicy = async () => 0;

    await internals.recordCoreHostedPublicCg('not-a-number');

    expect(internals.subscribedContextGraphs.size).toBe(0);
    expect(saved).toHaveLength(0);
  });

  it('is idempotent — a second ACK for the same hosted CG does not churn state', async () => {
    const internals = await boot();
    internals.chain.getContextGraphAccessPolicy = async () => 0;

    await internals.recordCoreHostedPublicCg('7');
    const savesAfterFirst = saved.length;
    await internals.recordCoreHostedPublicCg('7');

    expect(internals.subscribedContextGraphs.get('7')?.coreHosted).toBe(true);
    expect(saved.length).toBe(savesAfterFirst); // no second persist
  });

  it('issues no chain read for an ACK on an already-recorded hosted public CG', async () => {
    // RPC budget: the pre-sign hook fires on EVERY StorageACK. Once the row is
    // recorded the outcome is a no-op, so it must not cost liveness + policy
    // reads per ACK.
    const internals = await boot();
    const isContextGraphActiveOnChain = recorder(async () => true);
    const getContextGraphAccessPolicy = recorder(async () => 0);
    internals.chain.isContextGraphActiveOnChain = isContextGraphActiveOnChain;
    internals.chain.getContextGraphAccessPolicy = getContextGraphAccessPolicy;

    await internals.recordCoreHostedPublicCg('1', 'devnet-test');
    expect(internals.subscribedContextGraphs.get('devnet-test')?.coreHosted).toBe(true);
    // First observation still proves liveness, then reads the policy.
    expect(isContextGraphActiveOnChain.calls).toEqual([[1n]]);
    expect(getContextGraphAccessPolicy.calls).toEqual([[1n]]);

    for (let ack = 0; ack < 5; ack += 1) {
      await internals.recordCoreHostedPublicCg('1', 'devnet-test');
    }

    expect(isContextGraphActiveOnChain.calls).toHaveLength(1);
    expect(getContextGraphAccessPolicy.calls).toHaveLength(1);
  });

  it('issues no chain read for a hosted public CG restored from the persisted row', async () => {
    const internals = await boot();
    const isContextGraphActiveOnChain = recorder(async () => true);
    const getContextGraphAccessPolicy = recorder(async () => 0);
    internals.chain.isContextGraphActiveOnChain = isContextGraphActiveOnChain;
    internals.chain.getContextGraphAccessPolicy = getContextGraphAccessPolicy;
    internals.subscribedContextGraphs.set('devnet-test', {
      subscribed: false, syncMode: 'always-on', onChainId: '1', coreHosted: true,
    });

    await internals.recordCoreHostedPublicCg('1', 'devnet-test');

    expect(isContextGraphActiveOnChain.calls).toEqual([]);
    expect(getContextGraphAccessPolicy.calls).toEqual([]);
    expect(saved).toHaveLength(0);
  });

  it('reads liveness BEFORE policy on the first observation of a hosted CG', async () => {
    const internals = await boot();
    const order: string[] = [];
    internals.chain.isContextGraphActiveOnChain = async () => { order.push('live'); return true; };
    internals.chain.getContextGraphAccessPolicy = async () => { order.push('policy'); return 0; };

    await internals.recordCoreHostedPublicCg('11', 'first-observation');

    expect(order).toEqual(['live', 'policy']);
    expect(internals.subscribedContextGraphs.get('first-observation')?.coreHosted).toBe(true);
  });

  it('still reads chain when a core-hosted row is bound to a DIFFERENT on-chain id', async () => {
    // The early-out is keyed on the on-chain id, not just the local row: a
    // local id re-created under a new chain graph (the old one deactivated)
    // is a first observation.
    const internals = await boot();
    const isContextGraphActiveOnChain = recorder(async (id: bigint) => id !== 5n);
    const getContextGraphAccessPolicy = recorder(async () => 0);
    internals.chain.isContextGraphActiveOnChain = isContextGraphActiveOnChain;
    internals.chain.getContextGraphAccessPolicy = getContextGraphAccessPolicy;
    internals.subscribedContextGraphs.set('devnet-test', {
      subscribed: false, onChainId: '5', coreHosted: true, lastReconciledOrdinal: 3,
    });

    await expect(internals.recordCoreHostedPublicCg('9', 'devnet-test')).resolves.toBe('recorded');

    expect(isContextGraphActiveOnChain.calls).toEqual([[9n], [5n]]);
    expect(getContextGraphAccessPolicy.calls).toEqual([[9n]]);
    const sub = internals.subscribedContextGraphs.get('devnet-test');
    expect(sub!.onChainId).toBe('9');
    expect(sub!.lastReconciledOrdinal).toBe(0);
  });

  it('keeps a host-only namespace on its graph while that graph is still live on chain', async () => {
    // One namespace reconciles one graph: taking it over for graph 9 would
    // strand the copies graph 5 still owes there.
    const internals = await boot();
    internals.chain.isContextGraphActiveOnChain = async () => true;
    internals.chain.getContextGraphAccessPolicy = async () => 0;
    internals.subscribedContextGraphs.set('devnet-test', {
      subscribed: false, onChainId: '5', coreHosted: true, lastReconciledOrdinal: 3,
    });

    await expect(internals.recordCoreHostedPublicCg('9', 'devnet-test'))
      .resolves.toBe('namespace-conflict');

    expect(internals.subscribedContextGraphs.get('devnet-test')).toMatchObject({
      onChainId: '5', lastReconciledOrdinal: 3,
    });
    expect(saved).toHaveLength(0);
  });

  it('never rebinds a core-hosted row to a DEACTIVATED on-chain id', async () => {
    const internals = await boot();
    internals.chain.isContextGraphActiveOnChain = async (id) => id !== 9n;
    const getContextGraphAccessPolicy = recorder(async () => 0);
    internals.chain.getContextGraphAccessPolicy = getContextGraphAccessPolicy;
    internals.subscribedContextGraphs.set('devnet-test', {
      subscribed: false, onChainId: '5', coreHosted: true, lastReconciledOrdinal: 3,
    });

    await internals.recordCoreHostedPublicCg('9', 'devnet-test');

    expect(getContextGraphAccessPolicy.calls).toEqual([]); // liveness gates the policy read
    expect(internals.subscribedContextGraphs.get('devnet-test')).toMatchObject({
      onChainId: '5', lastReconciledOrdinal: 3,
    });
    expect(saved).toHaveLength(0);
  });

  it('persists once when first ACKs for the same hosted CG race', async () => {
    // Both calls pass the pre-read early-out; the post-read check must still
    // stop the loser from re-persisting and re-triggering the reconcile.
    const internals = await boot();
    internals.chain.getContextGraphAccessPolicy = async () => 0;
    const origSet = (internals as any).commitContextGraphSubscription.bind(internals);
    const commitContextGraphSubscription = recorder((...a: unknown[]) => origSet(...a));
    (internals as any).commitContextGraphSubscription = commitContextGraphSubscription;

    await Promise.all([
      internals.recordCoreHostedPublicCg('12', 'raced-first-ack'),
      internals.recordCoreHostedPublicCg('12', 'raced-first-ack'),
    ]);

    expect(internals.subscribedContextGraphs.get('raced-first-ack')?.coreHosted).toBe(true);
    expect(commitContextGraphSubscription.calls).toHaveLength(1);
    await (internals as any).enqueueContextGraphSubscriptionPersistWrite('raced-first-ack', async () => undefined);
    expect(saved.filter(row => row.id === 'raced-first-ack')).toEqual([
      expect.objectContaining({ onChainId: '12', coreHosted: true, subscribed: false }),
    ]);
  });

  it('keys the host row under the ACK copy namespace even when another local row maps the graph', async () => {
    // The reconciler reads heads and writes VM metadata only in its row's own
    // namespace, so the row must be the namespace the copy was written to.
    const internals = await boot();
    let resolvePolicy!: (value: number) => void;
    internals.chain.getContextGraphAccessPolicy = () => new Promise<number>((resolve) => {
      resolvePolicy = resolve;
    });
    (internals.chain as { isContextGraphActiveOnChain?: unknown }).isContextGraphActiveOnChain = undefined;

    const recording = internals.recordCoreHostedPublicCg('13', 'publisher-hint');
    internals.subscribedContextGraphs.set('local-name', { subscribed: true, onChainId: '13' });
    resolvePolicy(0);
    await recording;

    expect(internals.subscribedContextGraphs.get('publisher-hint')).toMatchObject({
      coreHosted: true,
      onChainId: '13',
    });
    expect(internals.subscribedContextGraphs.get('local-name')?.coreHosted).toBeUndefined();
  });

  it('preserves a pre-existing member subscription while adding coreHosted', async () => {
    const internals = await boot();
    internals.chain.getContextGraphAccessPolicy = async () => 0;
    internals.subscribedContextGraphs.set('5', { subscribed: true, onChainId: '5', lastReconciledOrdinal: 3 });

    await internals.recordCoreHostedPublicCg('5');

    const sub = internals.subscribedContextGraphs.get('5');
    expect(sub!.subscribed).toBe(true);          // not clobbered
    expect(sub!.coreHosted).toBe(true);
    expect(sub!.lastReconciledOrdinal).toBe(3);  // watermark preserved
  });

  it('resets the reconcile watermark when a host-only local id rebinds to a NEW on-chain id', async () => {
    // Regression: a hosted public CG re-created/rebound under the same local id
    // must drop its stale `lastReconciledOrdinal`. The watermark counts
    // contiguous KAs promoted for the OLD chain graph; reusing it would make
    // the sweep resume at the wrong ordinal and permanently skip the new
    // graph's early KAs. The row must route through bindSubscriptionOnChainId
    // (which zeroes the watermark on an id change) rather than a bare overwrite.
    const internals = await boot();
    internals.chain.getContextGraphAccessPolicy = async () => 0; // public
    internals.chain.isContextGraphActiveOnChain = async (id) => id !== 5n; // 5 was retired
    // Existing host-only row bound to on-chain id 5 with reconcile progress.
    internals.subscribedContextGraphs.set('devnet-test', {
      subscribed: false, coreHosted: true, onChainId: '5', lastReconciledOrdinal: 3,
    });
    const storageAddr = await internals.chain.getDKGKnowledgeAssetsAddress();
    const ual = buildKnowledgeAssetUal(internals.chain.chainId, storageAddr, 777n);
    const root = new Uint8Array(32);
    root[31] = 3;
    const recentKey = (internals as any).vmReconcileCacheKey('devnet-test', ual, root);
    ((internals as any).recentReconciledUals as { add(key: string): void }).add(recentKey);

    // Same local id ("devnet-test"), but now hosting a DIFFERENT chain graph (9).
    await internals.recordCoreHostedPublicCg('9', 'devnet-test');

    const sub = internals.subscribedContextGraphs.get('devnet-test');
    expect(sub!.coreHosted).toBe(true);
    expect(sub!.onChainId).toBe('9');              // rebound to the new graph
    expect(sub!.lastReconciledOrdinal).toBe(0);    // stale watermark dropped
    expect(((internals as any).recentReconciledUals as { has(key: string): boolean }).has(recentKey)).toBe(false);
  });

  it('never rebinds a member subscription from an ACK, and waits for an unbound one', async () => {
    const internals = await boot();
    internals.chain.getContextGraphAccessPolicy = async () => 0;
    internals.subscribedContextGraphs.set('member-graph', {
      subscribed: true, onChainId: '5', lastReconciledOrdinal: 3,
    });
    internals.subscribedContextGraphs.set('unbound-member', { subscribed: true });

    await expect(internals.recordCoreHostedPublicCg('9', 'member-graph'))
      .resolves.toBe('namespace-conflict');
    await expect(internals.recordCoreHostedPublicCg('9', 'unbound-member'))
      .resolves.toBe('binding-pending');

    expect(internals.subscribedContextGraphs.get('member-graph')).toMatchObject({
      subscribed: true, onChainId: '5', lastReconciledOrdinal: 3,
    });
    expect(internals.subscribedContextGraphs.get('member-graph')?.coreHosted).toBeUndefined();
    expect(internals.subscribedContextGraphs.get('unbound-member')?.onChainId).toBeUndefined();
    expect(saved).toHaveLength(0);
  });

  it('leaves a dormant persisted subscription row alone', async () => {
    // Writing a fresh host-only row over a dormant member row would erase its
    // member intent and reconcile watermark in the store.
    const internals = await boot();
    internals.chain.getContextGraphAccessPolicy = async () => 0;
    (internals as any).contextGraphSubscriptionDormancyById.set('dormant-graph', 'activationCap');

    await expect(internals.recordCoreHostedPublicCg('9', 'dormant-graph')).resolves.toBe('dormant');

    expect(internals.subscribedContextGraphs.has('dormant-graph')).toBe(false);
    expect(saved).toHaveLength(0);
  });

  it('reclaims binding generations when subscription records are deleted', async () => {
    const internals = await boot();
    const bindingState = (internals as any).contextGraphBindingState as {
      generationCount: number;
    };

    for (let index = 0; index < 32; index += 1) {
      const localCgId = `deleted-binding-${index}`;
      const subscription = { subscribed: true };
      internals.subscribedContextGraphs.set(localCgId, subscription);
      (internals as any).bindSubscriptionOnChainId(localCgId, subscription, String(index + 1));
      expect((internals as any).deleteContextGraphSubscription(localCgId)).toBe(true);
    }

    expect(bindingState.generationCount).toBe(0);

    const reusedCgId = 'deleted-binding-reused';
    const oldSubscription = { subscribed: true };
    internals.subscribedContextGraphs.set(reusedCgId, oldSubscription);
    (internals as any).bindSubscriptionOnChainId(reusedCgId, oldSubscription, '100');
    const oldGeneration = (internals as any).captureContextGraphBindingGeneration(reusedCgId);
    (internals as any).deleteContextGraphSubscription(reusedCgId);
    expect((internals as any).isContextGraphBindingGenerationCurrent(
      reusedCgId,
      oldGeneration,
    )).toBe(false);
    const replacement = { subscribed: true };
    internals.subscribedContextGraphs.set(reusedCgId, replacement);
    (internals as any).bindSubscriptionOnChainId(reusedCgId, replacement, '101');
    const replacementGeneration = (internals as any).captureContextGraphBindingGeneration(
      reusedCgId,
    );

    expect(replacementGeneration).not.toBe(oldGeneration);
    expect((internals as any).isContextGraphBindingGenerationCurrent(
      reusedCgId,
      oldGeneration,
    )).toBe(false);

    expect(
      internals.subscribedContextGraphs.get(reusedCgId) === oldSubscription
      && (internals as any).isContextGraphBindingGenerationCurrent(
        reusedCgId,
        oldGeneration,
      ),
    ).toBe(false);
  });

  it('clears VM reconcile state and promotes durable mode when stale inactive on-chain ids are re-registered', async () => {
    const internals = await boot();
    const localCgId = 'stale-register';
    const ownerAddr = (internals.chain as unknown as { signerAddress: string }).signerAddress;

    await internals.createContextGraph({
      id: localCgId,
      name: 'Stale Register',
      private: true,
      callerAgentAddress: ownerAddr,
    });
    await internals.store.insert([{
      subject: `did:dkg:context-graph:${localCgId}`,
      predicate: `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`,
      object: '"5"',
      graph: contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY),
    }]);
    // This low-level fixture intentionally has no gossip runtime. Model a
    // valid already-live on-demand member, including the handler-registration
    // invariant that makes subscribeToContextGraph's promotion path idempotent.
    internals.subscribedContextGraphs.set(localCgId, {
      syncMode: 'on-demand', subscribed: true, onChainId: '5', lastReconciledOrdinal: 4,
    });
    internals.gossipRegistered.add(localCgId);
    internals.chain.isContextGraphActiveOnChain = async (id) => id !== 5n;

    const storageAddr = await internals.chain.getDKGKnowledgeAssetsAddress();
    const ual = buildKnowledgeAssetUal(internals.chain.chainId, storageAddr, 778n);
    const root = new Uint8Array(32);
    root[31] = 4;
    const recentKey = (internals as any).vmReconcileCacheKey(localCgId, ual, root);
    const recent = (internals as any).recentReconciledUals as { add(key: string): void; has(key: string): boolean };
    const fetchCooldown = (internals as any).vmReconcileFetchCooldowns as Map<
      string,
      { startedAt: number; owner: symbol }
    >;
    const peerCursor = (internals as any).vmReconcileCatchupPeerCursor as Map<string, number>;
    const peerOrder = (internals as any).vmReconcileCatchupPeerOrder as Map<string, unknown>;
    const reconcileCursors = (internals as any).reconcileCursors as Map<string, unknown>;
    recent.add(recentKey);
    fetchCooldown.set(localCgId, { startedAt: Date.now(), owner: Symbol(localCgId) });
    peerCursor.set(localCgId, 2);
    peerOrder.set(localCgId, { orderedPeers: ['peer-a'], nextPeerId: 'peer-a' });
    reconcileCursors.set(localCgId, { pending: new Set([0]) });

    await expect(internals.registerContextGraph(localCgId, { callerAgentAddress: ownerAddr }))
      .resolves.toMatchObject({ onChainId: expect.any(String) });

    const sub = internals.subscribedContextGraphs.get(localCgId);
    expect(sub?.onChainId).not.toBe('5');
    expect(sub?.syncMode).toBe('always-on');
    expect(sub?.lastReconciledOrdinal).toBe(0);
    expect(recent.has(recentKey)).toBe(false);
    expect(fetchCooldown.has(localCgId)).toBe(false);
    expect(peerCursor.has(localCgId)).toBe(false);
    expect(peerOrder.has(localCgId)).toBe(false);
    expect(reconcileCursors.has(localCgId)).toBe(false);
  });

  it('does not re-register an existing on-chain id when liveness is unknown', async () => {
    const internals = await boot();
    const localCgId = 'unknown-live-register';
    const ownerAddr = (internals.chain as unknown as { signerAddress: string }).signerAddress;

    await internals.createContextGraph({
      id: localCgId,
      name: 'Unknown Live Register',
      private: true,
      callerAgentAddress: ownerAddr,
    });
    await internals.store.insert([{
      subject: `did:dkg:context-graph:${localCgId}`,
      predicate: `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`,
      object: '"5"',
      graph: contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY),
    }]);
    // The number of its own registration, which is what lets it bind.
    internals.contextGraphBindingState.release(localCgId);
    internals.subscribedContextGraphs.set(localCgId, {
      subscribed: true, onChainId: '5', lastReconciledOrdinal: 4,
    });
    internals.chain.isContextGraphActiveOnChain = recorder(async () => {
      throw new Error('rpc unavailable');
    });
    const origRegisterOnChain = (internals as any).registerContextGraphOnChain.bind(internals);
    const registerOnChain = recorder((...a: unknown[]) => origRegisterOnChain(...a));
    (internals as any).registerContextGraphOnChain = registerOnChain;

    await expect(internals.registerContextGraph(localCgId, { callerAgentAddress: ownerAddr }))
      .rejects.toThrow(/liveness could not be verified/);

    expect(registerOnChain.calls).toEqual([]);
    expect(internals.subscribedContextGraphs.get(localCgId)).toMatchObject({
      subscribed: true,
      onChainId: '5',
      lastReconciledOrdinal: 4,
    });
  });
});

describe('Phase D - local-first VM reconcile and batch recovery', () => {
  let agent: DKGAgent | null = null;

  afterEach(async () => {
    if (agent) {
      await agent.stop().catch(() => undefined);
      agent = null;
    }
  });

  async function boot(contextGraphSubscriptionStore?: ContextGraphSubscriptionStore): Promise<AgentInternals> {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({
      name: 'VmReconcileDamping',
      chainAdapter: chain,
      contextGraphSubscriptionStore,
    });
    stubNode(agent);
    return agent as unknown as AgentInternals;
  }

  function registerUnmatchedKC(
    chain: MockChainAdapter,
    kaId: bigint,
    onChainCgId: bigint,
    merkleRootHex = '0x' + kaId.toString(16).padStart(64, '0'),
  ): void {
    chain.__registerKC({
      kaId,
      contextGraphId: onChainCgId,
      merkleRootHex,
      chunks: [],
    });
  }

  it('requests a missing legacy copy and checks a restored shared subject against the chain', async () => {
    const host = await boot();
    const { chain, store } = host;
    const id = '667', registered = 667n, kaId = 9617n;
    const graph = contextGraphMetaUri(id);
    const ual = buildReconciledKnowledgeAssetUal(chain.chainId, (await chain.getDKGKnowledgeAssetsAddress())!, kaId);
    const row = { subject: 'urn:asset:shared', predicate: 'urn:value', object: '"original"', graph: contextGraphDataUri(id) };
    const root = ethers.hexlify(computeFlatKCRootV10([row], []));
    registerUnmatchedKC(chain, kaId, registered, root);
    const roots = recorder(chain.getLatestMerkleRoot.bind(chain));
    chain.getLatestMerkleRoot = roots;
    const visit = () => host.reconcileChainOrdinal(id, registered, 0, 100);
    await store.insert([{ subject: ual, predicate: 'http://dkg.io/ontology/status', object: '"confirmed"', graph }]);
    // There is nothing to verify yet. Recovery reads the root lazily.
    await expect(visit()).resolves.toMatchObject({ status: 'pending',
      recovery: { ordinal: 0, ual, kaId: kaId.toString(), merkleRoot: '', reason: 'no-swm' } });
    expect(roots.calls).toHaveLength(0);
    await store.insert([ual, ual + '0'].map(subject => ({
      subject, predicate: 'http://dkg.io/ontology/entity', object: row.subject, graph,
    })));
    await store.insert([{ ...row, object: '"neighbor"' }]);
    await expect(visit()).resolves.toMatchObject({ status: 'pending',
      recovery: { ual, merkleRoot: root.slice(2), reason: 'no-swm' } });
    expect(roots.calls).toEqual([[kaId]]);
    // The local metadata has a stale root, but the restored row matches the chain.
    await store.insert([row, {
      subject: ual, predicate: 'http://dkg.io/ontology/merkleRoot', object: `"0x${'44'.repeat(32)}"`, graph,
    }]);
    await expect(visit()).resolves.toMatchObject({ status: 'already', kaId });
    expect(roots.calls).toEqual([[kaId], [kaId]]);
  });

  it('reconciles packed rootless ids through their canonical author/number UAL', async () => {
    const internals = await boot();
    const onChainCgId = 66n;
    const authorAddress = '0x9277a1a194fcadbb60d8df0c472e7909ead50e33';
    const kaNumber = 408n;
    const kaId = packKnowledgeAssetIdFromIdentity({ agentAddress: authorAddress, kaNumber });
    registerUnmatchedKC(internals.chain, kaId, onChainCgId);

    const reconcile = recorder(async () => 'already-confirmed' as const);
    (internals as any).getOrCreateFinalizationHandler = recorder(() => ({
      handleChainReconciledKC: reconcile,
    }));

    await expect(internals.reconcileChainOrdinal('66', onChainCgId, 0, undefined))
      .resolves.toEqual({ status: 'already', blockNumber: 0, kaId: expect.any(BigInt) });

    expect(reconcile.calls).toHaveLength(1);
    expect(reconcile.calls[0]?.[0]).toMatchObject({
      kaId,
      ual: buildKnowledgeAssetUal(internals.chain.chainId, authorAddress, kaNumber),
    });
  });

  it.each(['no-swm', 'verified-vm-metadata-pending', 'corrupt-head'] as const)(
    'queues chain-backed %s without starting inline recovery or consulting retired cache hooks',
    async (finalizationOutcome) => {
      const retiredHook = vi.fn(async () => { throw new Error('retired negative cache was consulted'); });
      const internals = await boot({
        loadAll: async () => [], save: async () => {}, delete: async () => {},
        loadVmReconcileNegative: retiredHook, saveVmReconcileNegative: retiredHook,
        deleteVmReconcileNegative: retiredHook, deleteVmReconcileNegativesForContextGraph: retiredHook,
      });
      const onChainCgId = 669n;
      const kaId = packKnowledgeAssetIdFromIdentity({ agentAddress: STAGED_KA_AUTHOR, kaNumber: 12n });
      const root = `0x${'a7'.repeat(32)}`;
      registerUnmatchedKC(internals.chain, kaId, onChainCgId, root);
      const finalized = vi.fn(async () => {
        if (finalizationOutcome === 'corrupt-head') throw new KnowledgeAssetWorkspaceHeadCorruptError('corrupt exact head');
        return finalizationOutcome;
      });
      (internals as any).getOrCreateFinalizationHandler = () => ({
        classifyChainReconcileLocalCandidate: async () => ({ kind: 'present' }),
        handleChainReconciledKC: finalized,
      });
      const inline = vi.fn(async () => { throw new Error('inline recovery started'); });
      internals.syncContextGraphFromConnectedPeers = inline;
      internals.recoverVmReconcileBatch = inline;

      const outcome = await internals.reconcileChainOrdinal('669', onChainCgId, 0, 100);
      expect(finalized).toHaveBeenCalledTimes(1);
      expect(outcome).toEqual(finalizationOutcome === 'corrupt-head' ? { status: 'pending' } : {
        status: 'pending', recovery: {
          ordinal: 0,
          ual: buildKnowledgeAssetUal(internals.chain.chainId, STAGED_KA_AUTHOR, 12n),
          merkleRoot: root.slice(2), kaId: kaId.toString(), reason: finalizationOutcome,
        },
      });
      expect(inline).not.toHaveBeenCalled();
      expect(retiredHook).not.toHaveBeenCalled();
    },
  );

  it('asks for the latest root and its publisher together on the chain-backed path', async () => {
    // Views issued in one turn share one batched request; an ordinal that stays
    // pending reads both again on every sweep.
    const internals = await boot();
    const onChainCgId = 670n;
    const kaId = packKnowledgeAssetIdFromIdentity({ agentAddress: STAGED_KA_AUTHOR, kaNumber: 13n });
    const root = `0x${'a8'.repeat(32)}`;
    registerUnmatchedKC(internals.chain, kaId, onChainCgId, root);
    const chain = internals.chain;
    const readRoot = chain.getLatestMerkleRoot.bind(chain);
    const readPublisher = chain.getLatestMerkleRootPublisher.bind(chain);
    const asked: string[] = [];
    chain.getLatestMerkleRoot = async (id: bigint) => {
      asked.push('root');
      await new Promise<void>((resolve) => { setImmediate(resolve); });
      asked.push('root answered');
      return readRoot(id);
    };
    chain.getLatestMerkleRootPublisher = async (id: bigint) => {
      asked.push('publisher');
      return readPublisher(id);
    };
    const finalized = vi.fn(async () => 'no-swm' as const);
    (internals as any).getOrCreateFinalizationHandler = () => ({
      classifyChainReconcileLocalCandidate: async () => ({ kind: 'present' }),
      handleChainReconciledKC: finalized,
    });

    const outcome = await internals.reconcileChainOrdinal('670', onChainCgId, 0, 100);

    expect(asked).toEqual(['root', 'publisher', 'root answered']);
    expect(outcome).toMatchObject({ status: 'pending', recovery: { merkleRoot: root.slice(2), reason: 'no-swm' } });
    expect(finalized).toHaveBeenCalledWith(
      expect.objectContaining({ publisherAddress: await readPublisher(kaId) }),
      expect.anything(),
    );
  });

  it('keeps a corrupt SWM head on one KA from failing the whole graph reconcile', async () => {
    const captured: ReplicationEvent[] = [];
    agent = await DKGAgent.create({
      name: 'VmReconcileCorruptHead',
      chainAdapter: new MockChainAdapter(),
      onReplicationEvent: (event) => { captured.push(event); },
    });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const localCgId = 'corrupt-head-graph';
    const onChainCgId = 173n;
    internals.subscribedContextGraphs.set(localCgId, {
      subscribed: false,
      coreHosted: true,
      onChainId: onChainCgId.toString(),
      lastReconciledOrdinal: 0,
    });
    const corruptKaId = 9173n;
    const healthyKaId = 9174n;
    registerUnmatchedKC(internals.chain, corruptKaId, onChainCgId);
    registerUnmatchedKC(internals.chain, healthyKaId, onChainCgId);
    const reconcile = recorder(async (input: { kaId: bigint; ual: string }) => {
      if (input.kaId === corruptKaId) {
        throw new KnowledgeAssetWorkspaceHeadCorruptError(
          `Corrupt graph-scoped SWM head for ${input.ual}: incomplete head or operation metadata`,
        );
      }
      return 'promoted' as const;
    });
    (internals as any).getOrCreateFinalizationHandler = () => ({
      handleChainReconciledKC: reconcile,
    });

    const result = await internals.runVmReconcileForCg(localCgId, 'manual');

    // The healthy ordinal still completes; only the corrupt one stays behind
    // the watermark for the next sweep.
    expect(result).toMatchObject({
      status: 'progress',
      headOrdinal: 2,
      watermarkAfter: 0,
      reconciledOrdinals: 1,
      unresolvedOrdinals: 1,
    });
    expect(reconcile.calls.map(([input]) => input.kaId).sort()).toEqual([corruptKaId, healthyKaId]);
    expect(captured).toContainEqual(expect.objectContaining({
      action: 'defer',
      kaId: corruptKaId.toString(),
      detail: 'corrupt-swm-head',
    }));
    expect(captured).toContainEqual(expect.objectContaining({
      action: 'promote',
      kaId: healthyKaId.toString(),
    }));
  });

  it('reuses a successful version snapshot only within the same finalized block', async () => {
    const internals = await boot();
    const localCgId = '169';
    const onChainCgId = 169n;
    const kaId = 9169n;
    registerUnmatchedKC(internals.chain, kaId, onChainCgId);
    let publisher = '0x1111111111111111111111111111111111111111';
    const author = '0x2222222222222222222222222222222222222222';
    const rootA = `0x${'aa'.repeat(32)}`;
    const rootB = `0x${'bb'.repeat(32)}`;
    let finalizedBlock = 100;
    let latestRoot = rootA;
    const knowledgeAssetStorageAddress = await internals.chain.getDKGKnowledgeAssetsAddress();
    let blockHash = `0x${'10'.repeat(32)}`;
    const readSnapshot = recorder(async () => ({
      knowledgeAssetId: kaId,
      latestRoot,
      rootCount: latestRoot === rootA ? 1n : 2n,
      latestAuthor: author,
      latestPublisher: publisher,
      blockNumber: finalizedBlock,
      blockHash,
      knowledgeAssetStorageAddress,
      knowledgeAssetStorageGeneration: 1,
    }));
    internals.chain.readKnowledgeAssetVersionSnapshot = readSnapshot;
    const snapshotIsCurrent = recorder(async () => true);
    (internals.chain as any).knowledgeAssetVersionSnapshotIsCurrent = snapshotIsCurrent;
    (internals.chain as MockChainAdapter & { getFinalityConfirmations: () => number })
      .getFinalityConfirmations = () => 1;
    const getLatestMerkleRoot = recorder(async () => (
      new Uint8Array(32).fill(latestRoot === rootA ? 0xaa : 0xbb)
    ));
    const getLatestMerkleRootPublisher = recorder(async () => publisher);
    internals.chain.getLatestMerkleRoot = getLatestMerkleRoot;
    internals.chain.getLatestMerkleRootPublisher = getLatestMerkleRootPublisher;
    const reconcile = recorder(async () => 'already-confirmed' as const);
    (internals as any).getOrCreateFinalizationHandler = recorder(() => ({
      handleChainReconciledKC: reconcile,
    }));

    await expect(internals.reconcileChainOrdinal(localCgId, onChainCgId, 0, 100))
      .resolves.toEqual({ status: 'already', blockNumber: 100, kaId: expect.any(BigInt) });
    await expect(internals.reconcileChainOrdinal(localCgId, onChainCgId, 0, 100))
      .resolves.toEqual({ status: 'already', blockNumber: 100, kaId: expect.any(BigInt) });

    finalizedBlock = 101;
    blockHash = `0x${'11'.repeat(32)}`;
    latestRoot = rootB;
    await expect(internals.reconcileChainOrdinal(localCgId, onChainCgId, 0, 101))
      .resolves.toEqual({ status: 'already', blockNumber: 101, kaId: expect.any(BigInt) });

    expect(readSnapshot.calls).toHaveLength(2);
    expect(snapshotIsCurrent.calls).toHaveLength(1);
    expect(getLatestMerkleRoot.calls).toHaveLength(2);
    expect(getLatestMerkleRootPublisher.calls).toHaveLength(2);
    expect(reconcile.calls).toHaveLength(2);
    expect(reconcile.calls[0]?.[0]).toMatchObject({
      versionBlock: 100,
      minFinalizedBlock: 100,
      merkleRoot: new Uint8Array(32).fill(0xaa),
      publisherAddress: publisher,
    });
    expect(reconcile.calls[1]?.[0]).toMatchObject({
      versionBlock: 101,
      minFinalizedBlock: 101,
      merkleRoot: new Uint8Array(32).fill(0xbb),
      publisherAddress: publisher,
    });
    await internals.reconcileChainOrdinal(localCgId, onChainCgId, 0, undefined);
    expect(reconcile.calls[2]?.[0]).not.toHaveProperty('minFinalizedBlock');
  });

  it('falls back to live materialization when finalized-slot evidence loses currentness', async () => {
    const internals = await boot();
    const localCgId = '171';
    const onChainCgId = 171n;
    const kaId = 9171n;
    registerUnmatchedKC(internals.chain, kaId, onChainCgId);
    let publisher = '0x1111111111111111111111111111111111111111';
    const root = `0x${'aa'.repeat(32)}`;
    const knowledgeAssetStorageAddress = await internals.chain.getDKGKnowledgeAssetsAddress();
    const readSnapshot = recorder(async () => ({
      knowledgeAssetId: kaId,
      latestRoot: root,
      rootCount: 1n,
      latestAuthor: '0x2222222222222222222222222222222222222222',
      latestPublisher: publisher,
      blockNumber: 100,
      blockHash: `0x${'10'.repeat(32)}`,
      knowledgeAssetStorageAddress,
      knowledgeAssetStorageGeneration: 1,
    }));
    internals.chain.readKnowledgeAssetVersionSnapshot = readSnapshot;
    let validatorThrows = false;
    const snapshotIsCurrent = recorder(async () => {
      if (validatorThrows) throw new Error('header unavailable');
      return false;
    });
    (internals.chain as any).knowledgeAssetVersionSnapshotIsCurrent = snapshotIsCurrent;
    (internals.chain as MockChainAdapter & { getFinalityConfirmations: () => number })
      .getFinalityConfirmations = () => 1;
    const getLatestMerkleRoot = recorder(async () => new Uint8Array(32).fill(0xaa));
    const getLatestMerkleRootPublisher = recorder(async () => publisher);
    internals.chain.getLatestMerkleRoot = getLatestMerkleRoot;
    internals.chain.getLatestMerkleRootPublisher = getLatestMerkleRootPublisher;
    const reconcile = recorder(async () => 'already-confirmed' as const);
    (internals as any).getOrCreateFinalizationHandler = recorder(() => ({
      handleChainReconciledKC: reconcile,
    }));

    await internals.reconcileChainOrdinal(localCgId, onChainCgId, 0, 100);
    publisher = '0x3333333333333333333333333333333333333333';
    await expect(internals.reconcileChainOrdinal(localCgId, onChainCgId, 0, 100))
      .resolves.toEqual({ status: 'already', blockNumber: 100, kaId: expect.any(BigInt) });
    validatorThrows = true;
    await expect(internals.reconcileChainOrdinal(localCgId, onChainCgId, 0, 100))
      .resolves.toEqual({ status: 'already', blockNumber: 100, kaId: expect.any(BigInt) });

    expect(snapshotIsCurrent.calls).toHaveLength(2);
    expect(getLatestMerkleRoot.calls).toHaveLength(3);
    expect(getLatestMerkleRootPublisher.calls).toHaveLength(3);
    expect(reconcile.calls).toHaveLength(3);
    expect(reconcile.calls[2]?.[0]).toMatchObject({ publisherAddress: publisher });
    expect(readSnapshot.calls).toHaveLength(3);
  });

  it('does not reuse finalized-slot evidence after the ordinal resolves to a replacement KA', async () => {
    const internals = await boot();
    const localCgId = '172';
    const onChainCgId = 172n;
    const originalKaId = 9172n;
    const replacementKaId = 9272n;
    registerUnmatchedKC(internals.chain, originalKaId, onChainCgId);
    let currentKaId = originalKaId;
    internals.chain.getContextGraphKCAt = async () => currentKaId;
    const publisher = '0x1111111111111111111111111111111111111111';
    const root = `0x${'aa'.repeat(32)}`;
    const knowledgeAssetStorageAddress = await internals.chain.getDKGKnowledgeAssetsAddress();
    internals.chain.readKnowledgeAssetVersionSnapshot = async (kaId) => ({
      knowledgeAssetId: kaId,
      latestRoot: root,
      rootCount: 1n,
      latestAuthor: '0x2222222222222222222222222222222222222222',
      latestPublisher: publisher,
      blockNumber: 100,
      blockHash: `0x${'10'.repeat(32)}`,
      knowledgeAssetStorageAddress,
      knowledgeAssetStorageGeneration: 1,
    });
    const snapshotIsCurrent = recorder(async () => true);
    (internals.chain as any).knowledgeAssetVersionSnapshotIsCurrent = snapshotIsCurrent;
    (internals.chain as MockChainAdapter & { getFinalityConfirmations: () => number })
      .getFinalityConfirmations = () => 1;
    internals.chain.getLatestMerkleRoot = async () => new Uint8Array(32).fill(0xaa);
    internals.chain.getLatestMerkleRootPublisher = async () => publisher;
    const reconcile = recorder(async () => 'already-confirmed' as const);
    (internals as any).getOrCreateFinalizationHandler = recorder(() => ({
      handleChainReconciledKC: reconcile,
    }));

    await internals.reconcileChainOrdinal(localCgId, onChainCgId, 0, 100);
    currentKaId = replacementKaId;
    await internals.reconcileChainOrdinal(localCgId, onChainCgId, 0, 100);

    expect(snapshotIsCurrent.calls).toHaveLength(0);
    expect(reconcile.calls).toHaveLength(2);
    expect(reconcile.calls[1]?.[0]).toMatchObject({ kaId: replacementKaId });
  });

  it('withholds the finalized-block shortcut when coherent validation is stale', async () => {
    const internals = await boot();
    const localCgId = '170';
    const onChainCgId = 170n;
    const kaId = 9170n;
    registerUnmatchedKC(internals.chain, kaId, onChainCgId);
    const publisher = '0x1111111111111111111111111111111111111111';
    const root = `0x${'aa'.repeat(32)}`;
    const readSnapshot = recorder(async () => ({
      latestRoot: root,
      rootCount: 1n,
      latestAuthor: '0x2222222222222222222222222222222222222222',
      latestPublisher: publisher,
      // The provider advanced after the sweep captured head=100. This result
      // must not authorize a shortcut for the older finalized slot.
      blockNumber: 101,
    }));
    internals.chain.readKnowledgeAssetVersionSnapshot = readSnapshot;
    (internals.chain as MockChainAdapter & { getFinalityConfirmations: () => number })
      .getFinalityConfirmations = () => 1;
    const getLatestMerkleRoot = recorder(async () => new Uint8Array(32).fill(0xaa));
    const getLatestMerkleRootPublisher = recorder(async () => publisher);
    internals.chain.getLatestMerkleRoot = getLatestMerkleRoot;
    internals.chain.getLatestMerkleRootPublisher = getLatestMerkleRootPublisher;
    const reconcile = recorder(async () => 'already-confirmed' as const);
    (internals as any).getOrCreateFinalizationHandler = recorder(() => ({
      handleChainReconciledKC: reconcile,
    }));

    await expect(internals.reconcileChainOrdinal(localCgId, onChainCgId, 0, 100))
      .resolves.toEqual({ status: 'already', blockNumber: 100, kaId: expect.any(BigInt) });
    await expect(internals.reconcileChainOrdinal(localCgId, onChainCgId, 0, 100))
      .resolves.toEqual({ status: 'already', blockNumber: 100, kaId: expect.any(BigInt) });

    expect(readSnapshot.calls).toHaveLength(2);
    expect(getLatestMerkleRoot.calls).toHaveLength(2);
    expect(getLatestMerkleRootPublisher.calls).toHaveLength(2);
    expect(reconcile.calls).toHaveLength(2);
  });

  it('keeps legacy sequential ids on the read-only contract/id UAL', async () => {
    const internals = await boot();
    const onChainCgId = 67n;
    const kaId = 9067n;
    registerUnmatchedKC(internals.chain, kaId, onChainCgId);

    const reconcile = recorder(async () => 'already-confirmed' as const);
    (internals as any).getOrCreateFinalizationHandler = recorder(() => ({
      handleChainReconciledKC: reconcile,
    }));

    await expect(internals.reconcileChainOrdinal('67', onChainCgId, 0, undefined))
      .resolves.toEqual({ status: 'already', blockNumber: 0, kaId: expect.any(BigInt) });

    const storageAddress = await internals.chain.getDKGKnowledgeAssetsAddress();
    expect(reconcile.calls).toHaveLength(1);
    expect(reconcile.calls[0]?.[0]).toMatchObject({
      kaId,
      ual: buildKnowledgeAssetUal(internals.chain.chainId, storageAddress, kaId),
    });
  });

  it.each([
    ['promoted', 'reconciled'],
    ['already-confirmed', 'already'],
    ['stale-target', 'already'],
  ] as const)(
    'clears exact-recovery rotation state on direct %s finalization',
    async (finalizationOutcome, expectedStatus) => {
      const internals = await boot();
      const ordinalByOutcome = {
        promoted: 69,
        'already-confirmed': 70,
        'stale-target': 71,
      } as const;
      const graphOrdinal = ordinalByOutcome[finalizationOutcome];
      const localCgId = String(graphOrdinal);
      const onChainCgId = BigInt(graphOrdinal);
      const kaId = BigInt(9_000 + graphOrdinal);
      registerUnmatchedKC(internals.chain, kaId, onChainCgId);
      const target = {
        ...vmRecoveryTarget(localCgId, 0, kaId.toString()),
        onChainCgId: onChainCgId.toString(),
      };
      const slotKey = (internals as any).vmReconcileRotationPolicy.slotKey(target);
      (internals as any).vmReconcileRotationPolicy.prepare(
        target, [`12D3KooWDirectTerminal${graphOrdinal}`],
      );
      (internals as any).getOrCreateFinalizationHandler = () => ({
        handleChainReconciledKC: async () => finalizationOutcome,
      });
      expect((internals as any).vmReconcileRotationPolicy.inspection.has(slotKey)).toBe(true);

      await expect(internals.reconcileChainOrdinal(localCgId, onChainCgId, 0, undefined))
        .resolves.toMatchObject({ status: expectedStatus });

      expect((internals as any).vmReconcileRotationPolicy.inspection.has(slotKey)).toBe(false);
    },
  );

  describe('local first: chain reads only where local state can promote', () => {
    function countRootReads(chain: MockChainAdapter) {
      const getLatestMerkleRoot = recorder(chain.getLatestMerkleRoot.bind(chain));
      const getLatestMerkleRootPublisher = recorder(chain.getLatestMerkleRootPublisher.bind(chain));
      chain.getLatestMerkleRoot = getLatestMerkleRoot;
      chain.getLatestMerkleRootPublisher = getLatestMerkleRootPublisher;
      return { getLatestMerkleRoot, getLatestMerkleRootPublisher };
    }

    it('queues a KA held nowhere locally for exact recovery without reading its root or publisher', async () => {
      const captured: ReplicationEvent[] = [];
      const chain = new MockChainAdapter();
      agent = await DKGAgent.create({
        name: 'VmReconcileNoLocalCopy',
        chainAdapter: chain,
        onReplicationEvent: (event) => { captured.push(event); },
      });
      stubNode(agent);
      const internals = agent as unknown as AgentInternals;
      registerUnmatchedKC(chain, 9301n, 301n);
      const reads = countRootReads(chain);
      const ual = buildKnowledgeAssetUal(chain.chainId, await chain.getDKGKnowledgeAssetsAddress(), 9301n);

      const outcome = await internals.reconcileChainOrdinal('301', 301n, 0, 100);

      expect(outcome).toEqual({
        status: 'pending',
        recovery: {
          ordinal: 0,
          ual,
          merkleRoot: '',
          kaId: '9301',
          reason: 'no-swm',
        },
      });
      expect(reads.getLatestMerkleRoot.calls).toHaveLength(0);
      expect(reads.getLatestMerkleRootPublisher.calls).toHaveLength(0);
      expect(captured).toContainEqual(expect.objectContaining({
        action: 'defer',
        ordinal: 0,
        detail: 'no-local-copy',
      }));
    });

    it('keeps an ordinal held nowhere locally deferred across sweeps with zero root reads', async () => {
      const chain = new MockChainAdapter();
      agent = await DKGAgent.create({ name: 'VmReconcileNoLocalCopySweep', chainAdapter: chain });
      stubNode(agent);
      const internals = agent as unknown as AgentInternals;
      internals.subscribedContextGraphs.set('302', {
        subscribed: false,
        coreHosted: true,
        onChainId: '302',
        lastReconciledOrdinal: 0,
      });
      registerUnmatchedKC(chain, 9302n, 302n);
      const reads = countRootReads(chain);
      const recoveryTargets: OrdinalRecoveryTarget[][] = [];
      internals.recoverVmReconcileBatch = async (_lcg, _ocg, targets) => {
        recoveryTargets.push([...targets]);
        return {
          outcomes: new Map(),
          attemptedOrdinals: [],
          continuationOrdinal: undefined,
          hasImmediateRecoveryWork: false,
        };
      };

      for (let sweep = 0; sweep < 3; sweep += 1) {
        await expect(internals.runVmReconcileForCg('302', 'manual')).resolves.toMatchObject({
          status: 'pending',
          watermarkAfter: 0,
          unresolvedOrdinals: 1,
        });
      }

      expect(reads.getLatestMerkleRoot.calls).toHaveLength(0);
      expect(reads.getLatestMerkleRootPublisher.calls).toHaveLength(0);
      expect(recoveryTargets).toHaveLength(3);
      expect(recoveryTargets.flat().map((target) => [target.ordinal, target.reason]))
        .toEqual([[0, 'no-swm'], [0, 'no-swm'], [0, 'no-swm']]);
    });

    it('reads the chain for a local shared-memory copy, then settles the promoted KA locally', async () => {
      const captured: ReplicationEvent[] = [];
      const chain = new MockChainAdapter();
      agent = await DKGAgent.create({
        name: 'VmReconcileLocalCopy',
        chainAdapter: chain,
        onReplicationEvent: (event) => { captured.push(event); },
      });
      stubNode(agent);
      const internals = agent as unknown as AgentInternals;
      const { contextGraphId } = await chain.createOnChainContextGraph({ accessPolicy: 0, publishPolicy: 1 });
      const localCgId = contextGraphId.toString();
      const kaId = await stageRegisteredKnowledgeAsset(
        internals.store, chain, localCgId, contextGraphId, 1n, 'urn:fact:local-copy', 'Local copy',
      );
      const reads = countRootReads(chain);

      await expect(internals.reconcileChainOrdinal(localCgId, contextGraphId, 0, 100))
        .resolves.toEqual({ status: 'reconciled', blockNumber: 100, kaId: expect.any(BigInt) });
      const rootReads = reads.getLatestMerkleRoot.calls.length;
      const publisherReads = reads.getLatestMerkleRootPublisher.calls.length;
      expect(rootReads).toBeGreaterThan(0);
      expect(publisherReads).toBeGreaterThan(0);
      await expect(graphHoldsTriple(
        internals.store,
        stagedVerifiedMemoryGraph(chain, localCgId, 1n),
        nameTriple('urn:fact:local-copy', 'Local copy'),
      )).resolves.toBe(true);

      // A later visit (a new sweep cycle, or any restart) finds the confirmed
      // copy and settles it without another chain read.
      const target = {
        ...vmRecoveryTarget(localCgId, 0, kaId.toString()),
        onChainCgId: localCgId,
      };
      const slotKey = (internals as any).vmReconcileRotationPolicy.slotKey(target);
      (internals as any).vmReconcileRotationPolicy.prepare(target, ['12D3KooWSettledPeer']);
      await expect(internals.reconcileChainOrdinal(localCgId, contextGraphId, 0, 101))
        .resolves.toEqual({ status: 'already', blockNumber: 101, kaId: expect.any(BigInt) });
      expect(reads.getLatestMerkleRoot.calls).toHaveLength(rootReads);
      expect(reads.getLatestMerkleRootPublisher.calls).toHaveLength(publisherReads);
      expect((internals as any).vmReconcileRotationPolicy.inspection.has(slotKey)).toBe(false);
      expect(captured).toContainEqual(expect.objectContaining({
        action: 'already',
        ordinal: 0,
        detail: 'local-vm',
      }));
    });

    it('settles a KA whose next version is staged but not published, and does not visit it again after a restart', async () => {
      const chain = new MockChainAdapter();
      // The mock reports no head and no confirmations, and dates its view at the
      // version's own block. A version is current only in a view that is recent
      // enough: here the block that is final at the head.
      let headBlock = 100;
      const readView = chain.readKnowledgeAssetVersionSnapshot.bind(chain);
      Object.assign(chain, {
        getBlockNumber: async () => headBlock,
        getFinalityConfirmations: () => 3,
        readKnowledgeAssetVersionSnapshot: async (kaId: bigint) => {
          const view = await readView(kaId);
          return view && { ...view, blockNumber: headBlock - 2 };
        },
      });
      const store = new OxigraphStore();
      const savedRows = new Map<string, ContextGraphSubscriptionRecord>();
      const askedPeers = vi.fn(async () => { throw new Error('a settled KA was asked for'); });
      /** An agent with nothing but what the stores and the chain hold. */
      const boot = async () => {
        agent = await DKGAgent.create({
          name: 'VmReconcileStagedDraft',
          chainAdapter: chain,
          store,
          contextGraphSubscriptionStore: {
            loadAll: async () => [...savedRows.values()].map((row) => ({ ...row })),
            save: async (record) => { savedRows.set(record.id, { ...record }); },
            delete: async (id) => { savedRows.delete(id); },
          },
        });
        stubNode(agent);
        const internals = agent as unknown as AgentInternals;
        internals.recoverVmReconcileBatch = askedPeers;
        return { internals, visited: vi.spyOn(internals, 'reconcileChainOrdinal') };
      };

      const { contextGraphId } = await chain.createOnChainContextGraph({ accessPolicy: 0, publishPolicy: 1 });
      const localCgId = contextGraphId.toString();
      const contextGraph = contextGraphDataGraphUri(localCgId);
      await store.insert([{
        subject: contextGraph, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: `${contextGraph}/_meta`,
      }]);
      for (const kaNumber of [1n, 2n]) {
        const entity = `urn:fact:published-${kaNumber}`;
        registerKnowledgeAsset(chain, contextGraphId, kaNumber, entity, 'Published');
        await storeKnowledgeAssetThroughSync({
          store, contextGraphId: localCgId, scope: stagedKnowledgeAssetScope(chain, kaNumber), triples: [nameTriple(entity, 'Published')],
        });
      }
      const published = stagedKnowledgeAssetScope(chain, 1n);
      await stageKnowledgeAssetInSharedMemory({
        store,
        contextGraphId: localCgId,
        scope: createGraphKnowledgeAssetScope(published.ual, '2'),
        triples: [nameTriple('urn:fact:draft', 'Draft')],
        shareOperationId: 'staged-share-1-draft',
      });

      const first = await boot();
      first.internals.subscribedContextGraphs.set(localCgId, {
        subscribed: false, coreHosted: true, onChainId: localCgId, lastReconciledOrdinal: 0,
      });
      await expect(first.internals.runVmReconcileForCg(localCgId, 'manual'))
        .resolves.toMatchObject({ unresolvedOrdinals: 0 });
      expect(first.visited.mock.calls.map(([, , ordinal]) => ordinal)).toEqual([0, 1]);
      // The watermark follows once the settled ordinals are past the reorg depth
      // and as old as it asks for.
      headBlock += 100;
      await expect(first.internals.runVmReconcileForCg(localCgId, 'manual'))
        .resolves.toMatchObject({ watermarkAfter: 0, unresolvedOrdinals: 0 });
      const realNow = performance.now.bind(performance);
      const later = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + CONFIRMATION_AGE_MS);
      await expect(first.internals.runVmReconcileForCg(localCgId, 'manual'))
        .resolves.toMatchObject({ watermarkAfter: 2, unresolvedOrdinals: 0 });
      later.mockRestore();
      expect(first.visited).toHaveBeenCalledTimes(2);
      expect(savedRows.get(localCgId)).toMatchObject({ coreHosted: true, lastReconciledOrdinal: 2 });

      await agent!.stop();
      const restarted = await boot();
      expect(restarted.internals.subscribedContextGraphs.has(localCgId)).toBe(false);
      await agent!.rehydrateContextGraphSubscriptions(null);
      expect(restarted.internals.subscribedContextGraphs.get(localCgId))
        .not.toBe(first.internals.subscribedContextGraphs.get(localCgId));
      await expect(restarted.internals.runVmReconcileForCg(localCgId, 'manual'))
        .resolves.toMatchObject({ watermarkBefore: 2, watermarkAfter: 2, headOrdinal: 2, unresolvedOrdinals: 0 });
      expect(restarted.visited).not.toHaveBeenCalled();

      expect(askedPeers).not.toHaveBeenCalled();
      await expect(graphHoldsTriple(
        store,
        knowledgeAssetSharedMemoryGraph(localCgId, published),
        nameTriple('urn:fact:draft', 'Draft'),
      )).resolves.toBe(true);
    });

    it('answers from local state for a KA held nowhere locally even when its graph has historical workspace operations', async () => {
      const captured: ReplicationEvent[] = [];
      const chain = new MockChainAdapter();
      agent = await DKGAgent.create({
        name: 'VmReconcileHistoricalOperations',
        chainAdapter: chain,
        onReplicationEvent: (event) => { captured.push(event); },
      });
      stubNode(agent);
      const internals = agent as unknown as AgentInternals;
      // A root-entity share from before per-KA graphs. Chain reconcile never
      // searches these, so they cannot make this KA a local candidate.
      await seedSwmSnapshot(internals.store, '304', 'urn:fact:unrelated', 'Unrelated share');
      registerUnmatchedKC(chain, 9304n, 304n);
      const reads = countRootReads(chain);

      await expect(internals.reconcileChainOrdinal('304', 304n, 0, 100))
        .resolves.toMatchObject({ status: 'pending', recovery: { reason: 'no-swm', merkleRoot: '' } });
      expect(reads.getLatestMerkleRoot.calls).toHaveLength(0);
      expect(reads.getLatestMerkleRootPublisher.calls).toHaveLength(0);
      expect(captured).toContainEqual(expect.objectContaining({
        action: 'defer',
        ordinal: 0,
        detail: 'no-local-copy',
      }));
    });
  });

  it('promotes per-KA shared memory that arrives after an earlier recovery miss', async () => {
    const internals = await boot();
    const { contextGraphId } = await internals.chain.createOnChainContextGraph({ accessPolicy: 0, publishPolicy: 1 });
    const localCgId = contextGraphId.toString();
    const entity = 'urn:fact:late-arrival';
    const value = 'Arrived during backoff';
    registerKnowledgeAsset(internals.chain, contextGraphId, 1n, entity, value);
    const fetch = recorder(async () => emptyCatchupStats());
    (internals as any).syncContextGraphFromConnectedPeers = fetch;

    await expect(internals.reconcileChainOrdinal(localCgId, contextGraphId, 0, undefined))
      .resolves.toMatchObject({ status: 'pending', recovery: { reason: 'no-swm' } });
    expect(fetch.calls).toHaveLength(0);

    await stageKnowledgeAssetSharedMemory(internals.store, internals.chain, localCgId, 1n, entity, value);

    await expect(internals.reconcileChainOrdinal(localCgId, contextGraphId, 0, undefined))
      .resolves.toEqual({ status: 'reconciled', blockNumber: 0, kaId: expect.any(BigInt) });
    expect(fetch.calls).toHaveLength(0);
    await expect(graphHoldsTriple(
      internals.store,
      stagedVerifiedMemoryGraph(internals.chain, localCgId, 1n),
      nameTriple(entity, value),
    )).resolves.toBe(true);
  });

  it('prunes oversized VM reconcile state and clears non-hosted CG state on unsubscribe', async () => {
    const internals = await boot();
    const fetchCooldown = (internals as any).vmReconcileFetchCooldowns as Map<
      string,
      { startedAt: number; owner: symbol }
    >;
    const peerCursor = (internals as any).vmReconcileCatchupPeerCursor as Map<string, number>;
    const peerOrder = (internals as any).vmReconcileCatchupPeerOrder as Map<string, { orderedPeers: string[]; nextPeerId?: string }>;
    const rotationState = (internals as any).vmReconcileRotationPolicy.inspection as Map<string, unknown>;
    const recent = (internals as any).recentReconciledUals as { add(key: string): void; has(key: string): boolean };
    const now = Date.now();

    fetchCooldown.set('expired-cg', {
      startedAt: now - DKGAgent.VM_RECONCILE_SWEEP_INTERVAL_MS - 1,
      owner: Symbol('expired-cg'),
    });
    for (let i = 0; i < DKGAgent.VM_RECONCILE_CG_STATE_MAX_ENTRIES + 2; i += 1) {
      fetchCooldown.set(`fetch-${i}`, { startedAt: now, owner: Symbol(`fetch-${i}`) });
      peerCursor.set(`cursor-${i}`, i);
      peerOrder.set(`cursor-${i}`, { orderedPeers: [`peer-${i}`], nextPeerId: `peer-${i}` });
    }

    (internals as any).pruneVmReconcileState(now);

    expect(fetchCooldown.has('expired-cg')).toBe(false);
    expect(fetchCooldown.size).toBeLessThanOrEqual(DKGAgent.VM_RECONCILE_CG_STATE_MAX_ENTRIES);
    expect(peerCursor.size).toBeLessThanOrEqual(DKGAgent.VM_RECONCILE_CG_STATE_MAX_ENTRIES);
    expect(peerOrder.size).toBeLessThanOrEqual(DKGAgent.VM_RECONCILE_CG_STATE_MAX_ENTRIES);

    internals.subscribedContextGraphs.set('cleanup-cg', { subscribed: true });

    fetchCooldown.set('cleanup-cg', { startedAt: now, owner: Symbol('cleanup-cg') });
    peerCursor.set('cleanup-cg', 7);
    peerOrder.set('cleanup-cg', { orderedPeers: ['peer-a'], nextPeerId: 'peer-a' });
    const cleanupRotationKey = (internals as any).vmReconcileRotationPolicy.slotKey(
      vmRecoveryTarget('cleanup-cg', 0),
    );
    (internals as any).vmReconcileRotationPolicy.prepare(vmRecoveryTarget('cleanup-cg', 0), ['peer-a']);
    recent.add('cleanup-cg\0did:dkg:mock:31337/0x000000000000000000000000000000000000c10a/1#01');
    (agent as any).unsubscribeFromContextGraph('cleanup-cg');
    expect(fetchCooldown.has('cleanup-cg')).toBe(false);
    expect(peerCursor.has('cleanup-cg')).toBe(false);
    expect(peerOrder.has('cleanup-cg')).toBe(false);
    expect(rotationState.has(cleanupRotationKey)).toBe(false);
    expect(recent.has('cleanup-cg\0did:dkg:mock:31337/0x000000000000000000000000000000000000c10a/1#01')).toBe(false);

    internals.subscribedContextGraphs.set('hosted-cg', { subscribed: true, coreHosted: true });

    fetchCooldown.set('hosted-cg', now);
    peerCursor.set('hosted-cg', 3);
    peerOrder.set('hosted-cg', { orderedPeers: ['peer-b'], nextPeerId: 'peer-b' });
    const hostedRotationKey = (internals as any).vmReconcileRotationPolicy.slotKey(
      vmRecoveryTarget('hosted-cg', 0),
    );
    (internals as any).vmReconcileRotationPolicy.prepare(vmRecoveryTarget('hosted-cg', 0), ['peer-b']);
    recent.add('hosted-cg\0did:dkg:mock:31337/0x000000000000000000000000000000000000c10a/2#02');
    (agent as any).unsubscribeFromContextGraph('hosted-cg');
    expect(fetchCooldown.has('hosted-cg')).toBe(true);
    expect(peerCursor.has('hosted-cg')).toBe(true);
    expect(peerOrder.has('hosted-cg')).toBe(true);
    expect(rotationState.has(hostedRotationKey)).toBe(false);
    expect(recent.has('hosted-cg\0did:dkg:mock:31337/0x000000000000000000000000000000000000c10a/2#02')).toBe(true);
  });
});

describe('Phase D — reconcile gate + core-fill telemetry', () => {
  let agent: DKGAgent | null = null;

  afterEach(async () => {
    if (agent) {
      await agent.stop().catch(() => undefined);
      agent = null;
    }
  });

  it('sweep triggers a reconcile for a core-hosted CG with NO member subscription', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillSweep', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;

    // Host-only CG (subscribed:false, coreHosted:true) + a never-hosted member CG.
    internals.subscribedContextGraphs.set('100', { subscribed: false, coreHosted: true, onChainId: '100' });
    internals.subscribedContextGraphs.set('200', { subscribed: false, onChainId: '200' }); // neither subscribed nor hosted

    const liveTriggered: string[] = [];
    const periodicTriggered: string[] = [];
    const scheduling = new VmReconcileSchedulingRuntime(async (cg, source) => {
      if (source === 'periodic') periodicTriggered.push(cg);
      else if (source === 'live') liveTriggered.push(cg);
      return {};
    }, () => undefined);
    internals.vmReconcileScheduling = scheduling;

    await internals.runVmReconcileSweep();

    expect(periodicTriggered).toContain('100');     // hosted → swept
    expect(periodicTriggered).not.toContain('200'); // neither → skipped
    expect(liveTriggered).toEqual([]);
  });

  it('carries bounded periodic admission forward so every CG is eventually swept', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillSweepFairness', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    internals.subscribedContextGraphs.clear();

    const contextGraphIds = Array.from({ length: 7 }, (_, index) => `fair-${index}`);
    for (const [index, contextGraphId] of contextGraphIds.entries()) {
      internals.subscribedContextGraphs.set(contextGraphId, {
        subscribed: false,
        coreHosted: true,
        onChainId: String(index + 1),
      });
    }

    const swept: string[] = [];
    const scheduling = new VmReconcileSchedulingRuntime(
      async (contextGraphId) => { swept.push(contextGraphId); },
      () => undefined,
      { concurrency: 1, maxPending: 1 },
    );
    const dispatcher = scheduling;
    internals.vmReconcileScheduling = scheduling;

    for (let sweep = 0; sweep < contextGraphIds.length; sweep += 1) {
      internals.scheduleVmReconcileSweep();
      // maxPending=1 is reserved for foreground work: only the active slot is
      // available to this background-only sweep, so one CG advances per tick.
      expect(dispatcher.snapshot().queued).toBe(0);
      await dispatcher.waitForIdle();
      expect(swept).toHaveLength(sweep + 1);
    }

    expect(new Set(swept)).toEqual(new Set(contextGraphIds));
  });

  it('skips ordinal reconciliation when the durable watermark equals chain head', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillEvidenceGate', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const onChainCgId = 321n;
    internals.subscribedContextGraphs.set('evidence-current', {
      subscribed: false,
      coreHosted: true,
      onChainId: onChainCgId.toString(),
      lastReconciledOrdinal: 2,
    });
    chain.getContextGraphKCCount = async () => 2n;
    const reconcileOrdinal = recorder(async () => {
      throw new Error('must not reconcile an ordinal when evidence is current');
    });
    (internals as any).reconcileChainOrdinal = reconcileOrdinal;

    const result = await internals.runVmReconcileForCg('evidence-current', 'manual');

    expect(result).toMatchObject({
      status: 'current',
      attempted: false,
      headOrdinal: 2,
      watermarkBefore: 2,
      watermarkAfter: 2,
    });
    expect(reconcileOrdinal.calls).toEqual([]);
  });

  it('defers payload fetch during the parallel scan and recovers only missing ordinals as one batch', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillBatchFetchBudget', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const localCgId = 'batch-fetch-budget';
    internals.subscribedContextGraphs.set(localCgId, {
      subscribed: false,
      coreHosted: true,
      onChainId: '324',
      lastReconciledOrdinal: 0,
    });
    chain.getContextGraphKCCount = async () => 3n;

    const scannedOrdinals: number[] = [];
    (internals as any).reconcileChainOrdinal = async (
      _lcg: string,
      _ocg: bigint,
      ordinal: number,
      _headBlock: number | undefined,
      options: {
        isTargetCurrent?: () => boolean;
      },
    ) => {
      scannedOrdinals.push(ordinal);
      expect(options.isTargetCurrent?.()).toBe(true);
      if (ordinal === 0) return { status: 'already', blockNumber: 0 };
      return {
        status: 'pending',
        recovery: {
          ordinal,
          ual: `did:dkg:base:84532/0x0000000000000000000000000000000000000001/${ordinal}`,
          kaId: String(ordinal),
          reason: 'no-swm',
        },
      };
    };
    const recoveryBatches: number[][] = [];
    (internals as any).recoverVmReconcileBatch = async (
      _lcg: string,
      _ocg: bigint,
      targets: ReadonlyArray<{ ordinal: number }>,
    ) => {
      recoveryBatches.push(targets.map((target) => target.ordinal));
      return {
        outcomes: new Map(targets.map((target) => [
          target.ordinal,
          { status: 'reconciled', blockNumber: 0 } as const,
        ])),
        attemptedOrdinals: targets.map((target) => target.ordinal),
        continuationOrdinal: undefined,
        hasImmediateRecoveryWork: false,
      };
    };

    const result = await internals.runVmReconcileForCg(localCgId, 'manual');

    expect(result.watermarkAfter).toBe(3);
    expect(scannedOrdinals).toEqual([0, 1, 2]);
    expect(recoveryBatches).toEqual([[1, 2]]);
  });

  it('yields pending-only history but chains productive and both recovery continuations', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillTrailingSliceGate', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const pendingCg = 'pending-historical-slice';
    const providerRecoveryCg = 'provider-continuation-slice';
    const ordinalRecoveryCg = 'ordinal-continuation-slice';
    const productiveCg = 'productive-historical-slice';
    internals.subscribedContextGraphs.set(pendingCg, {
      subscribed: false,
      coreHosted: true,
      onChainId: '325',
      lastReconciledOrdinal: 0,
    });
    internals.subscribedContextGraphs.set(productiveCg, {
      subscribed: false,
      coreHosted: true,
      onChainId: '326',
      lastReconciledOrdinal: 0,
    });
    internals.subscribedContextGraphs.set(providerRecoveryCg, {
      subscribed: false,
      coreHosted: true,
      onChainId: '327',
      lastReconciledOrdinal: 0,
    });
    internals.subscribedContextGraphs.set(ordinalRecoveryCg, {
      subscribed: false,
      coreHosted: true,
      onChainId: '328',
      lastReconciledOrdinal: 0,
    });
    chain.getContextGraphKCCount = async () => 12n;

    internals.reconcileChainOrdinal = async (
      localCgId: string,
      _onChainCgId: bigint,
      ordinal: number,
    ): Promise<OrdinalOutcome> => localCgId === productiveCg
      ? { status: 'already', blockNumber: 0 }
      : {
          status: 'pending',
          recovery: vmRecoveryTarget(localCgId, ordinal, `${localCgId}-${ordinal}`),
        };
    internals.recoverVmReconcileBatch = async (
      localCgId: string,
    ): Promise<PendingOrdinalRecoveryResult> => ({
      outcomes: new Map(),
      attemptedOrdinals: localCgId === providerRecoveryCg || localCgId === ordinalRecoveryCg
        ? [0]
        : [],
      continuationOrdinal: localCgId === ordinalRecoveryCg ? 3 : undefined,
      hasImmediateRecoveryWork: localCgId === providerRecoveryCg,
      cooldownOnly: false,
    });

    const liveTriggered: string[] = [];
    const scheduling = new VmReconcileSchedulingRuntime(async () => ({}), () => undefined);
    vi.spyOn(scheduling, 'continueLive').mockImplementation(
      (contextGraphId: string) => { liveTriggered.push(contextGraphId); },
    );
    internals.vmReconcileScheduling = scheduling;

    const pendingResult = await internals.executeVmReconcileForCg(pendingCg, 'periodic');
    expect(pendingResult).toMatchObject({
      attempted: true,
      watermarkBefore: 0,
      watermarkAfter: 0,
    });
    expect(liveTriggered).toEqual([]);

    const providerRecoveryResult = await internals.executeVmReconcileForCg(
      providerRecoveryCg,
      'periodic',
    );
    expect(providerRecoveryResult).toMatchObject({
      attempted: true,
      watermarkBefore: 0,
      watermarkAfter: 0,
    });
    expect(liveTriggered).toEqual([providerRecoveryCg]);

    const ordinalRecoveryResult = await internals.executeVmReconcileForCg(
      ordinalRecoveryCg,
      'periodic',
    );
    expect(ordinalRecoveryResult).toMatchObject({
      attempted: true,
      watermarkBefore: 0,
      watermarkAfter: 0,
    });
    expect(liveTriggered).toEqual([providerRecoveryCg, ordinalRecoveryCg]);

    const productiveResult = await internals.executeVmReconcileForCg(productiveCg, 'periodic');
    expect(productiveResult.watermarkAfter).toBe(10);
    expect(liveTriggered).toEqual([providerRecoveryCg, ordinalRecoveryCg, productiveCg]);
  });

  it('targets the authenticated curator without running the global connection-prime walk', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmCuratorTarget', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const approvedPeer = '12D3KooWApprovedCuratorPeer';
    const registryPeer = '12D3KooWRegistryCuratorPeer';
    const localCgId = '0x0000000000000000000000000000000000000001/exact-target';
    const connected = [approvedPeer, registryPeer].map((peerId) => ({
      toString: () => peerId,
    }));
    (internals as any).node = {
      peerId: '12D3KooWExactVmLocalPeer',
      libp2p: {
        getConnections: () => connected.map((remotePeer) => ({ remotePeer })),
      },
    };
    (internals as any).preferredSyncPeers.set(localCgId, approvedPeer);
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [registryPeer],
      curatorIsLocal: false,
      legacyTripleResolved: false,
    });
    (internals as any).primeCatchupConnections = async () => {
      throw new Error('exact recovery must not walk every discovered agent');
    };
    const connectionAttempts: string[] = [];
    (internals as any).ensurePeerConnected = async (peerId: string) => {
      connectionAttempts.push(peerId);
    };
    (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
    const protocolPeers: Array<{ toString(): string }> = [];
    (internals as any).waitForSyncProtocol = async (peer: { toString(): string }) => {
      protocolPeers.push(peer);
      return true;
    };
    const fetches: Array<{ peerId: string; uals: string[] }> = [];
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (
      peerId: string,
      _cg: string,
      uals: string[],
    ) => {
      fetches.push({ peerId, uals });
      return {
        result: {
          fetchedDataTriples: 1,
          fetchedMetaTriples: 8,
          insertedTriples: 9,
          failedPeers: 0,
          failedPhases: 0,
          deferredBackpressure: 0,
        },
        disposition: 'found',
      };
    });
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'reconciled',
      blockNumber: 100,
    });
    const ual = 'did:dkg:base:84532/0x0000000000000000000000000000000000000001/7';

    const result = await internals.recoverVmReconcileBatch(
      localCgId,
      1n,
      [{ ...vmRecoveryTarget(localCgId, 0, '7'), ual }],
      100,
      () => true,
    );

    expect(connectionAttempts).toEqual([]);
    expect(protocolPeers[0]?.toString()).toBe(registryPeer);
    expect(fetches).toEqual([{ peerId: registryPeer, uals: [ual] }]);
    expect(result.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
    expect(result.attemptedOrdinals).toEqual([0]);
  });

  it('canonicalizes authoritative curators before the cap and ahead of a stale hint', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmCanonicalCurators', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const localCgId = '0x0000000000000000000000000000000000000001/canonical-curators';
    const staleHint = '12D3KooWCanonicalCuratorHint';
    const curators = [1, 2, 3, 4].map((n) => `12D3KooWCanonicalCurator${n}`);
    const connectedById = new Map(
      [staleHint, ...curators].map((peerId) => [peerId, { toString: () => peerId }]),
    );
    (internals as any).node = {
      peerId: '12D3KooWCanonicalCuratorLocal',
      libp2p: {
        getConnections: () => [...connectedById.values()].map((remotePeer) => ({ remotePeer })),
      },
    };
    (internals as any).preferredSyncPeers.set(localCgId, staleHint);
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [curators[3], curators[1], curators[2], curators[0]],
      curatorIsLocal: false,
      legacyTripleResolved: false,
    });
    const connectionAttempts: string[] = [];
    (internals as any).ensurePeerConnected = async (peerId: string) => {
      connectionAttempts.push(peerId);
    };
    (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    const fetches: string[] = [];
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (peerId: string) => {
      fetches.push(peerId);
      return {
        result: {
          fetchedDataTriples: 1, fetchedMetaTriples: 8, insertedTriples: 9,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: 'found',
      };
    });
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'reconciled', blockNumber: 100,
    });

    await internals.recoverVmReconcileBatch(
      localCgId, 1n, [vmRecoveryTarget(localCgId, 0, '85')], 100, () => true,
    );

    expect(connectionAttempts).toEqual([]);
    expect(fetches).toEqual([curators[0]]);
    expect((internals as any).vmReconcileCuratorPeersByCg.get(localCgId))
      .toEqual([...curators, staleHint]);
  });

  it('retains four curators and eventually recovers an asset held only by curator four', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmFourthCurator', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const localCgId = '0x0000000000000000000000000000000000000001/fourth-curator';
    const curators = [1, 2, 3, 4].map((n) => `12D3KooWFourthCurator${n}`);
    const connected = curators.map((peerId) => ({ toString: () => peerId }));
    (internals as any).node = {
      peerId: '12D3KooWFourthCuratorLocal',
      libp2p: { getConnections: () => connected.map((remotePeer) => ({ remotePeer })) },
    };
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [...curators].reverse(), curatorIsLocal: false, legacyTripleResolved: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    const attempts: string[] = [];
    let lastPeerId: string | undefined;
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (peerId: string) => {
      attempts.push(peerId);
      lastPeerId = peerId;
      const found = peerId === curators[3];
      return {
        result: {
          fetchedDataTriples: found ? 1 : 0,
          fetchedMetaTriples: found ? 8 : 0,
          insertedTriples: found ? 9 : 0,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: found ? 'found' : 'clean-absent',
      };
    });
    const target = vmRecoveryTarget(localCgId, 0, 'fourth-holder');
    (internals as any).reconcileChainOrdinal = async () => (
      lastPeerId === curators[3]
        ? { status: 'reconciled', blockNumber: 100 }
        : { status: 'pending', recovery: target }
    );

    for (let pass = 0; pass < 3; pass += 1) {
      const result = await internals.recoverVmReconcileBatch(
        localCgId, 1n, [target], 100, () => true,
      );
      expect(result.outcomes.get(0)).toMatchObject({ status: 'pending' });
      expect((internals as any).vmReconcileRotationPolicy.inspection.get(
        (internals as any).vmReconcileRotationPolicy.slotKey(target),
      )).toMatchObject({ phase: 'collecting' });
      (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    }
    const recovered = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );

    expect(attempts).toEqual(curators);
    expect(recovered.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
    expect((internals as any).vmReconcileCuratorPeersByCg.get(localCgId)).toEqual(curators);
  });

  it.each(['legacy', 'traversal'] as const)('rotates a bounded oversized-roster transport window using %s state without treating it as absence proof', async (mode) => {
    const rosterDescriptor = Object.getOwnPropertyDescriptor(
      DKGAgentBase,
      'VM_RECONCILE_EXACT_ROSTER_MAX',
    )!;
    Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_EXACT_ROSTER_MAX', {
      ...rosterDescriptor,
      value: 4,
    });
    try {
      const chain = new MockChainAdapter();
      agent = await DKGAgent.create({ name: 'ExactVmRosterOverflow', chainAdapter: chain });
      const internals = agent as unknown as AgentInternals;
      const localCgId = '0x0000000000000000000000000000000000000001/roster-overflow';
      const overflowPeers = Array.from({ length: 5 }, (_, i) => `12D3KooWRosterOverflow${i}`);
      const connectedById = new Map<string, { toString(): string }>();
      (internals as any).node = {
        peerId: '12D3KooWRosterOverflowLocal',
        libp2p: {
          getConnections: () => [...connectedById.values()].map((remotePeer) => ({ remotePeer })),
        },
      };
      let resolutions = 0;
      const requestedCursors: Array<string | undefined> = [];
      (internals as any).resolveCuratorPeerIdsForCg = async (
        _cgId: string,
        options: { afterPeerId?: string },
      ) => {
        resolutions += 1;
        requestedCursors.push(options.afterPeerId);
        const previousIndex = options.afterPeerId
          ? overflowPeers.indexOf(options.afterPeerId)
          : -1;
        const peerId = overflowPeers[(previousIndex + 1) % overflowPeers.length]!;
        const baseResolution = {
          peerIds: [peerId],
          curatorIsLocal: false,
          legacyTripleResolved: false,
          overflowed: true,
        };
        if (mode === 'legacy') return { ...baseResolution, nextPageAfterPeerId: peerId };
        return peerId === overflowPeers[4]
          ? { ...baseResolution, rosterStatus: 'cycle' as const }
          : {
              ...baseResolution,
              rosterStatus: 'continue' as const,
              nextPageAfterPeerId: peerId,
            };
      };
      (internals as any).ensurePeerConnected = async (peerId: string) => {
        connectedById.set(peerId, { toString: () => peerId });
      };
      (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
      (internals as any).waitForSyncProtocol = async () => true;
      (internals as any).ensurePeerAdmittedForRecovery = async () => true;
      const fetches: string[] = [];
      const target = vmRecoveryTarget(localCgId, 0, 'roster-overflow');
      // The first peer gains the asset during the walk. A complete cycle must
      // return to it; an unconfirmed tail must neither suppress the target nor
      // leave the owner querying a synthetic cursor after the final peer.
      const holderPeerId = overflowPeers[0]!;
      let lastPeerId: string | undefined;
      (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (peerId: string) => {
        fetches.push(peerId);
        lastPeerId = peerId;
        const found = peerId === holderPeerId && resolutions === 6;
        return {
          result: {
            fetchedDataTriples: found ? 1 : 0,
            fetchedMetaTriples: found ? 8 : 0,
            insertedTriples: found ? 9 : 0,
            failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
          },
          disposition: found ? 'found' as const : 'clean-absent' as const,
        };
      });
      (internals as any).reconcileChainOrdinal = async () => (
        lastPeerId === holderPeerId && resolutions === 6
          ? { status: 'reconciled', blockNumber: 100 }
          : { status: 'pending', recovery: target }
      );

      // Simulate a formerly authoritative prefix cached before the registry
      // grew beyond the proof cap. The current oversized result must replace it
      // with rotating transport windows instead of querying that prefix forever.
      (internals as any).vmReconcileCuratorPeersByCg.set(
        localCgId,
        overflowPeers.slice(0, 4),
      );

      let result;
      for (let pass = 0; pass < 6; pass += 1) {
        result = await internals.recoverVmReconcileBatch(
          localCgId, 1n, [target], 100, () => true,
        );
        if (pass < 5) {
          const slotKey = (internals as any).vmReconcileRotationPolicy.slotKey(target);
          expect((internals as any).vmReconcileRotationPolicy.inspection.get(slotKey)).toMatchObject({
            phase: 'collecting', curatorRosterConfirmed: false,
          });
          (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
          if (mode === 'traversal' && pass === 4) {
            expect((internals as any).vmReconcileCuratorPageCursorByCg.has(localCgId)).toBe(false);
          }
        }
      }

      expect(resolutions).toBe(6);
      expect(fetches).toEqual([...overflowPeers, overflowPeers[0]]);
      expect(requestedCursors).toEqual([
        undefined, ...overflowPeers.slice(0, 4), mode === 'traversal' ? undefined : overflowPeers[4],
      ]);
      expect(result?.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
    } finally {
      Object.defineProperty(
        DKGAgentBase,
        'VM_RECONCILE_EXACT_ROSTER_MAX',
        rosterDescriptor,
      );
    }
  });

  it('clears a completed page-cycle cursor before accepting a fresh complete roster', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmRosterCycleRestart', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const localCgId = '0x0000000000000000000000000000000000000001/roster-cycle';
    const firstPeer = '12D3KooWRosterCycleFirst';
    const tailPeer = '12D3KooWRosterCycleTail';
    const connectedById = new Map<string, { toString(): string }>();
    (internals as any).node = {
      peerId: '12D3KooWRosterCycleLocal',
      libp2p: {
        getConnections: () => [...connectedById.values()].map((remotePeer) => ({ remotePeer })),
      },
    };
    const requestedCursors: Array<string | undefined> = [];
    const resolutions = [
      {
        peerIds: [firstPeer], curatorIsLocal: false, legacyTripleResolved: false,
        rosterStatus: 'continue', overflowed: true, nextPageAfterPeerId: firstPeer,
      },
      {
        peerIds: [tailPeer], curatorIsLocal: false, legacyTripleResolved: false,
        rosterStatus: 'cycle', overflowed: true,
      },
      {
        peerIds: [firstPeer, tailPeer], curatorIsLocal: false, legacyTripleResolved: false,
        rosterStatus: 'complete',
      },
    ] as const;
    let resolutionCalls = 0;
    (internals as any).resolveCuratorPeerIdsForCg = async (
      _cgId: string,
      options: { afterPeerId?: string },
    ) => {
      requestedCursors.push(options.afterPeerId);
      return resolutions[resolutionCalls++]!;
    };
    (internals as any).ensurePeerConnected = async (peerId: string) => {
      connectedById.set(peerId, { toString: () => peerId });
    };
    (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    const target = vmRecoveryTarget(localCgId, 0, 'roster-cycle');
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async () => {
      const found = resolutionCalls === 3;
      return {
        result: {
          fetchedDataTriples: found ? 1 : 0,
          fetchedMetaTriples: found ? 8 : 0,
          insertedTriples: found ? 9 : 0,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: found ? 'found' as const : 'clean-absent' as const,
      };
    });
    (internals as any).reconcileChainOrdinal = async () => (
      resolutionCalls === 3
        ? { status: 'reconciled', blockNumber: 100 }
        : { status: 'pending', recovery: target }
    );

    let result;
    for (let pass = 0; pass < 3; pass += 1) {
      result = await internals.recoverVmReconcileBatch(
        localCgId, 1n, [target], 100, () => true,
      );
      if (pass < 2) {
        expect((internals as any).vmReconcileRotationPolicy.inspection.get(
          (internals as any).vmReconcileRotationPolicy.slotKey(target),
        )).toMatchObject({ phase: 'collecting', curatorRosterConfirmed: false });
        (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
      }
      if (pass === 1) {
        expect((internals as any).vmReconcileCuratorPageCursorByCg.has(localCgId))
          .toBe(false);
      }
    }

    expect(requestedCursors).toEqual([undefined, firstPeer, undefined]);
    expect(result?.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
  });

  it('keeps a successful-empty metadata fallback ahead of the ordinary roster cap', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmFallbackCurator', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const localCgId = '0x0000000000000000000000000000000000000001/fallback-curator';
    const fallbackPeer = '12D3KooWFallbackCuratorHolder';
    const ordinaryPeers = [1, 2, 3].map((n) => `12D3KooWFallbackOrdinary${n}`);
    const connectedById = new Map(
      ordinaryPeers.map((peerId) => [peerId, { toString: () => peerId }]),
    );
    (internals as any).node = {
      peerId: '12D3KooWFallbackCuratorLocal',
      libp2p: {
        getConnections: () => [...connectedById.values()].map((remotePeer) => ({ remotePeer })),
      },
    };
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [], curatorIsLocal: false, legacyTripleResolved: false, lookupFailed: false,
    });
    (internals as any).resolvePreferredSyncPeerId = async () => fallbackPeer;
    (internals as any).ensurePeerConnected = async (peerId: string) => {
      connectedById.set(peerId, { toString: () => peerId });
    };
    (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    const fetches: string[] = [];
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (peerId: string) => {
      fetches.push(peerId);
      return {
        result: {
          fetchedDataTriples: peerId === fallbackPeer ? 1 : 0,
          fetchedMetaTriples: peerId === fallbackPeer ? 8 : 0,
          insertedTriples: peerId === fallbackPeer ? 9 : 0,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: peerId === fallbackPeer ? 'found' : 'clean-absent',
      };
    });
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'reconciled', blockNumber: 100,
    });

    const result = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [vmRecoveryTarget(localCgId, 0, 'fallback')], 100, () => true,
    );

    expect(fetches).toEqual([fallbackPeer]);
    expect(result.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
    expect((internals as any).vmReconcileCuratorPeersByCg.get(localCgId))
      .toEqual([fallbackPeer]);
  });

  it('falls back to bounded full sync and remembers legacy exact-filter peers', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmLegacyCapability', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const localCgId = '0x0000000000000000000000000000000000000001/legacy-capability';
    const peerId = '12D3KooWLegacyExactFilterPeer';
    const connectedPeer = { toString: () => peerId };
    (internals as any).node = {
      peerId: '12D3KooWLegacyExactFilterLocal',
      libp2p: { getConnections: () => [{ remotePeer: connectedPeer }] },
    };
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [peerId], curatorIsLocal: false, legacyTripleResolved: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = () => [connectedPeer];
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    const exactFetches: string[] = [];
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (
      _peerId: string,
      contextGraphId: string,
    ) => {
      exactFetches.push(contextGraphId);
      return {
        result: {
          fetchedDataTriples: 0, fetchedMetaTriples: 1, insertedTriples: 0,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: 'incomplete',
        responderCapability: 'legacy-filter-unsupported',
      };
    });
    const fallbacks: unknown[][] = [];
    (internals as any).runLegacyDurableSyncDetailed = admittedRecoveryWork(async (...args: unknown[]) => {
      fallbacks.push(args);
      return {
        result: {
          fetchedDataTriples: 3, fetchedMetaTriples: 2, insertedTriples: 5,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
      };
    }, 6);
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'reconciled', blockNumber: 100,
    });

    const result = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [vmRecoveryTarget(localCgId, 0, 'legacy-capability')], 100, () => true,
    );

    expect(result.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
    expect(fallbacks).toHaveLength(1);
    expect(fallbacks[0]?.slice(1, 4)).toEqual([peerId, [localCgId], undefined]);
    expect((internals as any).vmReconcileExactPeerCapabilities.get(peerId))
      .toMatchObject({ connectionKey: expect.any(String), expiresAt: expect.any(Number) });

    const nextCgId = '0x0000000000000000000000000000000000000001/legacy-capability-next';
    const nextTarget = {
      ...vmRecoveryTarget(nextCgId, 0, 'legacy-capability-next'),
      onChainCgId: '2',
    };
    const nextResult = await internals.recoverVmReconcileBatch(
      nextCgId, 2n, [nextTarget], 100, () => true,
    );

    expect(nextResult.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
    expect(exactFetches).toEqual([localCgId]);
    expect(fallbacks).toHaveLength(2);
    expect(fallbacks[1]?.slice(1, 4)).toEqual([peerId, [nextCgId], undefined]);
  });

  it('detects a legacy peer when its proven-holder microbatch misses every target', async () => {
    const chain = new MockChainAdapter();
    (chain as any).getKnowledgeAssetUpdateContext = async () => ({
      merkleRootsCount: 1n,
      byteSize: 128n,
      merkleLeafCount: 1,
    });
    agent = await DKGAgent.create({ name: 'ExactVmLegacyMicrobatch', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const localCgId = '0x0000000000000000000000000000000000000001/legacy-microbatch';
    const peerId = '12D3KooWLegacyExactMicrobatchPeer';
    const connectedPeer = { toString: () => peerId };
    (internals as any).node = {
      peerId: '12D3KooWLegacyExactMicrobatchLocal',
      libp2p: { getConnections: () => [{ remotePeer: connectedPeer }] },
    };
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [peerId], curatorIsLocal: false, legacyTripleResolved: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = () => [connectedPeer];
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    (internals as any).readLiveOnChainAccessPolicy = async () => 0;

    const fetches: string[][] = [];
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (
      _peerId: string,
      _contextGraphId: string,
      uals: string[],
    ) => {
      fetches.push(uals);
      const probe = uals.length === 1;
      return {
        result: {
          fetchedDataTriples: probe ? 1 : 0,
          fetchedMetaTriples: probe ? 8 : 1,
          insertedTriples: probe ? 9 : 0,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: probe ? 'found' : 'incomplete',
        ...(probe ? {} : { responderCapability: 'legacy-filter-unsupported' }),
      };
    });
    let fallbackRan = false;
    (internals as any).runLegacyDurableSyncDetailed = admittedRecoveryWork(async () => {
      fallbackRan = true;
      return {
        result: {
          fetchedDataTriples: 2, fetchedMetaTriples: 16, insertedTriples: 18,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
      };
    }, 6);
    (internals as any).reconcileChainOrdinal = async (
      _lcg: string,
      _ocg: bigint,
      ordinal: number,
    ) => ordinal === 0 || fallbackRan
      ? { status: 'reconciled', blockNumber: 100 }
      : { status: 'pending', recovery: targets[ordinal] };
    const targets = Array.from({ length: 3 }, (_, ordinal) =>
      vmRecoveryTarget(localCgId, ordinal, String(ordinal + 10)));

    const result = await internals.recoverVmReconcileBatch(
      localCgId, 1n, targets, 100, () => true,
    );

    expect(fetches).toEqual([
      [targets[0]!.ual],
      [targets[1]!.ual, targets[2]!.ual],
    ]);
    expect(fallbackRan).toBe(true);
    expect([...result.outcomes.values()]).toEqual([
      { status: 'reconciled', blockNumber: 100 },
      { status: 'reconciled', blockNumber: 100 },
      { status: 'reconciled', blockNumber: 100 },
    ]);
    expect((internals as any).vmReconcileExactPeerCapabilities.get(peerId))
      .toMatchObject({ connectionKey: expect.any(String), expiresAt: expect.any(Number) });
  });

  it('expires or invalidates remembered legacy capability when the connection changes', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmLegacyCapabilityCache', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const peerId = '12D3KooWLegacyExactFilterCachePeer';
    let remoteAddress = '/ip4/127.0.0.1/tcp/40101';
    const remotePeer = { toString: () => peerId };
    (internals as any).node = {
      peerId: '12D3KooWLegacyExactFilterCacheLocal',
      libp2p: {
        getConnections: () => [{
          remotePeer,
          direction: 'inbound',
          timeline: { open: 1 },
          remoteAddr: { toString: () => remoteAddress },
        }],
        getPeers: () => [remotePeer],
      },
    };

    (internals as any).rememberVmReconcileExactFilterUnsupported(peerId);
    expect((internals as any).vmReconcileExactFilterUnsupported(peerId)).toBe(true);

    remoteAddress = '/ip4/127.0.0.1/tcp/40102';
    expect((internals as any).vmReconcileExactFilterUnsupported(peerId)).toBe(false);
    expect((internals as any).vmReconcileExactPeerCapabilities.has(peerId)).toBe(false);

    (internals as any).rememberVmReconcileExactFilterUnsupported(peerId);
    const entry = (internals as any).vmReconcileExactPeerCapabilities.get(peerId);
    entry.expiresAt = -1;
    expect((internals as any).vmReconcileExactFilterUnsupported(peerId)).toBe(false);
    expect((internals as any).vmReconcileExactPeerCapabilities.has(peerId)).toBe(false);
  });

  it('keeps remembered legacy peers eligible for bounded fallback and bounds the cache', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmLegacyCapabilityBound', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const peerIds = Array.from(
      { length: DKGAgentBase.VM_RECONCILE_CACHE_MAX_ENTRIES + 1 },
      (_, index) => `12D3KooWLegacyExactBound${index}`,
    );
    const connectedById = new Map(peerIds.map((peerId) => [peerId, {
      remotePeer: { toString: () => peerId },
      direction: 'outbound',
      timeline: { open: 1 },
      remoteAddr: { toString: () => `/ip4/127.0.0.1/tcp/${41000 + peerIds.indexOf(peerId)}` },
    }]));
    (internals as any).node = {
      peerId: '12D3KooWLegacyExactCapabilityBoundLocal',
      libp2p: {
        getConnections: () => [...connectedById.values()],
        getPeers: () => [...connectedById.values()].map((connection) => connection.remotePeer),
      },
    };
    for (const peerId of peerIds) {
      (internals as any).rememberVmReconcileExactFilterUnsupported(peerId);
    }

    const policy = new VmRecoveryProviderPolicy();
    expect((internals as any).selectVmReconcileExactCandidate(
      undefined,
      [peerIds[peerIds.length - 1]],
      policy,
    )).toBe(peerIds[peerIds.length - 1]);
    expect((internals as any).vmReconcileExactPeerCapabilities.size)
      .toBeLessThanOrEqual(DKGAgentBase.VM_RECONCILE_CACHE_MAX_ENTRIES);

    (internals as any).workLifetime.close(); (internals as any).closeVmReconcileRotationState();
    expect((internals as any).vmReconcileExactPeerCapabilities.size).toBe(0);
  });

  it('clears cached authoritative curators after a successful empty resolution', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmClearCuratorCache', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const localCgId = '0x0000000000000000000000000000000000000001/clear-curators';
    const stalePeer = '12D3KooWClearCuratorStale';
    const connectedPeer = { toString: () => stalePeer };
    (internals as any).node = {
      peerId: '12D3KooWClearCuratorLocal',
      libp2p: { getConnections: () => [{ remotePeer: connectedPeer }] },
    };
    (internals as any).vmReconcileCuratorPeersByCg.set(localCgId, [stalePeer]);
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [], curatorIsLocal: false, legacyTripleResolved: false, lookupFailed: false,
    });
    (internals as any).resolvePreferredSyncPeerId = async () => undefined;
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = () => [connectedPeer];
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async () => ({
      result: {
        fetchedDataTriples: 1, fetchedMetaTriples: 8, insertedTriples: 9,
        failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
      },
      disposition: 'found',
    }));
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'reconciled', blockNumber: 100,
    });

    await internals.recoverVmReconcileBatch(
      localCgId, 1n, [vmRecoveryTarget(localCgId, 0, '86')], 100, () => true,
    );

    expect((internals as any).vmReconcileCuratorPeersByCg.has(localCgId)).toBe(false);
  });

  it('retains cached authoritative curators when curator discovery fails', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmRetainCuratorCache', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const localCgId = '0x0000000000000000000000000000000000000001/retain-curators';
    const cachedPeer = '12D3KooWRetainCuratorCached';
    const connectedPeer = { toString: () => cachedPeer };
    (internals as any).node = {
      peerId: '12D3KooWRetainCuratorLocal',
      libp2p: { getConnections: () => [{ remotePeer: connectedPeer }] },
    };
    (internals as any).vmReconcileCuratorPeersByCg.set(localCgId, [cachedPeer]);
    (internals as any).discovery.findAgents = async () => {
      throw new Error('agent registry unavailable');
    };
    (internals as any).refreshMetaFromCurator = async () => false;
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = () => [connectedPeer];
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    const fetches: string[] = [];
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (peerId: string) => {
      fetches.push(peerId);
      return {
        result: {
          fetchedDataTriples: 1, fetchedMetaTriples: 8, insertedTriples: 9,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: 'found',
      };
    });
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'reconciled', blockNumber: 100,
    });

    await internals.recoverVmReconcileBatch(
      localCgId, 1n, [vmRecoveryTarget(localCgId, 0, '87')], 100, () => true,
    );

    expect(fetches).toEqual([cachedPeer]);
    expect((internals as any).vmReconcileCuratorPeersByCg.get(localCgId))
      .toEqual([cachedPeer]);
  });

  it('fetches one large recovery KA per peer attempt and defers the rest', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmBatchCap', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const peerA = '12D3KooWExactCapPeerA';
    const peerB = '12D3KooWExactCapPeerB';
    const localCgId = '0x0000000000000000000000000000000000000001/exact-cap';
    const connected = [peerA, peerB].map((peerId) => ({ toString: () => peerId }));
    (internals as any).node = {
      peerId: '12D3KooWExactCapLocalPeer',
      libp2p: { getConnections: () => connected.map((remotePeer) => ({ remotePeer })) },
    };
    (internals as any).preferredSyncPeers.set(localCgId, peerA);
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [peerA, peerB],
      curatorIsLocal: false,
      legacyTripleResolved: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
    (internals as any).waitForSyncProtocol = async () => true;
    const fetches: Array<{ peerId: string; uals: string[] }> = [];
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (
      peerId: string,
      _cg: string,
      uals: string[],
    ) => {
      fetches.push({ peerId, uals });
      return {
        result: {
          fetchedDataTriples: 0, fetchedMetaTriples: 0, insertedTriples: 0,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: 'incomplete',
      };
    });
    const revalidated: number[] = [];
    (internals as any).reconcileChainOrdinal = async (
      _lcg: string, _ocg: bigint, ordinal: number,
    ) => {
      revalidated.push(ordinal);
      if (ordinal === 0) {
        return {
          status: 'pending',
          recovery: targets[0],
        };
      }
      return { status: 'reconciled', blockNumber: 100 };
    };
    const targets = Array.from({ length: 4 }, (_, ordinal) =>
      vmRecoveryTarget(localCgId, ordinal));

    const result = await internals.recoverVmReconcileBatch(localCgId, 1n, targets, 100, () => true);

    // Every peer attempt gives one potentially frame-sized KA the full
    // foreground budget. A pending target rotates behind untouched work, so
    // the second peer reaches ordinal 1 and the untouched tail leads the next
    // eligible sweep.
    expect(fetches).toHaveLength(2);
    expect(fetches[0]!.uals).toEqual([targets[0]!.ual]);
    expect(fetches[1]!.uals).toEqual([targets[1]!.ual]);
    // Revalidation runs only for requested targets, in request order.
    expect(revalidated).toEqual([targets[0]!.ordinal, targets[1]!.ordinal]);
    expect(result.outcomes.size).toBe(2);
    expect(result.attemptedOrdinals).toEqual([0, 1]);
    expect(result.continuationOrdinal).toBe(2);
  });

  it('spreads unavailable-peer probes across targets within the global peer budget', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmUnavailableFairness', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const peers = [1, 2, 3, 4].map((n) => `12D3KooWUnavailableFairness${n}`);
    const localCgId = '0x0000000000000000000000000000000000000001/unavailable-fairness';
    (internals as any).node = {
      peerId: '12D3KooWUnavailableFairnessLocal',
      libp2p: { getConnections: () => [] },
    };
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: peers, curatorIsLocal: false, legacyTripleResolved: false,
    });
    const connectionAttempts: string[] = [];
    (internals as any).ensurePeerConnected = async (peerId: string) => {
      connectionAttempts.push(peerId);
    };
    (internals as any).selectCatchupPeers = (candidates: Array<{ toString(): string }>) => candidates;
    const protocolWaits: string[] = [];
    (internals as any).waitForSyncProtocol = async (peerId: string) => {
      protocolWaits.push(peerId);
      return false;
    };
    const fetch = vi.fn();
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = fetch;
    const targets = Array.from({ length: 4 }, (_, ordinal) =>
      vmRecoveryTarget(localCgId, ordinal, `unavailable-${ordinal}`));

    const result = await internals.recoverVmReconcileBatch(
      localCgId, 1n, targets, 100, () => true,
    );

    expect(connectionAttempts).toEqual(peers.slice(0, 3));
    // The dial stub deliberately leaves each peer disconnected, so protocol
    // probing is skipped after each failed connection boundary.
    expect(protocolWaits).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect(result.attemptedOrdinals).toEqual([0, 1, 2]);
    expect(result.continuationOrdinal).toBe(3);
  });

  it('continues immediately while pending targets still have untried providers', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmBatchCooldown', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const peerA = '12D3KooWExactCooldownPeerA';
    const peerB = '12D3KooWExactCooldownPeerB';
    const localCgId = '0x0000000000000000000000000000000000000001/exact-cooldown';
    const connected = [peerA, peerB].map((peerId) => ({ toString: () => peerId }));
    (internals as any).node = {
      peerId: '12D3KooWExactCooldownLocalPeer',
      libp2p: { getConnections: () => connected.map((remotePeer) => ({ remotePeer })) },
    };
    (internals as any).preferredSyncPeers.set(localCgId, peerA);
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [peerA, peerB], curatorIsLocal: false, legacyTripleResolved: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
    (internals as any).waitForSyncProtocol = async () => true;
    const fetchedUals: string[][] = [];
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (
      _peerId: string,
      _cgId: string,
      uals: string[],
    ) => {
      fetchedUals.push(uals);
      return {
        result: {
          fetchedDataTriples: 0, fetchedMetaTriples: 0, insertedTriples: 0,
          failedPeers: 1, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: 'incomplete',
      };
    });
    const target = vmRecoveryTarget(localCgId, 0, '7');
    const deferredTarget = vmRecoveryTarget(localCgId, 1, '8');
    (internals as any).reconcileChainOrdinal = async (
      _lcg: string,
      _ocg: bigint,
      ordinal: number,
    ) => ({
      status: 'pending',
      recovery: ordinal === target.ordinal ? target : deferredTarget,
    });

    const targets = [target, deferredTarget];
    const first = await internals.recoverVmReconcileBatch(localCgId, 1n, targets, 100, () => true);
    expect(fetchedUals).toEqual([[target.ual], [deferredTarget.ual]]);
    expect(first.outcomes.get(0)).toMatchObject({ status: 'pending' });
    expect(first.outcomes.get(1)).toMatchObject({ status: 'pending' });
    expect(first.attemptedOrdinals).toEqual([0, 1]);
    expect(first.continuationOrdinal).toBeUndefined();
    expect(first.hasImmediateRecoveryWork).toBe(true);
    expect((internals as any).vmReconcileFetchCooldowns.has(localCgId)).toBe(false);

    // Both targets retain one untried provider. The next bounded pass rotates
    // to those providers immediately instead of sleeping for the 60s sweep.
    const second = await internals.recoverVmReconcileBatch(localCgId, 1n, targets, 100, () => true);
    expect(fetchedUals).toEqual([
      [target.ual],
      [deferredTarget.ual],
      [target.ual],
      [deferredTarget.ual],
    ]);
    expect(second.attemptedOrdinals).toEqual([0, 1]);
    expect(second.continuationOrdinal).toBeUndefined();
    expect(second.hasImmediateRecoveryWork).toBe(false);
    expect(second.cooldownOnly).toBe(false);
    expect((internals as any).vmReconcileFetchCooldowns.has(localCgId)).toBe(true);
  });

  it('suppresses completed incomplete cycles after every pending target receives an attempt', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmBatchWrap', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    let now = 100;
    (internals as any).vmReconcileRotationNow = () => now;
    const peer = '12D3KooWExactWrapPeer';
    const localCgId = '0x0000000000000000000000000000000000000001/exact-wrap';
    const connectedPeer = { toString: () => peer };
    (internals as any).node = {
      peerId: '12D3KooWExactWrapLocalPeer',
      libp2p: {
        getConnections: () => [{ remotePeer: connectedPeer }],
      },
    };
    (internals as any).preferredSyncPeers.set(localCgId, peer);
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [peer], curatorIsLocal: false, legacyTripleResolved: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = () => [connectedPeer];
    (internals as any).waitForSyncProtocol = async () => true;
    const networkAttempts: number[] = [];
    const targets = [0, 1].map((ordinal) => vmRecoveryTarget(localCgId, ordinal));
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (
      _peerId: string,
      _cgId: string,
      uals: string[],
    ) => {
      networkAttempts.push(Number(uals[0]!.split('/').at(-1)));
      return {
        result: {
          fetchedDataTriples: 0, fetchedMetaTriples: 0, insertedTriples: 0,
          failedPeers: 1, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: 'incomplete',
      };
    });
    (internals as any).reconcileChainOrdinal = async (
      _lcg: string,
      _ocg: bigint,
      ordinal: number,
    ) => ({
      status: 'pending',
      recovery: targets[ordinal],
    });

    const first = await internals.recoverVmReconcileBatch(
      localCgId, 1n, targets, 100, () => true,
    );
    expect(first.attemptedOrdinals).toEqual([0]);
    expect(first.continuationOrdinal).toBe(1);

    (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    const second = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [targets[1]!], 100, () => true,
    );
    expect(second.attemptedOrdinals).toEqual([1]);
    expect(second.continuationOrdinal).toBeUndefined();

    const rotationState = (internals as any).vmReconcileRotationPolicy.inspection as Map<string, unknown>;
    expect(rotationState.size).toBe(2);
    for (const target of targets) {
      expect(rotationState.get(
        (internals as any).vmReconcileRotationPolicy.slotKey(target),
      )).toMatchObject({ phase: 'backoff', backoffKind: 'incomplete-cycle' });
    }
    (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    const wrapped = await internals.recoverVmReconcileBatch(
      localCgId, 1n, targets, 100, () => true,
    );
    expect(wrapped.attemptedOrdinals).toEqual([]);
    expect(networkAttempts).toEqual([0, 1]);
  });

  it('rotates one pending recovery target across eligible peers between windows', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmPeerRotation', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const peerA = '12D3KooWExactRotationPeerA';
    const peerB = '12D3KooWExactRotationPeerB';
    const localCgId = '0x0000000000000000000000000000000000000001/exact-peer-rotation';
    const connected = [peerA, peerB].map((peerId) => ({ toString: () => peerId }));
    (internals as any).node = {
      peerId: '12D3KooWExactRotationLocalPeer',
      libp2p: { getConnections: () => connected.map((remotePeer) => ({ remotePeer })) },
    };
    (internals as any).preferredSyncPeers.set(localCgId, peerA);
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [peerA],
      curatorIsLocal: false,
      legacyTripleResolved: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = (
      peers: Array<{ toString(): string }>,
    ) => peers;
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    const networkAttempts: string[] = [];
    let lastPeerId: string | undefined;
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (peerId: string) => {
      networkAttempts.push(peerId);
      lastPeerId = peerId;
      return {
        result: {
          fetchedDataTriples: peerId === peerB ? 1 : 0,
          fetchedMetaTriples: peerId === peerB ? 8 : 0,
          insertedTriples: peerId === peerB ? 9 : 0,
          failedPeers: 0,
          failedPhases: 0,
          deferredBackpressure: 0,
        },
        disposition: peerId === peerB ? 'found' : 'clean-absent',
      };
    });
    const scoped = vmRecoveryTarget(localCgId, 0, '7');
    const target: OrdinalRecoveryTarget = { ordinal: scoped.ordinal, ual: scoped.ual,
      merkleRoot: scoped.merkleRoot, kaId: scoped.kaId, reason: scoped.reason };
    // The ordinal engine supplies no graph identity; the batch owns it once.
    (internals as any).reconcileChainOrdinal = async () => (
      lastPeerId === peerB
        ? { status: 'reconciled', blockNumber: 100 }
        : { status: 'pending', recovery: target }
    );

    const first = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );
    expect(first.outcomes.get(0)).toMatchObject({ status: 'pending' });
    expect(first.continuationOrdinal).toBeUndefined();
    expect(first.hasImmediateRecoveryWork).toBe(true);
    expect((internals as any).vmReconcileFetchCooldowns.has(localCgId)).toBe(false);

    const second = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );

    expect(networkAttempts).toEqual([peerA, peerB]);
    expect(second.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
  });

  it('keeps immediate recovery runnable after a provider fails before revalidation', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmProtocolRotation', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const peerA = '12D3KooWProtocolRotationPeerA';
    const peerB = '12D3KooWProtocolRotationPeerB';
    const localCgId = '0x0000000000000000000000000000000000000001/protocol-rotation';
    const connected = [peerA, peerB].map((peerId) => ({ toString: () => peerId }));
    (internals as any).node = {
      peerId: '12D3KooWProtocolRotationLocal',
      libp2p: { getConnections: () => connected.map((remotePeer) => ({ remotePeer })) },
    };
    (internals as any).preferredSyncPeers.set(localCgId, peerA);
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [peerA, peerB], curatorIsLocal: false, legacyTripleResolved: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    const protocolAttempts: string[] = [];
    (internals as any).waitForSyncProtocol = async (peer: { toString(): string }) => {
      const peerId = peer.toString();
      protocolAttempts.push(peerId);
      return peerId === peerB;
    };
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    const fetchAttempts: string[] = [];
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (peerId: string) => {
      fetchAttempts.push(peerId);
      return {
        result: {
          fetchedDataTriples: 1, fetchedMetaTriples: 8, insertedTriples: 9,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: 'found',
      };
    });
    const target = vmRecoveryTarget(localCgId, 0, '7');
    (internals as any).reconcileChainOrdinal = async () => (
      fetchAttempts.length > 0
        ? { status: 'reconciled', blockNumber: 100 }
        : { status: 'pending', recovery: target }
    );

    const first = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );
    expect(first.outcomes.size).toBe(0);
    expect(first.hasImmediateRecoveryWork).toBe(true);
    expect((internals as any).vmReconcileFetchCooldowns.has(localCgId)).toBe(false);

    const second = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );
    expect(protocolAttempts).toEqual([peerA, peerB]);
    expect(fetchAttempts).toEqual([peerB]);
    expect(second.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
  });

  it('rotates incomplete, thrown, and still-pending found attempts without absence credit', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmIncompleteRotation', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    let now = 100;
    (internals as any).vmReconcileRotationNow = () => now;
    const peerA = '12D3KooWIncompleteRotationPeerA';
    const peerB = '12D3KooWIncompleteRotationPeerB';
    const localCgId = '0x0000000000000000000000000000000000000001/incomplete-rotation';
    const connected = [peerA, peerB].map((peerId) => ({ toString: () => peerId }));
    (internals as any).node = {
      peerId: '12D3KooWIncompleteRotationLocal',
      libp2p: { getConnections: () => connected.map((remotePeer) => ({ remotePeer })) },
    };
    (internals as any).preferredSyncPeers.set(localCgId, peerA);
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [peerA], curatorIsLocal: false, legacyTripleResolved: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    const attemptsByUal = new Map<string, string[]>();
    let lastDisposition: 'found' | 'incomplete' = 'incomplete';
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (
      peerId: string,
      _cgId: string,
      requestedUals: string[],
    ) => {
      const ual = requestedUals[0]!;
      const attempts = attemptsByUal.get(ual) ?? [];
      attempts.push(peerId);
      attemptsByUal.set(ual, attempts);
      if (ual.endsWith('/77') && peerId === peerB) {
        lastDisposition = 'incomplete';
        throw new Error('transport failed');
      }
      lastDisposition = (ual.endsWith('/76') && peerId === peerB)
        || (ual.endsWith('/77') && peerId === peerA)
        ? 'found'
        : 'incomplete';
      return {
        result: {
          fetchedDataTriples: lastDisposition === 'found' ? 1 : 0,
          fetchedMetaTriples: lastDisposition === 'found' ? 8 : 0,
          insertedTriples: lastDisposition === 'found' ? 9 : 0,
          failedPeers: 0, failedPhases: lastDisposition === 'incomplete' ? 1 : 0,
          deferredBackpressure: 0,
        },
        disposition: lastDisposition,
      };
    });
    let activeTarget = vmRecoveryTarget(localCgId, 0, '76');
    (internals as any).reconcileChainOrdinal = async () => (
      activeTarget.ual.endsWith('/76') && lastDisposition === 'found'
        ? { status: 'reconciled', blockNumber: 100 }
        : { status: 'pending', recovery: activeTarget }
    );

    await internals.recoverVmReconcileBatch(localCgId, 1n, [activeTarget], 100, () => true);
    (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    const recovered = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [activeTarget], 100, () => true,
    );
    expect(attemptsByUal.get(activeTarget.ual)).toEqual([peerA, peerB]);
    expect(recovered.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });

    activeTarget = vmRecoveryTarget(localCgId, 1, '77');
    lastDisposition = 'incomplete';
    (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    await internals.recoverVmReconcileBatch(localCgId, 1n, [activeTarget], 100, () => true);
    (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    await internals.recoverVmReconcileBatch(localCgId, 1n, [activeTarget], 100, () => true);
    expect(attemptsByUal.get(activeTarget.ual)).toEqual([peerA, peerB]);
    const slotKey = (internals as any).vmReconcileRotationPolicy.slotKey(activeTarget);
    const incompleteBackoff = (internals as any).vmReconcileRotationPolicy.inspection.get(slotKey);
    expect(incompleteBackoff).toMatchObject({
      phase: 'backoff', backoffKind: 'incomplete-cycle', failures: 1,
    });
    expect([...incompleteBackoff.cleanAbsentPeerIds]).toEqual([]);
    expect((internals as any).vmReconcileFetchCooldowns.has(localCgId)).toBe(true);

    now = incompleteBackoff.nextRetryAt + 1;
    (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    const retried = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [activeTarget], 100, () => true,
    );
    expect(attemptsByUal.get(activeTarget.ual)).toEqual([peerA, peerB, peerA]);
    expect(retried.outcomes.get(1)).toMatchObject({ status: 'pending' });
    expect((internals as any).vmReconcileRotationPolicy.inspection.get(slotKey)).toMatchObject({
      phase: 'collecting', failures: 1,
    });

    (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    await internals.recoverVmReconcileBatch(localCgId, 1n, [activeTarget], 100, () => true);
    expect(attemptsByUal.get(activeTarget.ual)).toEqual([peerA, peerB, peerA, peerB]);
    expect((internals as any).vmReconcileRotationPolicy.inspection.get(slotKey)).toMatchObject({
      phase: 'backoff', backoffKind: 'incomplete-cycle', failures: 2,
    });
  });

  it('backs off only after a complete clean-absence rotation and requires a fresh next cycle', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmCleanAbsenceBackoff', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const peerA = '12D3KooWCleanAbsentPeerA';
    const peerB = '12D3KooWCleanAbsentPeerB';
    const localCgId = '0x0000000000000000000000000000000000000001/clean-absence';
    const connected = [peerA, peerB].map((peerId) => ({ toString: () => peerId }));
    (internals as any).node = {
      peerId: '12D3KooWCleanAbsentLocal',
      libp2p: { getConnections: () => connected.map((remotePeer) => ({ remotePeer })) },
    };
    (internals as any).preferredSyncPeers.set(localCgId, peerA);
    let curatorResolutions = 0;
    (internals as any).resolveCuratorPeerIdsForCg = async () => {
      curatorResolutions += 1;
      return { peerIds: [peerA], curatorIsLocal: false, legacyTripleResolved: false };
    };
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    let now = 100;
    (internals as any).vmReconcileRotationNow = () => now;
    const networkAttempts: string[] = [];
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (peerId: string) => {
      networkAttempts.push(peerId);
      return {
        result: {
          fetchedDataTriples: 0, fetchedMetaTriples: 0, insertedTriples: 0,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: 'clean-absent',
      };
    });
    const target = vmRecoveryTarget(localCgId, 0, '71');
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'pending',
      recovery: target,
    });

    await internals.recoverVmReconcileBatch(localCgId, 1n, [target], 100, () => true);
    (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    await internals.recoverVmReconcileBatch(localCgId, 1n, [target], 100, () => true);

    const slotKey = (internals as any).vmReconcileRotationPolicy.slotKey(target);
    const firstBackoff = (internals as any).vmReconcileRotationPolicy.inspection.get(slotKey);
    expect(networkAttempts).toEqual([peerA, peerB]);
    expect(firstBackoff).toMatchObject({ phase: 'backoff', failures: 1 });

    const suppressed = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );
    expect(suppressed.attemptedOrdinals).toEqual([]);
    expect(curatorResolutions).toBe(2);

    now = firstBackoff.nextRetryAt + 1;
    (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    await internals.recoverVmReconcileBatch(localCgId, 1n, [target], 100, () => true);
    const freshPartial = (internals as any).vmReconcileRotationPolicy.inspection.get(slotKey);
    expect(networkAttempts).toEqual([peerA, peerB, peerA]);
    expect(freshPartial).toMatchObject({ phase: 'collecting', failures: 1 });
    expect([...freshPartial.cleanAbsentPeerIds]).toEqual([peerA]);

    (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    await internals.recoverVmReconcileBatch(localCgId, 1n, [target], 100, () => true);
    expect(networkAttempts).toEqual([peerA, peerB, peerA, peerB]);
    expect((internals as any).vmReconcileRotationPolicy.inspection.get(slotKey))
      .toMatchObject({ phase: 'backoff', failures: 2 });
  });

  it('backs off a scheduling-exhausted cycle when one peer is rejected and one is incomplete', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmSchedulingExhaustion', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const rejectedPeer = '12D3KooWSchedulingRejected';
    const incompletePeer = '12D3KooWSchedulingIncomplete';
    const localCgId = '0x0000000000000000000000000000000000000001/scheduling-exhaustion';
    const connected = [rejectedPeer, incompletePeer]
      .map((peerId) => ({ toString: () => peerId }));
    (internals as any).node = {
      peerId: '12D3KooWSchedulingLocal',
      libp2p: { getConnections: () => connected.map((remotePeer) => ({ remotePeer })) },
    };
    (internals as any).preferredSyncPeers.set(localCgId, rejectedPeer);
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [rejectedPeer], curatorIsLocal: false, legacyTripleResolved: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async (peerId: string) =>
      peerId !== rejectedPeer;
    const networkAttempts: string[] = [];
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (peerId: string) => {
      networkAttempts.push(peerId);
      return {
        result: {
          fetchedDataTriples: 50_000, fetchedMetaTriples: 0, insertedTriples: 0,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: 'incomplete',
      };
    });
    const target = vmRecoveryTarget(localCgId, 0, 'scheduling');
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'pending', recovery: target,
    });

    const first = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );
    expect(first.attemptedOrdinals).toEqual([0]);
    expect(networkAttempts).toEqual([]);
    (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    const result = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );
    const slotKey = (internals as any).vmReconcileRotationPolicy.slotKey(target);
    expect(networkAttempts).toEqual([incompletePeer]);
    expect(result.attemptedOrdinals).toEqual([0]);
    const incompleteBackoff = (internals as any).vmReconcileRotationPolicy.inspection.get(slotKey);
    expect(incompleteBackoff).toMatchObject({
      phase: 'backoff', backoffKind: 'incomplete-cycle', failures: 1,
    });
    expect([...incompleteBackoff.attemptedPeerIds])
      .toEqual([rejectedPeer, incompletePeer]);
    expect([...incompleteBackoff.cleanAbsentPeerIds]).toEqual([]);
    expect((internals as any).vmReconcileFetchCooldowns.has(localCgId)).toBe(true);

    const damped = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );
    expect(damped.cooldownOnly).toBe(false);
    expect(networkAttempts).toEqual([incompletePeer]);
  });

  it('retains max-batch proof progress while each slot continues making progress', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmRollingCollectionDeadline', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const peers = ['12D3KooWRollingA', '12D3KooWRollingB', '12D3KooWRollingC'];
    const targets = Array.from({ length: DKGAgent.VM_RECONCILE_BATCH_SIZE }, (_, ordinal) =>
      vmRecoveryTarget('rolling-collection-deadline', ordinal, `rolling-${ordinal}`));
    let now = 0;
    (internals as any).vmReconcileRotationNow = () => now;

    for (const peerId of peers) {
      for (const target of targets) {
        now += 25_000;
        const prepared = (internals as any).vmReconcileRotationPolicy.prepare(
          target, peers,
        );
        expect(prepared.suppressed).toBe(false);
        expect(prepared.record).toBeDefined();
        (internals as any).vmReconcileRotationPolicy.settle(
          target, peerId, 'clean-absent', peers, prepared.record,
        );
      }
    }

    expect(now).toBeGreaterThan(DKGAgent.VM_RECONCILE_NEGATIVE_BACKOFF_MAX_MS);
    for (const target of targets) {
      expect((internals as any).vmReconcileRotationPolicy.inspection.get(
        (internals as any).vmReconcileRotationPolicy.slotKey(target),
      )).toMatchObject({ phase: 'backoff', failures: 1 });
    }
  });

  it('keeps the pre-suppression roster stable across connection reorder and curator discovery', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmCanonicalRoster', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const peerA = '12D3KooWCanonicalRosterA';
    const peerB = '12D3KooWCanonicalRosterB';
    const peerC = '12D3KooWCanonicalRosterC';
    const peerD = '12D3KooWCanonicalRosterD';
    const localCgId = '0x0000000000000000000000000000000000000001/canonical-roster';
    const peerById = new Map(
      [peerA, peerB, peerC, peerD].map((peerId) => [peerId, { toString: () => peerId }]),
    );
    let connectionRead = 0;
    (internals as any).node = {
      peerId: '12D3KooWCanonicalRosterLocal',
      libp2p: {
        getConnections: () => {
          connectionRead += 1;
          const ids = connectionRead % 2 === 0
            ? [peerD, peerC, peerB, peerA]
            : [peerB, peerD, peerA, peerC];
          return ids.map((peerId) => ({ remotePeer: peerById.get(peerId)! }));
        },
      },
    };
    (internals as any).preferredSyncPeers.set(localCgId, peerA);
    let curatorResolutions = 0;
    (internals as any).resolveCuratorPeerIdsForCg = async () => {
      curatorResolutions += 1;
      return {
        // The secondary curator would displace C if this list were prepended to
        // the post-discovery roster instead of using the canonicalizer.
        peerIds: [peerA, peerD],
        curatorIsLocal: false,
        legacyTripleResolved: false,
      };
    };
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    const networkAttempts: string[] = [];
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (peerId: string) => {
      networkAttempts.push(peerId);
      return {
        result: {
          fetchedDataTriples: 0, fetchedMetaTriples: 0, insertedTriples: 0,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: 'clean-absent',
      };
    });
    const target = vmRecoveryTarget(localCgId, 0, '75');
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'pending', recovery: target,
    });

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await internals.recoverVmReconcileBatch(localCgId, 1n, [target], 100, () => true);
      (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    }
    expect(networkAttempts).toEqual([peerA, peerD, peerB]);
    expect(curatorResolutions).toBe(3);

    await internals.recoverVmReconcileBatch(localCgId, 1n, [target], 100, () => true);
    expect(networkAttempts).toEqual([peerA, peerD, peerB, peerC]);
    expect(curatorResolutions).toBe(4);
    const slotKey = (internals as any).vmReconcileRotationPolicy.slotKey(target);
    expect((internals as any).vmReconcileRotationPolicy.inspection.get(slotKey)).toMatchObject({
      phase: 'backoff', backoffKind: 'clean-absence', failures: 1,
    });

    await internals.recoverVmReconcileBatch(localCgId, 1n, [target], 100, () => true);
    expect(networkAttempts).toEqual([peerA, peerD, peerB, peerC]);
    expect(curatorResolutions).toBe(4);
  });

  it('continues exact recovery past the per-pass peer cap to a later connected holder', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmLaterConnectedHolder', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const peers = [
      '12D3KooWLaterConnectedA',
      '12D3KooWLaterConnectedB',
      '12D3KooWLaterConnectedC',
      '12D3KooWLaterConnectedHolder',
    ];
    const holderPeerId = peers[3]!;
    const localCgId = '0x0000000000000000000000000000000000000001/later-holder';
    const connected = peers.map((peerId) => ({ toString: () => peerId }));
    (internals as any).node = {
      peerId: '12D3KooWLaterConnectedLocal',
      libp2p: { getConnections: () => connected.map((remotePeer) => ({ remotePeer })) },
    };
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [], curatorIsLocal: true, legacyTripleResolved: false, lookupFailed: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = (ordered: Array<{ toString(): string }>) => ordered;
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    const attempts: string[] = [];
    let lastPeerId: string | undefined;
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (peerId: string) => {
      attempts.push(peerId);
      lastPeerId = peerId;
      const found = peerId === holderPeerId;
      return {
        result: {
          fetchedDataTriples: found ? 1 : 0,
          fetchedMetaTriples: found ? 8 : 0,
          insertedTriples: found ? 9 : 0,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: found ? 'found' : 'clean-absent',
      };
    });
    const target = vmRecoveryTarget(localCgId, 0, 'later-holder');
    (internals as any).reconcileChainOrdinal = async () => (
      lastPeerId === holderPeerId
        ? { status: 'reconciled', blockNumber: 100 }
        : { status: 'pending', recovery: target }
    );

    let result;
    for (let pass = 0; pass < peers.length; pass += 1) {
      result = await internals.recoverVmReconcileBatch(
        localCgId, 1n, [target], 100, () => true,
      );
      (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    }

    expect(attempts).toEqual(peers);
    expect(result?.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
  });

  it('ranks a resolved structural curator ahead of an ordinary capped roster', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmResolvedCuratorRoster', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const peers = [
      '12D3KooWResolvedCuratorA',
      '12D3KooWResolvedCuratorB',
      '12D3KooWResolvedCuratorC',
      '12D3KooWResolvedCuratorD',
    ];
    const curatorPeerId = peers[3]!;
    const localCgId = '0x0000000000000000000000000000000000000001/resolved-curator';
    const connected = peers.map((peerId) => ({ toString: () => peerId }));
    (internals as any).node = {
      peerId: '12D3KooWResolvedCuratorLocal',
      libp2p: { getConnections: () => connected.map((remotePeer) => ({ remotePeer })) },
    };
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [curatorPeerId], curatorIsLocal: false, legacyTripleResolved: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = (ordered: Array<{ toString(): string }>) => ordered;
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    const attempts: string[] = [];
    let lastPeerId: string | undefined;
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (peerId: string) => {
      attempts.push(peerId);
      lastPeerId = peerId;
      return {
        result: {
          fetchedDataTriples: peerId === curatorPeerId ? 1 : 0,
          fetchedMetaTriples: peerId === curatorPeerId ? 8 : 0,
          insertedTriples: peerId === curatorPeerId ? 9 : 0,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: peerId === curatorPeerId ? 'found' : 'clean-absent',
      };
    });
    const target = vmRecoveryTarget(localCgId, 0, '80');
    (internals as any).reconcileChainOrdinal = async () => (
      lastPeerId === curatorPeerId
        ? { status: 'reconciled', blockNumber: 100 }
        : { status: 'pending', recovery: target }
    );

    const result = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );

    expect(attempts).toEqual([curatorPeerId]);
    expect(result.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
  });

  it('completion-anchors the per-CG retry damper after a legacy incomplete rotation', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmPartialCycleExpiry', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const peerA = '12D3KooWPartialCyclePeerA';
    const peerB = '12D3KooWPartialCyclePeerB';
    const localCgId = '0x0000000000000000000000000000000000000001/partial-cycle';
    const connected = [peerA, peerB].map((peerId) => ({ toString: () => peerId }));
    (internals as any).node = {
      peerId: '12D3KooWPartialCycleLocal',
      libp2p: { getConnections: () => connected.map((remotePeer) => ({ remotePeer })) },
    };
    (internals as any).preferredSyncPeers.set(localCgId, peerA);
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [peerA], curatorIsLocal: false, legacyTripleResolved: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    let now = 100;
    (internals as any).vmReconcileRotationNow = () => now;
    const networkAttempts: string[] = [];
    let peerAFetches = 0;
    let lastDisposition: 'found' | 'clean-absent' | 'incomplete' = 'incomplete';
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (peerId: string) => {
      networkAttempts.push(peerId);
      if (peerId === peerA) peerAFetches += 1;
      lastDisposition = peerId === peerA && peerAFetches > 1
        ? 'found'
        : peerId === peerA
          ? 'clean-absent'
          : 'incomplete';
      return {
        result: {
          fetchedDataTriples: lastDisposition === 'found'
            ? 1
            : lastDisposition === 'incomplete'
              ? 50_000
              : 0,
          fetchedMetaTriples: lastDisposition === 'found' ? 8 : 0,
          insertedTriples: lastDisposition === 'found' ? 9 : 0,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: lastDisposition,
      };
    });
    const target = vmRecoveryTarget(localCgId, 0, '74');
    (internals as any).reconcileChainOrdinal = async () => (
      lastDisposition === 'found'
        ? { status: 'reconciled', blockNumber: 100 }
        : { status: 'pending', recovery: target }
    );

    await internals.recoverVmReconcileBatch(localCgId, 1n, [target], 100, () => true);
    (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    await internals.recoverVmReconcileBatch(localCgId, 1n, [target], 100, () => true);

    const slotKey = (internals as any).vmReconcileRotationPolicy.slotKey(target);
    expect(networkAttempts).toEqual([peerA, peerB]);
    const incompleteBackoff = (internals as any).vmReconcileRotationPolicy.inspection.get(slotKey);
    expect(incompleteBackoff).toMatchObject({
      phase: 'backoff', backoffKind: 'incomplete-cycle', failures: 1,
    });
    expect((internals as any).vmReconcileFetchCooldowns.has(localCgId)).toBe(true);

    const damped = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );
    expect(networkAttempts).toEqual([peerA, peerB]);
    expect(damped.cooldownOnly).toBe(false);

    now = incompleteBackoff.nextRetryAt + 1;
    (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    const recovered = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );

    expect(networkAttempts).toEqual([peerA, peerB, peerA]);
    expect(recovered.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
    expect((internals as any).vmReconcileRotationPolicy.inspection.has(slotKey)).toBe(false);
  });

  it('defers cap overflow until an expired slot can be replaced without retry churn', async () => {
    const capDescriptor = Object.getOwnPropertyDescriptor(
      DKGAgentBase,
      'VM_RECONCILE_CACHE_MAX_ENTRIES',
    )!;
    Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_CACHE_MAX_ENTRIES', {
      ...capDescriptor,
      value: 1,
    });
    try {
      const chain = new MockChainAdapter();
      agent = await DKGAgent.create({ name: 'ExactVmStableRotationCapacity', chainAdapter: chain });
      const internals = agent as unknown as AgentInternals;
      const peerA = '12D3KooWStableCapacityPeerA';
      const peerB = '12D3KooWStableCapacityPeerB';
      const localCgId = '0x0000000000000000000000000000000000000001/stable-capacity';
      const connected = [peerA, peerB].map((peerId) => ({ toString: () => peerId }));
      (internals as any).node = {
        peerId: '12D3KooWStableCapacityLocal',
        libp2p: { getConnections: () => connected.map((remotePeer) => ({ remotePeer })) },
      };
      (internals as any).preferredSyncPeers.set(localCgId, peerA);
      let curatorResolutions = 0;
      (internals as any).resolveCuratorPeerIdsForCg = async () => {
        curatorResolutions += 1;
        return { peerIds: [peerA], curatorIsLocal: false, legacyTripleResolved: false };
      };
      (internals as any).ensurePeerConnected = async () => undefined;
      (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
      (internals as any).waitForSyncProtocol = async () => true;
      (internals as any).ensurePeerAdmittedForRecovery = async () => true;
      const attemptsByUal = new Map<string, string[]>();
      (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (
        peerId: string,
        _cgId: string,
        requestedUals: string[],
      ) => {
        const ual = requestedUals[0]!;
        const attempts = attemptsByUal.get(ual) ?? [];
        attempts.push(peerId);
        attemptsByUal.set(ual, attempts);
        return {
          result: {
            fetchedDataTriples: 0, fetchedMetaTriples: 0, insertedTriples: 0,
            failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
          },
          disposition: 'clean-absent',
        };
      });
      const first = vmRecoveryTarget(localCgId, 0, '78');
      const overflow = vmRecoveryTarget(localCgId, 1, '79');
      const secondOverflow = vmRecoveryTarget(localCgId, 2, '80');
      const targets = [first, overflow, secondOverflow];
      const byOrdinal = new Map(targets.map((target) => [target.ordinal, target]));
      (internals as any).reconcileChainOrdinal = async (
        _lcg: string,
        _ocg: bigint,
        ordinal: number,
      ) => ({ status: 'pending', recovery: byOrdinal.get(ordinal)! });
      const rotationState = (internals as any).vmReconcileRotationPolicy.inspection as Map<
        string,
        { phase: string; cleanAbsentPeerIds: Set<string> }
      >;
      const firstKey = (internals as any).vmReconcileRotationPolicy.slotKey(first);
      const overflowKey = (internals as any).vmReconcileRotationPolicy.slotKey(overflow);
      const secondOverflowKey = (internals as any).vmReconcileRotationPolicy.slotKey(secondOverflow);

      await internals.recoverVmReconcileBatch(
        localCgId, 1n, targets, 100, () => true,
      );
      expect(rotationState.size).toBe(1);
      expect(rotationState.get(firstKey)).toMatchObject({ phase: 'collecting' });
      expect([...rotationState.get(firstKey)!.cleanAbsentPeerIds]).toEqual([peerA]);
      expect(attemptsByUal.get(first.ual)).toEqual([peerA]);
      expect(attemptsByUal.get(overflow.ual)).toBeUndefined();
      expect(attemptsByUal.get(secondOverflow.ual)).toBeUndefined();

      (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
      await internals.recoverVmReconcileBatch(
        localCgId, 1n, targets, 100, () => true,
      );
      expect(rotationState.size).toBe(1);
      expect(rotationState.get(firstKey)).toMatchObject({ phase: 'backoff' });
      expect(attemptsByUal.get(first.ual)).toEqual([peerA, peerB]);
      expect(attemptsByUal.get(overflow.ual)).toBeUndefined();

      // A batch containing only an unowned target can be rejected from the
      // live capacity state without paying curator discovery or transport.
      const resolutionsBeforeCapacityDeferral = curatorResolutions;
      (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
      await internals.recoverVmReconcileBatch(
        localCgId, 1n, [overflow], 100, () => true,
      );
      expect(curatorResolutions).toBe(resolutionsBeforeCapacityDeferral);
      expect(attemptsByUal.get(overflow.ual)).toBeUndefined();

      // An unexpired backoff remains installed and the overflow target performs
      // no evidence-free exact request.
      (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
      await internals.recoverVmReconcileBatch(
        localCgId, 1n, targets, 100, () => true,
      );
      expect(rotationState.size).toBe(1);
      expect(rotationState.get(firstKey)).toMatchObject({ phase: 'backoff' });
      expect(rotationState.has(overflowKey)).toBe(false);
      expect(attemptsByUal.get(first.ual)).toEqual([peerA, peerB]);
      expect(attemptsByUal.get(overflow.ual)).toBeUndefined();

      const firstBackoff = rotationState.get(firstKey) as any;
      (internals as any).vmReconcileRotationNow = () => firstBackoff.nextRetryAt + 1;
      (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
      await internals.recoverVmReconcileBatch(
        localCgId, 1n, targets, 100, () => true,
      );
      expect(rotationState.size).toBe(1);
      expect(rotationState.has(firstKey)).toBe(false);
      expect(rotationState.get(overflowKey)).toMatchObject({ phase: 'collecting' });
      expect(attemptsByUal.get(overflow.ual)).toEqual([peerA]);

      // Complete B's roster, expire it, and prove the third stable-order waiter
      // receives the next slot instead of A/B alternating forever.
      (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
      await internals.recoverVmReconcileBatch(
        localCgId, 1n, targets, 100, () => true,
      );
      const overflowBackoff = rotationState.get(overflowKey) as any;
      expect(overflowBackoff).toMatchObject({ phase: 'backoff' });
      expect(attemptsByUal.get(overflow.ual)).toEqual([peerA, peerB]);

      (internals as any).vmReconcileRotationNow = () => overflowBackoff.nextRetryAt + 1;
      (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
      await internals.recoverVmReconcileBatch(
        localCgId, 1n, targets, 100, () => true,
      );
      expect(rotationState.size).toBe(1);
      expect(rotationState.has(overflowKey)).toBe(false);
      expect(rotationState.get(secondOverflowKey)).toMatchObject({ phase: 'collecting' });
      expect(attemptsByUal.get(secondOverflow.ual)).toEqual([peerA]);
    } finally {
      Object.defineProperty(
        DKGAgentBase,
        'VM_RECONCILE_CACHE_MAX_ENTRIES',
        capDescriptor,
      );
    }
  });

  it('reserves a live rotation slot for an unrelated CG at the node-wide cache cap', async () => {
    const capDescriptor = Object.getOwnPropertyDescriptor(
      DKGAgentBase,
      'VM_RECONCILE_CACHE_MAX_ENTRIES',
    )!;
    Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_CACHE_MAX_ENTRIES', {
      ...capDescriptor,
      value: 3,
    });
    try {
      const chain = new MockChainAdapter();
      agent = await DKGAgent.create({ name: 'ExactVmCrossCgCapacity', chainAdapter: chain });
      stubNode(agent);
      const internals = agent as unknown as AgentInternals;
      const peer = '12D3KooWCrossCgCapacityPeer';
      const dominantCg = '0x0000000000000000000000000000000000000001/dominant-capacity';
      const waitingCg = '0x0000000000000000000000000000000000000002/waiting-capacity';
      const dominantTargets = [0, 1, 2]
        .map((ordinal) => vmRecoveryTarget(dominantCg, ordinal, `dominant-${ordinal}`));
      for (const target of dominantTargets) {
        expect((internals as any).vmReconcileRotationPolicy.prepare(
          target,
          [peer],
        ).suppressed).toBe(false);
      }
      const state = (internals as any).vmReconcileRotationPolicy.inspection as Map<
        string,
        { localCgId: string }
      >;
      expect(state.size).toBe(3);
      expect([...state.values()].filter((record) => record.localCgId === dominantCg)).toHaveLength(3);

      const waiting = vmRecoveryTarget(waitingCg, 0, 'waiting');
      const admitted = (internals as any).vmReconcileRotationPolicy.prepare(
        waiting,
        [peer],
      );

      expect(admitted.suppressed).toBe(false);
      expect(admitted.record?.localCgId).toBe(waitingCg);
      expect(state.size).toBe(3);
      expect([...state.values()].filter((record) => record.localCgId === dominantCg)).toHaveLength(2);
      expect([...state.values()].filter((record) => record.localCgId === waitingCg)).toHaveLength(1);
    } finally {
      Object.defineProperty(
        DKGAgentBase,
        'VM_RECONCILE_CACHE_MAX_ENTRIES',
        capDescriptor,
      );
    }
  });

  it('does not evict a cross-CG donor when recovery exits before requester installation', async () => {
    const capDescriptor = Object.getOwnPropertyDescriptor(
      DKGAgentBase,
      'VM_RECONCILE_CACHE_MAX_ENTRIES',
    )!;
    Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_CACHE_MAX_ENTRIES', {
      ...capDescriptor,
      value: 3,
    });
    try {
      const chain = new MockChainAdapter();
      agent = await DKGAgent.create({ name: 'ExactVmDonationRollback', chainAdapter: chain });
      stubNode(agent);
      const internals = agent as unknown as AgentInternals;
      const peer = '12D3KooWDonationRollbackPeer';
      const dominantCg = '0x0000000000000000000000000000000000000001/donation-owner';
      const waitingCg = '0x0000000000000000000000000000000000000002/donation-waiter';
      (internals as any).vmReconcileRotationNow = () => 100;
      for (let ordinal = 0; ordinal < 3; ordinal += 1) {
        const target = vmRecoveryTarget(dominantCg, ordinal, `donor-${ordinal}`);
        expect((internals as any).vmReconcileRotationPolicy.prepare(
          target,
          [peer],
        ).record).toBeDefined();
      }
      const state = (internals as any).vmReconcileRotationPolicy.inspection as Map<string, unknown>;
      const before = [...state.entries()];
      (internals as any).vmReconcileCuratorPeersByCg.set(waitingCg, [peer]);
      let current = true;
      (internals as any).resolveCuratorPeerIdsForCg = async () => {
        current = false;
        return {
          peerIds: [peer], curatorIsLocal: false, legacyTripleResolved: false,
        };
      };
      const waiting = vmRecoveryTarget(waitingCg, 0, 'waiting');

      await internals.recoverVmReconcileBatch(
        waitingCg,
        1n,
        [waiting],
        100,
        () => current,
      );

      expect([...state.entries()]).toEqual(before);
      expect(state.has((internals as any).vmReconcileRotationPolicy.slotKey(waiting))).toBe(false);
    } finally {
      Object.defineProperty(
        DKGAgentBase,
        'VM_RECONCILE_CACHE_MAX_ENTRIES',
        capDescriptor,
      );
    }
  });

  it('retains an incomplete-cycle backoff until expiry, then releases its state slot', async () => {
    const capDescriptor = Object.getOwnPropertyDescriptor(
      DKGAgentBase,
      'VM_RECONCILE_CACHE_MAX_ENTRIES',
    )!;
    Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_CACHE_MAX_ENTRIES', {
      ...capDescriptor,
      value: 1,
    });
    try {
      const chain = new MockChainAdapter();
      agent = await DKGAgent.create({ name: 'ExactVmNoProgressCapacity', chainAdapter: chain });
      stubNode(agent);
      const internals = agent as unknown as AgentInternals;
      const peer = '12D3KooWNoProgressCapacityPeer';
      const first = vmRecoveryTarget('no-progress-capacity', 0, 'first');
      const second = vmRecoveryTarget('no-progress-capacity', 1, 'second');
      const firstKey = (internals as any).vmReconcileRotationPolicy.slotKey(first);
      const secondKey = (internals as any).vmReconcileRotationPolicy.slotKey(second);
      let now = 100;
      (internals as any).vmReconcileRotationNow = () => now;
      const firstRecord = (internals as any).vmReconcileRotationPolicy.prepare(
        first, [peer],
      ).record;

      (internals as any).vmReconcileRotationPolicy.settle(
        first, peer, 'incomplete', [peer], firstRecord,
      );
      expect((internals as any).vmReconcileRotationPolicy.inspection.get(firstKey)).toMatchObject({
        phase: 'backoff', backoffKind: 'incomplete-cycle', failures: 1,
      });

      const secondRecord = (internals as any).vmReconcileRotationPolicy.prepare(
        second, [peer],
      ).record;
      expect(secondRecord).toBeUndefined();
      expect((internals as any).vmReconcileRotationPolicy.inspection.has(firstKey)).toBe(true);
      expect((internals as any).vmReconcileRotationPolicy.inspection.has(secondKey)).toBe(false);

      now = (internals as any).vmReconcileRotationPolicy.inspection.get(firstKey).nextRetryAt + 1;
      const admittedAfterExpiry = (internals as any).vmReconcileRotationPolicy.prepare(
        second, [peer],
      ).record;
      expect(admittedAfterExpiry).toBeDefined();
      expect((internals as any).vmReconcileRotationPolicy.inspection.has(firstKey)).toBe(false);
      expect((internals as any).vmReconcileRotationPolicy.inspection.get(secondKey))
        .toBe(admittedAfterExpiry);
    } finally {
      Object.defineProperty(
        DKGAgentBase,
        'VM_RECONCILE_CACHE_MAX_ENTRIES',
        capDescriptor,
      );
    }
  });

  it('evicts an expired collecting rotation when the next slot reaches the state cap', async () => {
    const capDescriptor = Object.getOwnPropertyDescriptor(
      DKGAgentBase,
      'VM_RECONCILE_CACHE_MAX_ENTRIES',
    )!;
    Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_CACHE_MAX_ENTRIES', {
      ...capDescriptor,
      value: 1,
    });
    try {
      const chain = new MockChainAdapter();
      agent = await DKGAgent.create({ name: 'ExactVmExpiredCapacity', chainAdapter: chain });
      stubNode(agent);
      const internals = agent as unknown as AgentInternals;
      const peer = '12D3KooWExpiredCapacityPeer';
      const first = vmRecoveryTarget('expired-capacity', 0, 'first');
      const second = vmRecoveryTarget('expired-capacity', 1, 'second');
      let now = 100;
      (internals as any).vmReconcileRotationNow = () => now;
      const firstKey = (internals as any).vmReconcileRotationPolicy.slotKey(first);
      const secondKey = (internals as any).vmReconcileRotationPolicy.slotKey(second);
      expect((internals as any).vmReconcileRotationPolicy.prepare(
        first, [peer],
      ).record).toBeDefined();

      now += DKGAgent.VM_RECONCILE_NEGATIVE_BACKOFF_MAX_MS + 1;
      const secondRecord = (internals as any).vmReconcileRotationPolicy.prepare(
        second, [peer],
      ).record;
      expect(secondRecord).toBeDefined();
      expect((internals as any).vmReconcileRotationPolicy.inspection.has(firstKey)).toBe(false);
      expect((internals as any).vmReconcileRotationPolicy.inspection.get(secondKey)).toBe(secondRecord);
    } finally {
      Object.defineProperty(
        DKGAgentBase,
        'VM_RECONCILE_CACHE_MAX_ENTRIES',
        capDescriptor,
      );
    }
  });

  it('preserves retained proof across candidate growth and ignores evicted records', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmRotationIdentity', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const target = vmRecoveryTarget('rotation-identity', 0, '72');
    const peerA = '12D3KooWRotationIdentityA';
    const peerB = '12D3KooWRotationIdentityB';
    const peerC = '12D3KooWRotationIdentityC';

    const initial = (internals as any).vmReconcileRotationPolicy.prepare(
      target, [peerA, peerB],
    );
    (internals as any).creditVmReconcileCleanAbsence(
      target, peerA, [peerA, peerB], initial.record,
    );
    expect([...initial.record.cleanAbsentPeerIds]).toEqual([peerA]);

    const grown = (internals as any).vmReconcileRotationPolicy.prepare(
      target, [peerA, peerB, peerC],
    );
    expect(grown.record).toBe(initial.record);
    expect(grown.record.phase).toBe('collecting');
    expect([...grown.record.cleanAbsentPeerIds]).toEqual([peerA]);
    expect([...grown.record.attemptedPeerIds]).toEqual([peerA]);

    const slotKey = (internals as any).vmReconcileRotationPolicy.slotKey(target);
    (internals as any).vmReconcileRotationPolicy.forgetSlot(slotKey);
    (internals as any).creditVmReconcileCleanAbsence(
      target, peerA, [peerA, peerB, peerC], grown.record,
    );
    expect((internals as any).vmReconcileRotationPolicy.inspection.has(slotKey)).toBe(false);

    const rootB = { ...target, merkleRoot: 'root-b' };
    const replacement = (internals as any).vmReconcileRotationPolicy.prepare(
      rootB, [peerA],
    ).record;
    expect(replacement).not.toBe(grown.record);
    const rootAAgain = (internals as any).vmReconcileRotationPolicy.prepare(
      target, [peerA],
    ).record;
    expect(rootAAgain).not.toBe(initial.record);
    expect(rootAAgain).not.toBe(replacement);
    (internals as any).forceClearVmReconcileStateForContextGraph(target.localCgId);
    expect((internals as any).vmReconcileRotationPolicy.inspection.has(slotKey)).toBe(false);
    (internals as any).creditVmReconcileCleanAbsence(
      target, peerA, [peerA], rootAAgain,
    );
    expect((internals as any).vmReconcileRotationPolicy.inspection.has(slotKey)).toBe(false);

    const shutdownRecord = (internals as any).vmReconcileRotationPolicy.prepare(
      target, [peerA],
    ).record;
    (internals as any).workLifetime.close(); (internals as any).closeVmReconcileRotationState();
    (internals as any).creditVmReconcileCleanAbsence(
      target, peerA, [peerA], shutdownRecord,
    );
    expect((internals as any).vmReconcileRotationPolicy.inspection.size).toBe(0);
  });



  it('closes exact-recovery rotation state through the public stop path', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmRotationPublicStop', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const target = vmRecoveryTarget('rotation-public-stop', 0, 'stop');
    const peer = '12D3KooWRotationPublicStop';
    (internals as any).started = true;
    (internals as any).node = {
      peerId: '12D3KooWRotationPublicStopLocal',
      libp2p: { getPeers: () => [] },
      stop: vi.fn(async () => undefined),
    };
    (internals as any).messenger = { stopOutboxDrain: vi.fn(async () => undefined) };
    const record = (internals as any).vmReconcileRotationPolicy.prepare(
      target, [peer],
    ).record;
    expect((internals as any).vmReconcileRotationPolicy.inspection.size).toBe(1);

    await agent.stop();

    expect((internals as any).vmReconcileRotationClosed).toBe(true);
    expect((internals as any).vmReconcileRotationPolicy.inspection.size).toBe(0);
    (internals as any).vmReconcileRotationPolicy.settle(
      target, peer, 'clean-absent', [peer], record,
    );
    expect((internals as any).vmReconcileRotationPolicy.inspection.size).toBe(0);
    agent = null;
  });





  it('preserves active backoff across an empty socket view but drops partial evidence', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmEmptyRoster', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const peer = '12D3KooWEmptyRosterPeer';
    const otherPeer = '12D3KooWEmptyRosterOther';
    const localCgId = '0x0000000000000000000000000000000000000001/empty-roster';
    (internals as any).node = {
      peerId: '12D3KooWEmptyRosterLocal',
      libp2p: { getConnections: () => [] },
    };
    let now = 100;
    (internals as any).vmReconcileRotationNow = () => now;

    const partialTarget = vmRecoveryTarget(localCgId, 0, 'partial-empty');
    const partial = (internals as any).vmReconcileRotationPolicy.prepare(
      partialTarget, [peer, otherPeer],
    ).record;
    (internals as any).vmReconcileRotationPolicy.settle(
      partialTarget, peer, 'incomplete', [peer, otherPeer], partial,
    );
    expect([...partial.attemptedPeerIds]).toEqual([peer]);
    const partialKey = (internals as any).vmReconcileRotationPolicy.slotKey(partialTarget);
    const emptyPartial = (internals as any).vmReconcileRotationPolicy.prepare(
      partialTarget, [],
    );
    expect(emptyPartial.suppressed).toBe(false);
    expect((internals as any).vmReconcileRotationPolicy.inspection.has(partialKey)).toBe(false);
    const rejoinedPartial = (internals as any).vmReconcileRotationPolicy.prepare(
      partialTarget, [peer],
    ).record;
    expect([...rejoinedPartial.attemptedPeerIds]).toEqual([]);
    expect([...rejoinedPartial.cleanAbsentPeerIds]).toEqual([]);

    const backoffTarget = vmRecoveryTarget(localCgId, 1, 'backoff-empty');
    const backoff = (internals as any).vmReconcileRotationPolicy.prepare(
      backoffTarget, [peer],
    ).record;
    (internals as any).vmReconcileRotationPolicy.settle(
      backoffTarget, peer, 'clean-absent', [peer], backoff,
    );
    expect(backoff.phase).toBe('backoff');
    now += 1;

    const resolveCurators = vi.fn();
    (internals as any).resolveCuratorPeerIdsForCg = resolveCurators;
    const fetch = vi.fn();
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = fetch;
    const result = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [backoffTarget], 100, () => true,
    );
    expect(result.attemptedOrdinals).toEqual([]);
    expect(resolveCurators).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect((internals as any).vmReconcileRotationPolicy.inspection.get(
      (internals as any).vmReconcileRotationPolicy.slotKey(backoffTarget),
    )).toBe(backoff);
  });





  it('does not persist incomplete-cycle suppression when curator discovery is unconfirmed', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmUnconfirmedIncompleteBackoff', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const localCgId = '0x0000000000000000000000000000000000000001/unconfirmed-incomplete';
    const peer = '12D3KooWUnconfirmedIncomplete';
    const connectedPeer = { toString: () => peer };
    (internals as any).node = {
      peerId: '12D3KooWUnconfirmedIncompleteLocal',
      libp2p: { getConnections: () => [{ remotePeer: connectedPeer }] },
    };
    (internals as any).preferredSyncPeers.set(localCgId, peer);
    let curatorResolutions = 0;
    (internals as any).resolveCuratorPeerIdsForCg = async () => {
      curatorResolutions += 1;
      return {
        peerIds: [], curatorIsLocal: false, legacyTripleResolved: false, lookupFailed: true,
      };
    };
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = () => [connectedPeer];
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    let fetches = 0;
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async () => {
      fetches += 1;
      return {
        result: {
          fetchedDataTriples: 50_000, fetchedMetaTriples: 0, insertedTriples: 0,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: 'incomplete',
      };
    });
    const target = vmRecoveryTarget(localCgId, 0, 'unconfirmed-incomplete');
    (internals as any).reconcileChainOrdinal = async () => ({ status: 'pending', recovery: target });

    await internals.recoverVmReconcileBatch(localCgId, 1n, [target], 100, () => true);
    const slotKey = (internals as any).vmReconcileRotationPolicy.slotKey(target);
    expect((internals as any).vmReconcileRotationPolicy.inspection.get(slotKey)).toMatchObject({
      phase: 'collecting', curatorRosterConfirmed: false,
    });
    (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    const suppressed = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );

    expect(suppressed.attemptedOrdinals).toEqual([]);
    expect(curatorResolutions).toBe(2);
    expect(fetches).toBe(1);
  });

  it('retries curator discovery after an unconfirmed clean-absence cycle', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmCuratorDiscoveryRetry', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const localCgId = '0x0000000000000000000000000000000000000001/curator-retry';
    const ordinaryPeer = '12D3KooWCuratorRetryOrdinary';
    const curatorPeer = '12D3KooWCuratorRetryAuthoritative';
    const connectedById = new Map([
      [ordinaryPeer, { toString: () => ordinaryPeer }],
    ]);
    (internals as any).node = {
      peerId: '12D3KooWCuratorRetryLocal',
      libp2p: {
        getConnections: () => [...connectedById.values()]
          .map((remotePeer) => ({ remotePeer })),
      },
    };
    const resolveCurators = vi.fn()
      .mockResolvedValueOnce({
        peerIds: [], curatorIsLocal: false, legacyTripleResolved: false, lookupFailed: true,
      })
      .mockResolvedValueOnce({
        peerIds: [curatorPeer], curatorIsLocal: false,
        legacyTripleResolved: false, lookupFailed: false,
      });
    (internals as any).resolveCuratorPeerIdsForCg = resolveCurators;
    (internals as any).ensurePeerConnected = async (peerId: string) => {
      connectedById.set(peerId, { toString: () => peerId });
    };
    (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    const fetches: string[] = [];
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (peerId: string) => {
      fetches.push(peerId);
      const found = peerId === curatorPeer;
      return {
        result: {
          fetchedDataTriples: found ? 1 : 0,
          fetchedMetaTriples: found ? 8 : 0,
          insertedTriples: found ? 9 : 0,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: found ? 'found' : 'clean-absent',
      };
    });
    (internals as any).reconcileChainOrdinal = vi.fn()
      .mockResolvedValueOnce({ status: 'pending' })
      .mockResolvedValue({ status: 'reconciled', blockNumber: 100 });
    const target = vmRecoveryTarget(localCgId, 0, 'curator-retry');

    const first = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );
    expect(first.outcomes.get(0)).toEqual({ status: 'pending' });
    expect(fetches).toEqual([ordinaryPeer]);
    (internals as any).vmReconcileFetchCooldowns.delete(localCgId);

    const second = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );
    expect(resolveCurators).toHaveBeenCalledTimes(2);
    expect(fetches).toEqual([ordinaryPeer, curatorPeer]);
    expect(second.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
  });

  it('ignores stale exact-recovery targets before creating state or fetching', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmStaleTarget', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const fetch = vi.fn();
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = fetch;
    const staleLocal = vmRecoveryTarget('other-context-graph', 0, '82');
    const staleOnChain = {
      ...vmRecoveryTarget('current-context-graph', 1, '83'),
      onChainCgId: '2',
    };

    const result = await internals.recoverVmReconcileBatch(
      'current-context-graph', 1n, [staleLocal, staleOnChain], 100, () => true,
    );

    expect(result.attemptedOrdinals).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
    expect((internals as any).vmReconcileRotationPolicy.inspection.size).toBe(0);
  });

  it.each(['unsubscribe', 'rebind'])('does not recreate state after %s during curator resolution', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmResolutionInvalidation', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const localCgId = '0x0000000000000000000000000000000000000001/resolution-invalidation';
    const peer = '12D3KooWResolutionInvalidationPeer';
    const connectedPeer = { toString: () => peer };
    (internals as any).node = {
      peerId: '12D3KooWResolutionInvalidationLocal',
      libp2p: { getConnections: () => [{ remotePeer: connectedPeer }] },
    };
    let releaseResolution!: () => void;
    let markResolutionStarted!: () => void;
    const resolutionStarted = new Promise<void>((resolve) => { markResolutionStarted = resolve; });
    const resolutionRelease = new Promise<void>((resolve) => { releaseResolution = resolve; });
    (internals as any).resolveCuratorPeerIdsForCg = async () => {
      markResolutionStarted();
      await resolutionRelease;
      return { peerIds: [peer], curatorIsLocal: false, legacyTripleResolved: false };
    };
    const connect = recorder(async () => undefined);
    const fetch = recorder(async () => undefined);
    (internals as any).ensurePeerConnected = connect;
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = fetch;
    let current = true;
    const target = vmRecoveryTarget(localCgId, 0, 'resolution-invalidation');
    const recovery = internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => current,
    );
    await resolutionStarted;
    current = false;
    (internals as any).forceClearVmReconcileStateForContextGraph(localCgId);
    releaseResolution();

    await expect(recovery).resolves.toMatchObject({ attemptedOrdinals: [] });
    expect(connect.calls).toEqual([]);
    expect(fetch.calls).toEqual([]);
    expect((internals as any).vmReconcileCuratorPeersByCg.has(localCgId)).toBe(false);
    expect((internals as any).vmReconcileRotationPolicy.inspection.size).toBe(0);
  });

  it('does not recreate state after shutdown during fallback resolution', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmFallbackShutdown', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const localCgId = '0x0000000000000000000000000000000000000001/fallback-shutdown';
    const peer = '12D3KooWFallbackShutdownPeer';
    const connectedPeer = { toString: () => peer };
    (internals as any).node = {
      peerId: '12D3KooWFallbackShutdownLocal',
      libp2p: { getConnections: () => [{ remotePeer: connectedPeer }] },
    };
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [], curatorIsLocal: false, legacyTripleResolved: false,
    });
    let releaseFallback!: () => void;
    let markFallbackStarted!: () => void;
    const fallbackStarted = new Promise<void>((resolve) => { markFallbackStarted = resolve; });
    const fallbackRelease = new Promise<void>((resolve) => { releaseFallback = resolve; });
    (internals as any).resolvePreferredSyncPeerId = async () => {
      markFallbackStarted();
      await fallbackRelease;
      return peer;
    };
    const connect = recorder(async () => undefined);
    (internals as any).ensurePeerConnected = connect;
    const recovery = internals.recoverVmReconcileBatch(
      localCgId, 1n, [vmRecoveryTarget(localCgId, 0, 'fallback-shutdown')], 100, () => true,
    );
    await fallbackStarted;
    (internals as any).workLifetime.close(); (internals as any).closeVmReconcileRotationState();
    releaseFallback();

    await expect(recovery).resolves.toMatchObject({ attemptedOrdinals: [] });
    expect(connect.calls).toEqual([]);
    expect((internals as any).vmReconcileCuratorPeersByCg.size).toBe(0);
    expect((internals as any).vmReconcileRotationPolicy.inspection.size).toBe(0);
  });

  it('keeps a pre-stop exact recovery stale after rotation state reopens', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmRestartGeneration', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const localCgId = '0x0000000000000000000000000000000000000001/restart-generation';
    const peer = '12D3KooWRestartGenerationPeer';
    const connectedPeer = { toString: () => peer };
    (internals as any).node = {
      peerId: '12D3KooWRestartGenerationLocal',
      libp2p: { getConnections: () => [{ remotePeer: connectedPeer }] },
    };
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [], curatorIsLocal: false, legacyTripleResolved: false,
    });
    let releaseFallback!: () => void;
    let markFallbackStarted!: () => void;
    const fallbackStarted = new Promise<void>((resolve) => { markFallbackStarted = resolve; });
    const fallbackRelease = new Promise<void>((resolve) => { releaseFallback = resolve; });
    (internals as any).resolvePreferredSyncPeerId = async () => {
      markFallbackStarted();
      await fallbackRelease;
      return peer;
    };
    const connect = recorder(async () => undefined);
    const fetch = recorder(async () => undefined);
    (internals as any).ensurePeerConnected = connect;
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = fetch;

    const recovery = internals.recoverVmReconcileBatch(
      localCgId, 1n, [vmRecoveryTarget(localCgId, 0, 'restart-generation')], 100, () => true,
    );
    await fallbackStarted;
    const priorGeneration = (internals as any).workLifetime.generation;
    (internals as any).workLifetime.close(); (internals as any).closeVmReconcileRotationState();
    (internals as any).workLifetime.open(); (internals as any).openVmReconcileRotationState();
    expect((internals as any).vmReconcileRotationClosed).toBe(false);
    expect((internals as any).workLifetime.generation).toBe(priorGeneration + 1);
    releaseFallback();

    await expect(recovery).resolves.toMatchObject({ attemptedOrdinals: [] });
    expect(connect.calls).toEqual([]);
    expect(fetch.calls).toEqual([]);
    expect((internals as any).vmReconcileCuratorPeersByCg.size).toBe(0);
    expect((internals as any).vmReconcileRotationPolicy.inspection.size).toBe(0);
  });

  it('does not recreate state after a rebind while dialing the curator', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmDialInvalidation', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const localCgId = '0x0000000000000000000000000000000000000001/dial-invalidation';
    const peer = '12D3KooWDialInvalidationPeer';
    (internals as any).node = {
      peerId: '12D3KooWDialInvalidationLocal',
      libp2p: { getConnections: () => [] },
    };
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [peer], curatorIsLocal: false, legacyTripleResolved: false,
    });
    let releaseDial!: () => void;
    let markDialStarted!: () => void;
    const dialStarted = new Promise<void>((resolve) => { markDialStarted = resolve; });
    const dialRelease = new Promise<void>((resolve) => { releaseDial = resolve; });
    (internals as any).ensurePeerConnected = async () => {
      markDialStarted();
      await dialRelease;
    };
    const fetch = recorder(async () => undefined);
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = fetch;
    let current = true;
    const recovery = internals.recoverVmReconcileBatch(
      localCgId, 1n, [vmRecoveryTarget(localCgId, 0, 'dial-invalidation')], 100, () => current,
    );
    await dialStarted;
    current = false;
    (internals as any).forceClearVmReconcileStateForContextGraph(localCgId);
    releaseDial();

    await expect(recovery).resolves.toMatchObject({ attemptedOrdinals: [] });
    expect(fetch.calls).toEqual([]);
    expect((internals as any).vmReconcileCuratorPeersByCg.has(localCgId)).toBe(false);
    expect((internals as any).vmReconcileRotationPolicy.inspection.size).toBe(0);
  });

  it.each(['protocol', 'admission'] as const)(
    'does not start stale transport after invalidation during the %s wait',
    async (stage) => {
      const chain = new MockChainAdapter();
      agent = await DKGAgent.create({ name: 'ExactVmBoundaryInvalidation', chainAdapter: chain });
      const internals = agent as unknown as AgentInternals;
      const localCgId = `0x0000000000000000000000000000000000000001/${stage}-invalidation`;
      const peer = `12D3KooW${stage}InvalidationPeer`;
      const connectedPeer = { toString: () => peer };
      (internals as any).node = {
        peerId: '12D3KooWBoundaryInvalidationLocal',
        libp2p: { getConnections: () => [{ remotePeer: connectedPeer }] },
      };
      (internals as any).resolveCuratorPeerIdsForCg = async () => ({
        peerIds: [peer], curatorIsLocal: false, legacyTripleResolved: false,
      });
      (internals as any).ensurePeerConnected = async () => undefined;
      (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
      let releaseBoundary!: () => void;
      let markBoundaryStarted!: () => void;
      const boundaryStarted = new Promise<void>((resolve) => { markBoundaryStarted = resolve; });
      const boundaryRelease = new Promise<void>((resolve) => { releaseBoundary = resolve; });
      (internals as any).waitForSyncProtocol = async () => {
        if (stage === 'protocol') {
          markBoundaryStarted();
          await boundaryRelease;
        }
        return true;
      };
      (internals as any).ensurePeerAdmittedForRecovery = async () => {
        if (stage === 'admission') {
          markBoundaryStarted();
          await boundaryRelease;
        }
        return true;
      };
      const fetch = vi.fn();
      (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = fetch;
      let current = true;
      const target = vmRecoveryTarget(localCgId, 0, `${stage}-invalidation`);
      const recovery = internals.recoverVmReconcileBatch(
        localCgId, 1n, [target], 100, () => current,
      );
      await boundaryStarted;
      current = false;
      releaseBoundary();

      await expect(recovery).resolves.toMatchObject({ attemptedOrdinals: [] });
      expect(fetch).not.toHaveBeenCalled();
      expect((internals as any).vmReconcileFetchCooldowns.has(localCgId)).toBe(false);
    },
  );

  it('does not restore cooldown after invalidation during exact transport', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmTransportInvalidation', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const localCgId = '0x0000000000000000000000000000000000000001/transport-invalidation';
    const peer = '12D3KooWTransportInvalidationPeer';
    const connectedPeer = { toString: () => peer };
    (internals as any).node = {
      peerId: '12D3KooWTransportInvalidationLocal',
      libp2p: { getConnections: () => [{ remotePeer: connectedPeer }] },
    };
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [peer], curatorIsLocal: false, legacyTripleResolved: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    let releaseFetch!: () => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => { markFetchStarted = resolve; });
    const fetchRelease = new Promise<void>((resolve) => { releaseFetch = resolve; });
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async () => {
      markFetchStarted();
      await fetchRelease;
      return {
        result: {
          fetchedDataTriples: 0, fetchedMetaTriples: 0, insertedTriples: 0,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: 'clean-absent',
      };
    });
    const reconcile = vi.fn();
    (internals as any).reconcileChainOrdinal = reconcile;
    let current = true;
    const target = vmRecoveryTarget(localCgId, 0, 'transport-invalidation');
    const recovery = internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => current,
    );
    await fetchStarted;
    current = false;
    releaseFetch();

    await expect(recovery).resolves.toMatchObject({ attemptedOrdinals: [] });
    expect(reconcile).not.toHaveBeenCalled();
    expect((internals as any).vmReconcileFetchCooldowns.has(localCgId)).toBe(false);
  });

  it('does not resurrect a rotation record evicted while the exact request is pending', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmLateEviction', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const peer = '12D3KooWLateEvictionPeer';
    const localCgId = '0x0000000000000000000000000000000000000001/late-eviction';
    const connectedPeer = { toString: () => peer };
    (internals as any).node = {
      peerId: '12D3KooWLateEvictionLocal',
      libp2p: { getConnections: () => [{ remotePeer: connectedPeer }] },
    };
    (internals as any).preferredSyncPeers.set(localCgId, peer);
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [peer], curatorIsLocal: false, legacyTripleResolved: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = () => [connectedPeer];
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    let releaseFetch!: () => void;
    let markFetchStarted!: () => void;
    const fetchStarted = new Promise<void>((resolve) => { markFetchStarted = resolve; });
    const fetchRelease = new Promise<void>((resolve) => { releaseFetch = resolve; });
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async () => {
      markFetchStarted();
      await fetchRelease;
      return {
        result: {
          fetchedDataTriples: 0, fetchedMetaTriples: 0, insertedTriples: 0,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: 'clean-absent',
      };
    });
    const target = vmRecoveryTarget(localCgId, 0, '73');
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'pending', recovery: target,
    });

    const recovery = internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );
    await fetchStarted;
    const slotKey = (internals as any).vmReconcileRotationPolicy.slotKey(target);
    expect((internals as any).vmReconcileRotationPolicy.inspection.has(slotKey)).toBe(true);
    (internals as any).vmReconcileRotationPolicy.forgetSlot(slotKey);
    releaseFetch();
    await recovery;

    expect((internals as any).vmReconcileRotationPolicy.inspection.has(slotKey)).toBe(false);
  });

  it('clears the fetch cooldown after a productive exact batch so the next slice proceeds', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmBatchProductive', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const peer = '12D3KooWExactProductivePeer';
    const localCgId = '0x0000000000000000000000000000000000000001/exact-productive';
    const connected = [{ toString: () => peer }];
    (internals as any).node = {
      peerId: '12D3KooWExactProductiveLocalPeer',
      libp2p: { getConnections: () => connected.map((remotePeer) => ({ remotePeer })) },
    };
    (internals as any).preferredSyncPeers.set(localCgId, peer);
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [peer], curatorIsLocal: false, legacyTripleResolved: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
    (internals as any).waitForSyncProtocol = async () => true;
    let fetchCount = 0;
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async () => {
      fetchCount += 1;
      return {
        result: {
          fetchedDataTriples: 1, fetchedMetaTriples: 8, insertedTriples: 9,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: 'found',
      };
    });
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'reconciled',
      blockNumber: 100,
    });
    const target = vmRecoveryTarget(localCgId, 0, '7');

    await internals.recoverVmReconcileBatch(localCgId, 1n, [target], 100, () => true);
    expect(fetchCount).toBe(1);

    // Progress cleared the cooldown: the trailing hasMore slice fetches now.
    await internals.recoverVmReconcileBatch(localCgId, 1n, [target], 100, () => true);
    expect(fetchCount).toBe(2);
  });

  it('never sends an exact request to a peer the network-admission boundary rejects', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmAdmissionGate', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const rejectedPeer = '12D3KooWExactRejectedPeer';
    const admittedPeer = '12D3KooWExactAdmittedPeer';
    const localCgId = '0x0000000000000000000000000000000000000001/exact-admission';
    const connected = [rejectedPeer, admittedPeer].map((peerId) => ({ toString: () => peerId }));
    (internals as any).node = {
      peerId: '12D3KooWExactAdmissionLocalPeer',
      libp2p: { getConnections: () => connected.map((remotePeer) => ({ remotePeer })) },
    };
    // The curator hint points at the peer the admission boundary rejects — a
    // hint must never bypass the identity gate.
    (internals as any).preferredSyncPeers.set(localCgId, rejectedPeer);
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [rejectedPeer], curatorIsLocal: false, legacyTripleResolved: false,
    });
    (internals as any).ensurePeerConnected = async () => undefined;
    (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).networkAdmissionCoordinator = {
      isAcceptedPeer: (peerId: string) => peerId === admittedPeer,
      isRejectedPeer: (peerId: string) => peerId === rejectedPeer,
      ensureAdmitted: async () => false,
    };
    const fetches: string[] = [];
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (peerId: string) => {
      fetches.push(peerId);
      return {
        result: {
          fetchedDataTriples: 1, fetchedMetaTriples: 8, insertedTriples: 9,
          failedPeers: 0, failedPhases: 0, deferredBackpressure: 0,
        },
        disposition: 'found',
      };
    });
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'reconciled',
      blockNumber: 100,
    });
    const target = vmRecoveryTarget(localCgId, 0, '7');

    const first = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );
    expect(first.attemptedOrdinals).toEqual([0]);
    expect(fetches).toEqual([]);
    (internals as any).vmReconcileFetchCooldowns.delete(localCgId);
    const result = await internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true,
    );

    expect(fetches).toEqual([admittedPeer]);
    expect(result.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
    expect(result.attemptedOrdinals).toEqual([0]);
  });

  it('propagates lifecycle cancellation into an in-flight exact recovery', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'ExactVmLifecycleAbort', chainAdapter: chain });
    const internals = agent as unknown as AgentInternals;
    const peerId = '12D3KooWExactLifecycleAbortPeer';
    const localCgId = '0x0000000000000000000000000000000000000001/exact-abort';
    const remotePeer = { toString: () => peerId };
    (internals as any).node = {
      peerId: '12D3KooWExactLifecycleAbortLocal',
      libp2p: { getConnections: () => [{ remotePeer }] },
    };
    (internals as any).resolveCuratorPeerIdsForCg = async () => ({
      peerIds: [peerId], curatorIsLocal: false, legacyTripleResolved: false,
    });
    (internals as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
    (internals as any).waitForSyncProtocol = async () => true;
    (internals as any).ensurePeerAdmittedForRecovery = async () => true;
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    let receivedSignal: AbortSignal | undefined;
    (internals as any).syncExactKnowledgeAssetsFromPeerDetailed = admittedRecoveryWork(async (
      _peerId: string,
      _cgId: string,
      _uals: string[],
      options: { signal?: AbortSignal },
    ) => {
      receivedSignal = options.signal;
      markEntered();
      await new Promise<void>((_resolve, reject) => {
        const onAbort = () => reject(new DOMException('aborted', 'AbortError'));
        if (options.signal?.aborted) onAbort();
        else options.signal?.addEventListener('abort', onAbort, { once: true });
      });
      throw new Error('unreachable');
    });
    const target = vmRecoveryTarget(localCgId, 0, 'exact-abort');
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'pending', recovery: target,
    });
    const controller = new AbortController();

    const recovery = internals.recoverVmReconcileBatch(
      localCgId, 1n, [target], 100, () => true, controller.signal,
    );
    await entered;
    controller.abort();

    await expect(recovery).resolves.toMatchObject({ outcomes: new Map() });
    expect(receivedSignal).toBe(controller.signal);
  });

  it('keeps the main VM slice ahead of repair and abandons a rebind during repair', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillHealBindingFence', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const localCgId = 'heal-binding-fence';
    const sub = {
      subscribed: true,
      onChainId: '321',
      lastReconciledOrdinal: 0,
    };
    internals.subscribedContextGraphs.set(localCgId, sub);
    let releaseHeal!: () => void;
    let markHealStarted!: () => void;
    const healStarted = new Promise<void>((resolve) => { markHealStarted = resolve; });
    const healRelease = new Promise<void>((resolve) => { releaseHeal = resolve; });
    (internals as any).healStrandedScopedKCs = async () => {
      markHealStarted();
      await healRelease;
    };
    const getCount = vi.fn(async () => 0n);
    chain.getContextGraphKCCount = getCount;

    const reconcile = (internals as any).executeVmReconcileForCg(localCgId, 'manual');
    await healStarted;
    sub.onChainId = '322';
    releaseHeal();

    await expect(reconcile).rejects.toMatchObject({ name: 'VmReconcileQueueClosedError' });
    // The primary reconcile must complete its useful bounded slice before the
    // best-effort repair begins; the post-repair binding fence still rejects a
    // stale continuation after the same subscription object is rebound.
    expect(getCount).toHaveBeenCalledOnce();
    expect(getCount).toHaveBeenCalledWith(321n);
    expect(sub.lastReconciledOrdinal).toBe(0);
  });

  it('retires an aborted reconcile even when stranded-KC repair ignores cancellation', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillHealAbortRace', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const localCgId = 'heal-abort-race';
    internals.subscribedContextGraphs.set(localCgId, {
      subscribed: true,
      onChainId: '323',
      lastReconciledOrdinal: 0,
    });
    let markHealStarted!: () => void;
    const healStarted = new Promise<void>((resolve) => { markHealStarted = resolve; });
    let healCalls = 0;
    (internals as any).healStrandedScopedKCs = async () => {
      healCalls += 1;
      if (healCalls === 1) {
        markHealStarted();
        await new Promise<void>(() => undefined);
      }
    };
    chain.getContextGraphKCCount = async () => 0n;

    const abandoned = (internals as any).executeVmReconcileForCg(localCgId, 'manual');
    await healStarted;
    (internals as any).workLifetime.close(); (internals as any).closeVmReconcileRotationState();
    await expect(abandoned).rejects.toMatchObject({ name: 'VmReconcileQueueClosedError' });

    (internals as any).workLifetime.open(); (internals as any).openVmReconcileRotationState();
    await expect((internals as any).executeVmReconcileForCg(localCgId, 'manual'))
      .resolves.toMatchObject({ status: 'current' });
    expect(healCalls).toBe(2);
  });

  it('keeps watermark persistence inside the tracked physical reconcile', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillWatermarkDrain', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const localCgId = 'watermark-drain';
    internals.subscribedContextGraphs.set(localCgId, {
      subscribed: true,
      onChainId: '324',
      lastReconciledOrdinal: 0,
    });
    chain.getContextGraphKCCount = async () => 1n;
    (internals as any).healStrandedScopedKCs = async () => undefined;
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'reconciled', blockNumber: 100,
    });
    let markPersistStarted!: () => void;
    const persistStarted = new Promise<void>((resolve) => { markPersistStarted = resolve; });
    let releasePersist!: () => void;
    const persistGate = new Promise<void>((resolve) => { releasePersist = resolve; });
    (internals as any).persistVmReconcileWatermark = async () => {
      markPersistStarted();
      await persistGate;
    };

    const reconcile = (internals as any).executeVmReconcileForCg(localCgId, 'manual');
    await persistStarted;
    expect((internals as any).workLifetime.physicalRuns.size).toBe(1);
    let settled = false;
    void reconcile.finally(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);

    releasePersist();
    await expect(reconcile).resolves.toMatchObject({ watermarkAfter: 1 });
    expect((internals as any).workLifetime.physicalRuns.size).toBe(0);
  });

  it('does not expose an advanced watermark when its durable save fails', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillWatermarkSaveFailure', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const localCgId = 'watermark-save-failure';
    const subscription = {
      subscribed: true,
      onChainId: '325',
      lastReconciledOrdinal: 0,
    };
    internals.subscribedContextGraphs.set(localCgId, subscription);
    chain.getContextGraphKCCount = async () => 1n;
    (internals as any).healStrandedScopedKCs = async () => undefined;
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'reconciled', blockNumber: 100,
    });
    (internals as any).persistVmReconcileWatermark = async () => {
      throw new Error('subscription store unavailable');
    };

    await expect((internals as any).executeVmReconcileForCg(localCgId, 'manual'))
      .rejects.toThrow('subscription store unavailable');
    expect(subscription.lastReconciledOrdinal).toBe(0);
    expect((internals as any).reconcileCursors.get(localCgId)?.watermark).toBe(0);
  });

  it('flushes reconcile materialization before strictly saving its watermark', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillWatermarkFlushOrder', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const localCgId = 'watermark-flush-order';
    const subscription = {
      subscribed: true,
      onChainId: '326',
      lastReconciledOrdinal: 0,
    };
    internals.subscribedContextGraphs.set(localCgId, subscription);
    chain.getContextGraphKCCount = async () => 1n;
    (internals as any).healStrandedScopedKCs = async () => undefined;
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'reconciled', blockNumber: 100,
    });
    const durabilityOrder: string[] = [];
    internals.store.flush = async () => { durabilityOrder.push('flush'); };
    (internals as any).persistContextGraphSyncStateStrict = async () => {
      durabilityOrder.push('save');
    };

    await expect((internals as any).executeVmReconcileForCg(localCgId, 'manual'))
      .resolves.toMatchObject({ watermarkAfter: 1 });
    expect(durabilityOrder).toEqual(['flush', 'save']);
    expect(subscription.lastReconciledOrdinal).toBe(1);
  });

  it('flushes reconcile materialization while confirmation depth holds the watermark', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillHeldWatermarkFlush', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const localCgId = 'held-watermark-flush';
    const subscription = {
      subscribed: true,
      onChainId: '330',
      lastReconciledOrdinal: 0,
    };
    internals.subscribedContextGraphs.set(localCgId, subscription);
    chain.getContextGraphKCCount = async () => 1n;
    chain.getBlockNumber = async () => 100;
    (internals as any).healStrandedScopedKCs = async () => undefined;
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'reconciled', blockNumber: 100,
    });
    const flush = vi.fn(async () => undefined);
    internals.store.flush = flush;
    const persistStrict = vi.fn(async () => undefined);
    (internals as any).persistContextGraphSyncStateStrict = persistStrict;

    await expect((internals as any).executeVmReconcileForCg(localCgId, 'manual'))
      .resolves.toMatchObject({ watermarkAfter: 0, reconciledOrdinals: 1 });
    expect(flush).toHaveBeenCalledOnce();
    expect(persistStrict).not.toHaveBeenCalled();
    expect(subscription.lastReconciledOrdinal).toBe(0);
  });

  it('does not save or expose a watermark when reconcile materialization flush fails', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillWatermarkFlushFailure', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const localCgId = 'watermark-flush-failure';
    const subscription = {
      subscribed: true,
      onChainId: '327',
      lastReconciledOrdinal: 0,
    };
    internals.subscribedContextGraphs.set(localCgId, subscription);
    chain.getContextGraphKCCount = async () => 1n;
    (internals as any).healStrandedScopedKCs = async () => undefined;
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'reconciled', blockNumber: 100,
    });
    internals.store.flush = async () => { throw new Error('triple-store flush failed'); };
    const persistStrict = vi.fn(async () => undefined);
    (internals as any).persistContextGraphSyncStateStrict = persistStrict;

    await expect((internals as any).executeVmReconcileForCg(localCgId, 'manual'))
      .rejects.toThrow('triple-store flush failed');
    expect(persistStrict).not.toHaveBeenCalled();
    expect(subscription.lastReconciledOrdinal).toBe(0);
    expect((internals as any).reconcileCursors.get(localCgId)?.watermark).toBe(0);
  });

  it('fences a watermark save continuation across a same-object binding ABA', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillWatermarkBindingAba', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const localCgId = 'watermark-binding-aba';
    const subscription = {
      subscribed: true,
      onChainId: '328',
      lastReconciledOrdinal: 0,
    };
    internals.subscribedContextGraphs.set(localCgId, subscription);
    chain.getContextGraphKCCount = async () => 1n;
    (internals as any).healStrandedScopedKCs = async () => undefined;
    (internals as any).reconcileChainOrdinal = async () => ({
      status: 'reconciled', blockNumber: 100,
    });
    internals.store.flush = async () => undefined;
    let markSaveStarted!: () => void;
    const saveStarted = new Promise<void>((resolve) => { markSaveStarted = resolve; });
    let releaseSave!: () => void;
    const saveGate = new Promise<void>((resolve) => { releaseSave = resolve; });
    (internals as any).persistContextGraphSyncStateStrict = async () => {
      markSaveStarted();
      await saveGate;
    };

    const reconcile = (internals as any).executeVmReconcileForCg(localCgId, 'manual');
    await saveStarted;
    const originalCursor = (internals as any).reconcileCursors.get(localCgId);
    (internals as any).bindSubscriptionOnChainId(localCgId, subscription, '329');
    (internals as any).bindSubscriptionOnChainId(localCgId, subscription, '328');
    (internals as any).reconcileCursors.set(localCgId, originalCursor);
    releaseSave();

    await expect(reconcile).rejects.toMatchObject({ name: 'VmReconcileQueueClosedError' });
    expect(subscription.onChainId).toBe('328');
    expect(subscription.lastReconciledOrdinal).toBe(0);
    expect(originalCursor.watermark).toBe(0);
  });

  it('reports a durable watermark ahead of the chain head without ordinal work', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillWatermarkAhead', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    internals.subscribedContextGraphs.set('evidence-ahead', {
      subscribed: false,
      coreHosted: true,
      onChainId: '323',
      lastReconciledOrdinal: 5,
    });
    chain.getContextGraphKCCount = async () => 3n;
    const reconcileOrdinal = recorder(async () => {
      throw new Error('watermark-ahead evidence must not enter ordinal reconciliation');
    });
    (internals as any).reconcileChainOrdinal = reconcileOrdinal;

    const result = await internals.runVmReconcileForCg('evidence-ahead', 'manual');

    expect(result).toMatchObject({
      status: 'watermark-ahead',
      attempted: false,
      headOrdinal: 3,
      watermarkBefore: 5,
      watermarkAfter: 5,
    });
    expect(reconcileOrdinal.calls).toEqual([]);
  });

  it('routes periodic, live, and manual work through the unified dispatcher', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillAdmissionPriority', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    internals.subscribedContextGraphs.set('priority-current', {
      subscribed: false,
      coreHosted: true,
      onChainId: '322',
      lastReconciledOrdinal: 0,
    });
    chain.getContextGraphKCCount = async () => 0n;

    const sources: string[] = [];
    internals.vmReconcileScheduling = new VmReconcileSchedulingRuntime(
      async (_key: string, source: string) => {
        sources.push(source);
        return {};
      },
      () => undefined,
    );

    await internals.runVmReconcileForCg('priority-current', 'periodic');
    await internals.runVmReconcileForCg('priority-current', 'live');
    await internals.runVmReconcileForCg('priority-current', 'manual');

    expect(sources).toEqual(['periodic', 'live', 'manual']);
  });

  it('a host-only reconcile promotes the missed KA to VM and emits core-fill', async () => {
    const captured: ReplicationEvent[] = [];
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({
      name: 'CoreFillE2E',
      chainAdapter: chain,
      onReplicationEvent: (ev) => { captured.push(ev); },
    });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;

    const { contextGraphId: ON_CHAIN_CG } = await chain.createOnChainContextGraph({
      accessPolicy: 0,
      publishPolicy: 1,
    });
    const localCgId = ON_CHAIN_CG.toString();
    // The Core already holds the KA's shared-memory copy in its own graph
    // (as after a pull from another Core), but never member-subscribed: it
    // only hosts the CG.
    await stageRegisteredKnowledgeAsset(
      internals.store, chain, localCgId, ON_CHAIN_CG, 1n, 'urn:fact:monday', 'Monday fun fact',
    );

    await internals.recordCoreHostedPublicCg(localCgId);
    await internals.runVmReconcileForCg(localCgId);

    // Promoted into the KA's own Verified Memory graph.
    await expect(graphHoldsTriple(
      internals.store,
      stagedVerifiedMemoryGraph(chain, localCgId, 1n),
      nameTriple('urn:fact:monday', 'Monday fun fact'),
    )).resolves.toBe(true);

    // Watermark advanced + distinct core-fill telemetry emitted.
    expect(internals.subscribedContextGraphs.get(localCgId)?.lastReconciledOrdinal).toBe(1);
    const coreFill = captured.find((e) => e.action === 'core-fill');
    expect(coreFill).toBeDefined();
    expect(coreFill?.reconciled).toBe(1);
    expect(coreFill?.contextGraphId).toBe(localCgId);
  });

  it('surfaces a production chain failure from runVmReconcileForCg to its scheduler', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillFailure', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const failure = new Error('store deadline exceeded');

    internals.subscribedContextGraphs.set('500', {
      subscribed: true,
      onChainId: '500',
    });
    chain.getContextGraphKCCount = async () => {
      throw failure;
    };

    await expect(internals.runVmReconcileForCg('500')).rejects.toBe(failure);
  });

  it('reads the chain only for the promotable ordinals of a mixed graph', async () => {
    const author = '0x9277a1a194fcadbb60d8df0c472e7909ead50e33';
    const captured: ReplicationEvent[] = [];
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({
      name: 'CoreFillMixedGraph',
      chainAdapter: chain,
      onReplicationEvent: (event) => { captured.push(event); },
    });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const { contextGraphId } = await chain.createOnChainContextGraph({
      accessPolicy: 0,
      publishPolicy: 1,
    });
    const localCgId = contextGraphId.toString();
    internals.subscribedContextGraphs.set(localCgId, {
      subscribed: false,
      coreHosted: true,
      onChainId: localCgId,
      lastReconciledOrdinal: 0,
    });
    chain.getLatestMerkleRootAuthor = async () => author;
    const kinds = ['deferred', 'already', 'promotable', 'already', 'deferred', 'promotable'] as const;
    const assets = kinds.map((kind, ordinal) => {
      const kaNumber = BigInt(ordinal + 1);
      const kaId = packKnowledgeAssetIdFromIdentity({ agentAddress: author, kaNumber });
      const entity = `urn:mixed:${ordinal}`;
      const root = computeFlatKCRootV10(
        [{ subject: entity, predicate: 'http://schema.org/name', object: `"${kind}"`, graph: '' }],
        [],
      );
      chain.__registerKC({
        kaId,
        contextGraphId: BigInt(localCgId),
        merkleRootHex: ethers.hexlify(root),
        chunks: [],
      });
      return { ordinal, kind, kaId, kaNumber, entity };
    });
    const stageSharedMemory = (asset: typeof assets[number]): Promise<void> =>
      stageKnowledgeAssetInSharedMemory({
        store: internals.store,
        contextGraphId: localCgId,
        scope: stagedKnowledgeAssetScope(chain, asset.kaNumber, author),
        triples: [nameTriple(asset.entity, asset.kind)],
        shareOperationId: `mixed-share-${asset.ordinal}`,
        publisherPeerId: '12D3KooWMixedPublisher',
      });
    const recoveryTargets: OrdinalRecoveryTarget[] = [];
    internals.recoverVmReconcileBatch = async (_lcg, _ocg, targets) => {
      recoveryTargets.push(...targets);
      return {
        outcomes: new Map(),
        attemptedOrdinals: [],
        continuationOrdinal: undefined,
        hasImmediateRecoveryWork: false,
      };
    };

    // Promote the 'already' assets through the real path, then forget the
    // process-local cursor the way a restart does.
    for (const asset of assets) if (asset.kind === 'already') await stageSharedMemory(asset);
    await internals.executeVmReconcileForCg(localCgId, 'periodic');
    (internals as any).reconcileCursors.delete(localCgId);
    for (const asset of assets) if (asset.kind === 'promotable') await stageSharedMemory(asset);
    const kindByKaId = new Map(assets.map((asset) => [asset.kaId, asset.kind]));
    const getLatestMerkleRoot = recorder(chain.getLatestMerkleRoot.bind(chain));
    const getLatestMerkleRootPublisher = recorder(chain.getLatestMerkleRootPublisher.bind(chain));
    chain.getLatestMerkleRoot = getLatestMerkleRoot;
    chain.getLatestMerkleRootPublisher = getLatestMerkleRootPublisher;
    recoveryTargets.length = 0;
    captured.length = 0;

    const result = await internals.executeVmReconcileForCg(localCgId, 'periodic');

    expect(result).toMatchObject({
      headOrdinal: 6,
      watermarkAfter: 0,
      reconciledOrdinals: 4,
      unresolvedOrdinals: 2,
    });
    const readKinds = (calls: Array<[bigint, ...unknown[]]>) =>
      [...new Set(calls.map(([kaId]) => kindByKaId.get(kaId)))];
    expect(readKinds(getLatestMerkleRoot.calls as Array<[bigint]>)).toEqual(['promotable']);
    expect(readKinds(getLatestMerkleRootPublisher.calls as Array<[bigint]>)).toEqual(['promotable']);
    for (const asset of assets.filter((candidate) => candidate.kind !== 'deferred')) {
      await expect(graphHoldsTriple(
        internals.store,
        stagedVerifiedMemoryGraph(chain, localCgId, asset.kaNumber, author),
        nameTriple(asset.entity, asset.kind),
      )).resolves.toBe(true);
    }
    expect(recoveryTargets.map((target) => [target.ordinal, target.reason, target.merkleRoot]))
      .toEqual([[0, 'no-swm', ''], [4, 'no-swm', '']]);
    const actionsByOrdinal = new Map(captured
      .filter((event) => event.ordinal !== undefined)
      .map((event) => [event.ordinal!, `${event.action}:${event.detail ?? ''}`]));
    expect(Object.fromEntries(actionsByOrdinal)).toEqual({
      0: 'defer:no-local-copy',
      1: 'already:local-vm',
      2: 'promote:',
      3: 'already:local-vm',
      4: 'defer:no-local-copy',
      5: 'promote:',
    });
  });

  it('keeps settled ordinals and the scan position when one ordinal keeps throwing', async () => {
    const chain = new MockChainAdapter();
    agent = await DKGAgent.create({ name: 'CoreFillThrowingOrdinal', chainAdapter: chain });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    const localCgId = 'throwing-ordinal';
    internals.subscribedContextGraphs.set(localCgId, {
      subscribed: false,
      coreHosted: true,
      onChainId: '331',
      lastReconciledOrdinal: 0,
    });
    for (let ordinal = 0; ordinal < 12; ordinal += 1) {
      chain.__registerKC({
        kaId: BigInt(33_100 + ordinal),
        contextGraphId: 331n,
        merkleRootHex: `0x${(33_100 + ordinal).toString(16).padStart(64, '0')}`,
        chunks: [],
      });
    }
    const failingKaId = 33_103n;
    const visits = new Map<number, number>();
    (internals as any).getOrCreateFinalizationHandler = () => ({
      handleChainReconciledKC: async (input: { kaId: bigint }) => {
        const ordinal = Number(input.kaId - 33_100n);
        visits.set(ordinal, (visits.get(ordinal) ?? 0) + 1);
        if (input.kaId === failingKaId) throw new Error('store deadline exceeded');
        return 'already-confirmed' as const;
      },
    });

    const outcomes: string[] = [];
    for (let pass = 0; pass < 3; pass += 1) {
      await internals.executeVmReconcileForCg(localCgId, 'periodic').then(
        (result) => { outcomes.push(`ok:${result.watermarkAfter}`); },
        (error: Error) => { outcomes.push(`failed:${error.message}`); },
      );
    }

    // Before: every pass restarted at the failing slice and re-read its
    // settled siblings, and ordinals past that slice were never reached.
    expect(outcomes).toEqual([
      'failed:store deadline exceeded',
      'ok:3',
      'failed:store deadline exceeded',
    ]);
    expect([...visits.keys()].sort((a, b) => a - b)).toEqual(
      Array.from({ length: 12 }, (_, ordinal) => ordinal),
    );
    for (const [ordinal, count] of visits) {
      expect({ ordinal, count }).toEqual({ ordinal, count: ordinal === 3 ? 2 : 1 });
    }
  });
});

describe('VM reconcile cursor follows the subscription lifetime', () => {
  // Shape of the Base mainnet stall (2026-09-24): `dkg subscribe` without
  // `--save` got 19/25 KAs from the curator and left ordinals 6-11 for the
  // reconciler, whose first cursor advance then failed on every sweep.
  const HEAD = 25;
  const MISSING = [6, 7, 8, 9, 10, 11];
  let agent: DKGAgent | null = null;

  afterEach(async () => {
    if (agent) {
      await agent.stop().catch(() => undefined);
      agent = null;
    }
  });

  function memorySubscriptionStore() {
    const rows = new Map<string, ContextGraphSubscriptionRecord>();
    const saves: ContextGraphSubscriptionRecord[] = [];
    const store: ContextGraphSubscriptionStore = {
      loadAll: async () => [...rows.values()].map((row) => ({ ...row })),
      save: async (record) => {
        saves.push({ ...record });
        rows.set(record.id, { ...record });
      },
      delete: async (contextGraphId) => { rows.delete(contextGraphId); },
    };
    return { rows, saves, store };
  }

  async function boot(
    name: string,
    store: ContextGraphSubscriptionStore,
    nodeRole: 'edge' | 'core' = 'edge',
  ): Promise<AgentInternals> {
    const chain = new MockChainAdapter();
    chain.getContextGraphKCCount = async () => BigInt(HEAD);
    agent = await DKGAgent.create({
      name,
      chainAdapter: chain,
      contextGraphSubscriptionStore: store,
      nodeRole,
    });
    stubNode(agent);
    const internals = agent as unknown as AgentInternals;
    (internals as any).healStrandedScopedKCs = async () => undefined;
    return internals;
  }

  /**
   * Every ordinal except `MISSING` is already local, and recovery fetches the
   * rest. Returns the ordinals recovery fetched.
   */
  function stageStalledGraph(internals: AgentInternals): number[] {
    const local = new Set(
      Array.from({ length: HEAD }, (_, ordinal) => ordinal)
        .filter((ordinal) => !MISSING.includes(ordinal)),
    );
    const fetched: number[] = [];
    (internals as any).reconcileChainOrdinal = async (
      localCgId: string,
      _onChainCgId: bigint,
      ordinal: number,
    ): Promise<OrdinalOutcome> => (local.has(ordinal)
      ? { status: 'reconciled', blockNumber: 100 }
      : { status: 'pending', recovery: vmRecoveryTarget(localCgId, ordinal) });
    (internals as any).recoverVmReconcileBatch = async (
      _localCgId: string,
      _onChainCgId: bigint,
      targets: readonly OrdinalRecoveryTarget[],
    ): Promise<PendingOrdinalRecoveryResult> => {
      const outcomes = new Map<number, OrdinalOutcome>();
      for (const { ordinal } of targets) {
        local.add(ordinal);
        fetched.push(ordinal);
        outcomes.set(ordinal, { status: 'reconciled', blockNumber: 100 });
      }
      return {
        outcomes,
        attemptedOrdinals: targets.map(({ ordinal }) => ordinal),
        continuationOrdinal: undefined,
        hasImmediateRecoveryWork: false,
      };
    };
    return fetched;
  }

  /** Run periodic passes for one graph until it reports `current`. */
  async function sweepUntilCurrent(
    internals: AgentInternals,
    localCgId: string,
  ): Promise<ContextGraphReconcileResult[]> {
    const passes: ContextGraphReconcileResult[] = [];
    while (passes.length < 10) {
      const pass = await internals.executeVmReconcileForCg(localCgId, 'periodic');
      passes.push(pass);
      if (pass.status === 'current') return passes;
    }
    throw new Error(`"${localCgId}" is not current after ${passes.length} passes`);
  }

  const watermarkSteps = (passes: ContextGraphReconcileResult[]) =>
    passes.map((pass) => [pass.watermarkBefore, pass.watermarkAfter]);

  it('still saves each cursor advance of an always-on subscription', async () => {
    const { rows, saves, store } = memorySubscriptionStore();
    const internals = await boot('AlwaysOnCursorAdvance', store);
    const localCgId = 'always-on-pending';
    internals.subscribedContextGraphs.set(localCgId, {
      subscribed: true,
      syncMode: 'always-on',
      onChainId: '34',
      lastReconciledOrdinal: 0,
    });
    stageStalledGraph(internals);

    const passes = await sweepUntilCurrent(internals, localCgId);

    expect(watermarkSteps(passes)).toEqual([[0, 3], [3, 6], [6, HEAD]]);
    expect(saves.map((row) => row.lastReconciledOrdinal)).toEqual([3, 6, HEAD]);
    expect(rows.get(localCgId)).toMatchObject({
      id: localCgId,
      subscribed: true,
      onChainId: '34',
      lastReconciledOrdinal: HEAD,
    });
  });

  it('saves a Core host-only cursor without persisting on-demand member intent', async () => {
    const { rows, saves, store } = memorySubscriptionStore();
    const internals = await boot('OnDemandCoreHostCursor', store, 'core');
    const localCgId = 'on-demand-core-hosted';
    internals.subscribedContextGraphs.set(localCgId, {
      subscribed: true,
      syncMode: 'on-demand',
      coreHosted: true,
      onChainId: '35',
      lastReconciledOrdinal: 0,
    });
    stageStalledGraph(internals);

    const passes = await sweepUntilCurrent(internals, localCgId);

    // A Core keeps strict oldest-first order: 10-ordinal historical slices.
    expect(watermarkSteps(passes)).toEqual([[0, 10], [10, 20], [20, HEAD]]);
    expect(saves.map((row) => row.lastReconciledOrdinal)).toEqual([10, 20, HEAD]);
    expect(saves.every((row) => row.subscribed === false && row.coreHosted === true)).toBe(true);
    expect(rows.get(localCgId)).toMatchObject({
      id: localCgId,
      subscribed: false,
      synced: false,
      coreHosted: true,
      onChainId: '35',
      lastReconciledOrdinal: HEAD,
    });
  });

  it('forgets on-demand progress across a restart while a saved cursor resumes', async () => {
    const { rows, store } = memorySubscriptionStore();
    const onDemandId = 'restart-on-demand';
    const savedId = 'restart-always-on';
    const internals = await boot('CursorLifetimeBeforeRestart', store);
    internals.subscribedContextGraphs.set(onDemandId, {
      subscribed: true,
      syncMode: 'on-demand',
      onChainId: '36',
      lastReconciledOrdinal: 0,
    });
    internals.subscribedContextGraphs.set(savedId, {
      subscribed: true,
      syncMode: 'always-on',
      onChainId: '37',
      lastReconciledOrdinal: 0,
    });
    stageStalledGraph(internals);
    await sweepUntilCurrent(internals, onDemandId);
    await sweepUntilCurrent(internals, savedId);
    expect([...rows.keys()]).toEqual([savedId]);

    await agent!.stop();
    agent = null;
    const restarted = await boot('CursorLifetimeAfterRestart', store);
    Object.assign(restarted as any, {
      gossip: { subscribe: () => undefined, onMessage: () => undefined },
    });
    const authority = recorder(async (contextGraphId: string) => ({
      outcome: 'allowed' as const,
      source: 'registered-chain' as const,
      reason: 'test',
      metadataBootstrap: 'forbidden' as const,
      onChainId: contextGraphId === savedId ? 37n : 36n,
    }));
    (restarted as any).resolveContextGraphSubscriptionBootstrapAuthority = authority;
    const reconciledOrdinals = recorder(async (): Promise<OrdinalOutcome> => ({
      status: 'reconciled',
      blockNumber: 100,
    }));
    (restarted as any).reconcileChainOrdinal = reconciledOrdinals;

    await agent!.rehydrateContextGraphSubscriptions(null);

    expect(authority.calls.map(([contextGraphId]) => contextGraphId)).toEqual([savedId]);
    expect(restarted.subscribedContextGraphs.has(onDemandId)).toBe(false);
    expect((restarted as any).reconcileCursors.has(onDemandId)).toBe(false);
    expect([...rows.keys()]).toEqual([savedId]);
    expect(restarted.subscribedContextGraphs.get(savedId)).toMatchObject({
      subscribed: true,
      onChainId: '37',
      lastReconciledOrdinal: HEAD,
    });
    await expect(restarted.executeVmReconcileForCg(savedId, 'periodic')).resolves.toMatchObject({
      status: 'current',
      watermarkBefore: HEAD,
      watermarkAfter: HEAD,
    });
    expect(reconciledOrdinals.calls).toHaveLength(0);
  });
});
