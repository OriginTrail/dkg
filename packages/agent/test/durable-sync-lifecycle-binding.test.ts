import { DurableRecoveryRunner, type DurableRecoveryRunnerDependencies } from '../src/sync/durable-recovery-runner.js';
import { createIncompleteDurableSyncResult } from '../src/sync/durable-progress.js';
import { DURABLE_RECOVERY_HARD_TIMEOUT_MS } from '../src/durable-recovery-scheduling.js';
import { DKGAgentBase } from '../src/dkg-agent-base.js';
import { AgentWorkLifetime } from '../src/agent-work-lifetime.js';
import * as recoveryGraph from '../src/durable-recovery-graph.js';
import * as recoveryExecution from '../src/durable-recovery-execution.js';
import * as recoveryAuthority from '../src/durable-recovery-authority.js';
import * as exactRecovery from '../src/exact-recovery-execution.js';
import * as ownedRound from '../src/durable-recovery-owned-round.js';
import type { GraphOwnedDurableRecoveryRequest } from '../src/durable-recovery-owned-round.js';
import { fixtureRoot } from './verified-asset-root-fixture.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import type { OperationContext } from '@origintrail-official/dkg-core';
import type { ExactRecoveryTransportMode } from '../src/sync/requester/exact-recovery-transport.js';
import { createSwmTargetExecutorSessionFactoryForTest } from
  './_helpers/swm-target-executor-session-fixture.js';

vi.mock('../src/sync/requester/durable-sync.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/sync/requester/durable-sync.js')>();
  const runDurableSync = vi.fn(async (_context: unknown) => ({}));
  return {
    ...actual,
    runDurableSync,
    runDurableSyncDetailed: vi.fn(async context => ({ result: await runDurableSync(context) })),
  };
});

vi.mock('../src/sync/requester/graph-scoped-materialization.js', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../src/sync/requester/graph-scoped-materialization.js')
  >();
  return {
    ...actual,
    recoverVerifiedGraphScopedAsset: vi.fn(async () => ({ outcome: 'applied' as const, contentAdded: false })),
  };
});

vi.mock('../src/sync/requester/shared-memory-sync.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/sync/requester/shared-memory-sync.js')>();
  return {
    ...actual,
    runSharedMemorySync: vi.fn(async () => ({
      insertedTriples: 0,
      fetchedMetaTriples: 0,
      fetchedDataTriples: 0,
      insertedMetaTriples: 0,
      insertedDataTriples: 0,
      bytesReceived: 0,
      resumedPhases: 0,
      timedOutPhases: 0,
      completedPhases: 0,
      checkpointAdvances: 0,
      deniedPhases: 0,
      emptyResponses: 0,
      droppedDataTriples: 0,
      failedPeers: 0,
      failedPhases: 0,
      backoffWorthyFailures: 0,
      deferredBackpressure: 0,
      metadataContinuationYields: 0,
      replayPhaseBytesReceived: 0,
      snapshotPhaseBytesReceived: 0,
    })),
  };
});

vi.mock('../src/sync/requester/swm-recovery.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/sync/requester/swm-recovery.js')>();
  return {
    ...actual,
    recoverContextGraphSwm: vi.fn(async () => ({
      replacedRoots: 0,
      replacedGraphs: 0,
      insertedDataQuads: 0,
      insertedMetaQuads: 0,
      droppedDataTriples: 0,
      readySnapshots: 0,
      totalSnapshots: 0,
      completed: true,
    })),
  };
});

vi.mock('../src/sync/requester/finalized-swm-twin-reconciliation.js', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../src/sync/requester/finalized-swm-twin-reconciliation.js')
  >();
  return {
    ...actual,
    reconcileFinalizedSwmTwinFromCommitment: vi.fn(async () => 'head-missing-or-ambiguous' as const),
    reconcileFinalizedSwmTwinFromDescriptor: vi.fn(
      async () => 'head-missing-or-ambiguous' as const,
    ),
  };
});

import { PROTOCOL_SYNC_CHANGELOG, createOperationContext, GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { resolveSyncGlobalBackpressure, SyncBackpressureBusyError, withGlobalSyncBackpressure } from '../src/sync/backpressure.js';
import { runRecoveryRequest } from '../src/sync/durable-recovery-action.js';
import { FOREGROUND_CATCHUP_SYNC_PRIORITY } from '../src/sync/catchup-policy.js';
import { createDurableSyncAccumulator } from '../src/sync/durable-progress.js';
import { exactAssetFetchSessionPolicy } from '../src/sync/requester/exact-durable-fetch.js';
import { createUalOnlyExactAssetSelection } from '../src/sync/exact-assets.js';
import { DurableSyncAdmissionBoundary } from '../src/sync/requester/admission-boundary.js';
import { DKGAgent } from '../src/dkg-agent.js';
import {
  durableSyncRequestPageSize,
  LifecycleSyncMethods,
} from '../src/dkg-agent-lifecycle.js';
import { ContextGraphBindingState } from '../src/context-graph-binding-state.js';
import { continueContextGraphSubscriptionLine } from '../src/context-graph-subscription-policy.js';
import {
  runDurableSync,
  runDurableSyncDetailed,
  type DurableSyncContext,
  type DurableSyncGraphScopedStoreRequest,
} from '../src/sync/requester/durable-sync.js';
import {
  recoverVerifiedGraphScopedAsset,
  type VerifiedGraphScopedAsset,
} from '../src/sync/requester/graph-scoped-materialization.js';
import { runSharedMemorySync } from '../src/sync/requester/shared-memory-sync.js';
import { recoverContextGraphSwm } from '../src/sync/requester/swm-recovery.js';
import {
  reconcileFinalizedSwmTwinFromCommitment,
  reconcileFinalizedSwmTwinFromDescriptor,
  type FinalizedSwmTwinRetirement,
} from '../src/sync/requester/finalized-swm-twin-reconciliation.js';
import { resolveRfc64CatalogExecutionPlanV1 } from '../src/rfc64/public-catalog-activation-config-v1.js';
import { Rfc64CatalogMethods } from '../src/dkg-agent-rfc64-catalog.js';

const DKG = 'http://dkg.io/ontology/';
const contextGraphId = 'public-recovery-vm';
const ual = 'did:dkg:otp:2043/0x1111111111111111111111111111111111111111/1';
const assertionGraph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 2));
const metaGraph = `did:dkg:context-graph:${contextGraphId}/_meta`;
const ctx = { kind: 'sync', id: 'lifecycle-binding-test', startedAt: 0 } as OperationContext;

const mockedRunDurableSync = vi.mocked(runDurableSync);
const mockedRunDurableSyncDetailed = vi.mocked(runDurableSyncDetailed);
const mockedMaterialize = vi.mocked(recoverVerifiedGraphScopedAsset);
const mockedRunSharedMemorySync = vi.mocked(runSharedMemorySync);
const mockedRecoverContextGraphSwm = vi.mocked(recoverContextGraphSwm);
const mockedReconcileFinalizedSwmTwin = vi.mocked(reconcileFinalizedSwmTwinFromCommitment);
const mockedReconcileFinalizedSwmTwinFromDescriptor = vi.mocked(
  reconcileFinalizedSwmTwinFromDescriptor,
);

function graphScopedAsset(
  root: Uint8Array,
  assertionVersion: bigint = 2n,
): VerifiedGraphScopedAsset {
  const assertionGraph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory,
    createGraphKnowledgeAssetScope(ual, assertionVersion));
  const rootHex = Array.from(root, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return {
      merkleRootHex: fixtureRoot([
      {
        subject: ual,
        predicate: `${DKG}merkleRoot`,
        object: `"${rootHex}"`,
        graph: metaGraph,
      },
      {
        subject: ual,
        predicate: `${DKG}transactionHash`,
        object: `"0x${assertionVersion.toString(16).padStart(64, '0')}"`,
        graph: metaGraph,
      },
    ]),
    contextGraphId,
    ual,
    assertionVersion,
    assertionGraph,
    metaGraph,
    dataQuads: [{ subject: 'urn:fixture', predicate: 'urn:value', object: '"content"', graph: assertionGraph }],
    metadataQuads: [
      { subject: ual, predicate: `${DKG}contentScopeVersion`, object: `"${GRAPH_KA_CONTENT_SCOPE_VERSION}"`, graph: metaGraph },
      { subject: ual, predicate: `${DKG}kaUal`, object: ual, graph: metaGraph },
      { subject: ual, predicate: `${DKG}contextGraph`, object: `did:dkg:context-graph:${contextGraphId}`, graph: metaGraph },
      { subject: ual, predicate: `${DKG}assertionVersion`, object: `"${assertionVersion}"`, graph: metaGraph },
      { subject: ual, predicate: `${DKG}assertionGraph`, object: assertionGraph, graph: metaGraph },
      { subject: ual, predicate: `${DKG}publicTripleCount`, object: '"1"', graph: metaGraph },
      { subject: ual, predicate: `${DKG}privateTripleCount`, object: '"0"', graph: metaGraph },
      {
        subject: ual,
        predicate: `${DKG}merkleRoot`,
        object: `"${rootHex}"`,
        graph: metaGraph,
      },
      {
        subject: ual,
        predicate: `${DKG}transactionHash`,
        object: `"0x${assertionVersion.toString(16).padStart(64, '0')}"`,
        graph: metaGraph,
      },
    ],
  };
}

function graphScopedStoreRequest(
  asset: VerifiedGraphScopedAsset,
  deadline: number,
  signal?: AbortSignal,
): DurableSyncGraphScopedStoreRequest {
  return {
    asset,
    authenticationDeadline: deadline,
    signal,
  };
}

async function captureGraphScopedStore(
  chain: ChainAdapter,
  warn: ReturnType<typeof vi.fn> = vi.fn(),
  options: {
    totalTimeoutMs?: number;
    signal?: AbortSignal;
    onAtomicCommitStarted?: (contextGraphId: string, ual: string) => void;
    onAgentLike?: (agentLike: any) => void;
  } = {},
) {
  const agentLike: any = {
    config: {},
    chain,
    store: {  },
    subscribedContextGraphs: new Map(),
    contextGraphBindingState: new ContextGraphBindingState(),
    wireIdToLocalCgId: new Map(),
    graphScopedStoreClosed: false,
    workLifetime: new AgentWorkLifetime(),
    bindSubscriptionOnChainId: vi.fn(),
    persistContextGraphSyncStateStrict: vi.fn(),
    processDurableBatchInWorker: async () => ({}),
    insertSyncedQuadsAndInvalidateListCache: async () => {},
    onVersionConfirmed: () => {},
    syncCheckpoints: new Map(),
    oversizeTombstoneLog: { record: () => {} },
    invalidateListContextGraphsCache: vi.fn(),
    contextGraphMetaProjection: { markDirtyFromQuads: vi.fn() },
    log: { info: () => {}, warn, debug: () => {} },
    publisher: { clearPublishedKnowledgeAssetSwm: async () => {} },
    writeLocks: new Map(),
  };
  agentLike.localCgMatchesOnChainSlot = (DKGAgent.prototype as any).localCgMatchesOnChainSlot;
  agentLike.requireLocalCgMatchesOnChainSlot = (
    DKGAgent.prototype as any
  ).requireLocalCgMatchesOnChainSlot;
  agentLike.isWireIdKeyedSubscription = (DKGAgent.prototype as any).isWireIdKeyedSubscription;
  agentLike.raceChainPolicyRead = (DKGAgent.prototype as any).raceChainPolicyRead;
  agentLike.retireFinalizedSwmTwinCandidate = (
    LifecycleSyncMethods.prototype as any
  ).retireFinalizedSwmTwinCandidate;
  options.onAgentLike?.(agentLike);

  await LifecycleSyncMethods.prototype.runLegacyDurableSyncForContextGraph.call(
    agentLike,
    ctx,
    'peer-remote',
    contextGraphId,
    1,
    {
      ...(options.totalTimeoutMs === undefined ? {} : {
        fetchTimeoutMs: options.totalTimeoutMs,
        authenticationTimeoutMs: options.totalTimeoutMs,
      }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      ...(options.onAtomicCommitStarted === undefined
        ? {}
        : { onAtomicCommitStarted: options.onAtomicCommitStarted }),
    },
  );
  return mockedRunDurableSync.mock.calls[0]![0].storeGraphScopedAsset!;
}

describe('durable sync lifecycle chain binding', () => {
  it('keeps metadata byte-budgeted when durable data is tuned to 128 rows', () => {
    expect(durableSyncRequestPageSize('data', 128)).toBe(128);
    expect(durableSyncRequestPageSize('meta', 128)).toBe(8_192);
  });

  beforeEach(() => {
    // This suite isolates legacy lifecycle ownership with a partial host.
    vi.stubEnv('DKG_EXACT_BATCH_STREAM_ENABLED', '0');
    mockedRunDurableSync.mockClear();
    mockedRunDurableSyncDetailed.mockClear();
    mockedMaterialize.mockClear();
    mockedRunSharedMemorySync.mockClear();
    mockedRecoverContextGraphSwm.mockClear();
    mockedReconcileFinalizedSwmTwin.mockReset();
    mockedReconcileFinalizedSwmTwin.mockResolvedValue('not-found');
    mockedReconcileFinalizedSwmTwinFromDescriptor.mockReset();
    mockedReconcileFinalizedSwmTwinFromDescriptor.mockResolvedValue('not-found');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  /** Who hears that an operation's work has started, and how often they did: a caller of the sync method, or inside the agent the owner of a boundary. */
  const listener = (kind: 'nobody' | 'a callback' | 'a boundary') => {
    const heard = vi.fn();
    const admission = new DurableSyncAdmissionBoundary(heard);
    const run = (agentLike: any, peerId: string) => {
      const selection = createUalOnlyExactAssetSelection([ual]);
      if (kind !== 'a boundary') {
        return LifecycleSyncMethods.prototype.runLegacyDurableSyncDetailed.call(
          agentLike, ctx, peerId, [contextGraphId], undefined, undefined, undefined,
          { exactAssetSelection: selection, onWorkStarted: kind === 'a callback' ? heard : undefined },
        );
      }
      const host = (DKGAgentBase as any).createDurableRecoveryCapabilities(agentLike);
      return recoveryExecution.runDurableRecovery({ host, authority: host.resolveOrdinaryAuthority(ctx, {}), ctx, remotePeerId: peerId,
        contextGraphIds: [contextGraphId], admission, options: { exactAssetFetchPolicy: exactAssetFetchSessionPolicy(selection) } });
    };
    return { run, heard, admission };
  };

  it.each([
    ['nobody', 'nobody', 1],
    ['nobody', 'a callback', 2], ['a callback', 'nobody', 2], ['a callback', 'a callback', 2], ['nobody', 'a boundary', 2], ['a boundary', 'nobody', 2],
  ] as const)(
    'runs concurrent requests of the same selection, one that reports to %s, then one that reports to %s, as %i transfers', async (...row) => {
      const kinds = [row[0], row[1]] as const;
      const transfers = row[2];
      const agentLike: any = {
        store: {  },
        config: {}, node: {},
        processDurableBatchInWorker: async () => ({}),
        runContextGraphSyncWithBackpressure: LifecycleSyncMethods.prototype.runContextGraphSyncWithBackpressure,
        log: { info: () => {}, warn: () => {}, debug: () => {} },
      };
      let entered!: () => void;
      let release!: () => void;
      const firstStarted = new Promise<void>(resolve => { entered = resolve; });
      const held = new Promise<void>(resolve => { release = resolve; });
      const [one, other] = kinds.map(listener) as [ReturnType<typeof listener>, ReturnType<typeof listener>];
      mockedRunDurableSyncDetailed.mockImplementationOnce(async () => {
        entered();
        await held;
        return { result: {} as Awaited<ReturnType<typeof runDurableSync>>, exactFetchDisposition: 'incomplete' };
      });
      const first = one.run(agentLike, 'peer-admission-owner');
      try {
        await firstStarted;
        const second = other.run(agentLike, 'peer-admission-owner');
        await new Promise(resolve => setImmediate(resolve)); // The second has joined the first by now, if it does.
        expect(other.heard).not.toHaveBeenCalled();
        expect(mockedRunDurableSyncDetailed).toHaveBeenCalledOnce();
        release();
        const results = await Promise.all([first, second]);
        expect(results.map(result => result.admission)).toEqual(['work-started', 'work-started']);
        expect(mockedRunDurableSyncDetailed).toHaveBeenCalledTimes(transfers);
        expect([one, other].map(({ heard }) => heard.mock.calls.length)).toEqual(kinds.map((kind) => (kind === 'nobody' ? 0 : 1)));
      } finally { release(); await first; }
    },
  );

  it.each<ExactRecoveryTransportMode>(['legacy', 'stream-preferred', 'stream-required'])(
    'shares only matching transport decisions for concurrent %s work', async exactRecoveryTransportMode => {
      const agentLike: any = {
        store: {  },
        config: {}, node: {},
        processDurableBatchInWorker: async () => ({}),
        runContextGraphSyncWithBackpressure: LifecycleSyncMethods.prototype.runContextGraphSyncWithBackpressure,
        log: { info: () => {}, warn: () => {}, debug: () => {} },
      };
      let entered!: () => void;
      let release!: () => void;
      const started = new Promise<void>(resolve => { entered = resolve; });
      const held = new Promise<void>(resolve => { release = resolve; });
      const physical = vi.spyOn(recoveryGraph, 'runAdmittedDurableGraph')
        .mockImplementationOnce(async () => {
          entered();
          await held;
          return { result: {} as Awaited<ReturnType<typeof runDurableSync>>, exactFetchDisposition: 'incomplete' };
        })
        .mockResolvedValue({ result: {} as Awaited<ReturnType<typeof runDurableSync>>, exactFetchDisposition: 'incomplete' });
      const run = (mode?: ExactRecoveryTransportMode) => LifecycleSyncMethods.prototype.runLegacyDurableSyncDetailed.call(
        agentLike, ctx, 'fixture-peer-mode', [contextGraphId], undefined, undefined, undefined,
        { exactAssetSelection: { kind: 'ual-only', assetUals: [ual] }, exactRecoveryTransportMode: mode },
      );
      const first = run();
      try {
        await started;
        const second = run(exactRecoveryTransportMode);
        release();
        await Promise.all([first, second]);
        expect(physical).toHaveBeenCalledTimes(exactRecoveryTransportMode === 'stream-preferred' ? 1 : 2);
      } finally { release(); await first; }
    },
  );

  it.each(['a callback', 'a boundary'] as const)('returns typed durable admission deferral without telling %s of any work', async (kind) => {
    const config = { syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 0 };
    const agentLike: any = {
      store: {  },
      config, node: {},
      processDurableBatchInWorker: async () => ({}),
      runContextGraphSyncWithBackpressure: LifecycleSyncMethods.prototype.runContextGraphSyncWithBackpressure,
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    const blocker = withGlobalSyncBackpressure({
      policy: resolveSyncGlobalBackpressure(config), ctx: createOperationContext('sync'),
      label: 'durable:admission-owner-blocker', lane: 'durable', source: 'sync-on-connect',
    }, async () => { entered(); await held; });
    const { run, heard, admission } = listener(kind);
    try {
      await started;
      const result = await run(agentLike, 'peer-admission-refused');
      expect(result).toMatchObject({ admission: 'local-admission-deferred',
        result: { deferredBackpressure: 1, complete: false } });
      expect(heard).not.toHaveBeenCalled();
      if (kind === 'a boundary') expect(admission.snapshot()).toBe('local-admission-deferred');
      expect(mockedRunDurableSyncDetailed).not.toHaveBeenCalled();
    } finally { release(); await blocker; }
  });

  it('starts a fresh bounded authentication phase after network fetch', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    await captureGraphScopedStore({ chainId: 'none' } as ChainAdapter);

    const syncContext = mockedRunDurableSync.mock.calls[0]![0];
    const contextGraphBudget = syncContext.durableSyncBudget.createContextGraphBudget({
      contextGraphId,
      remainingContextGraphs: 1,
    });
    expect(contextGraphBudget.fetchDeadline).toBe(1_800_000_120_000);
    vi.mocked(Date.now).mockReturnValue(1_800_000_300_000);
    expect(contextGraphBudget.createGraphScopedAuthenticationDeadline())
      .toBe(1_800_000_420_000);
  });

  it('threads a caller-supplied authentication budget through the lifecycle', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    await captureGraphScopedStore(
      { chainId: 'none' } as ChainAdapter,
      vi.fn(),
      { totalTimeoutMs: 299_000 },
    );

    const syncContext = mockedRunDurableSync.mock.calls[0]![0];
    const contextGraphBudget = syncContext.durableSyncBudget.createContextGraphBudget({
      contextGraphId,
      remainingContextGraphs: 1,
    });
    expect(contextGraphBudget.createGraphScopedAuthenticationDeadline())
      .toBe(1_800_000_299_000);
  });

  it('stops fetching before the outer totalTimeoutMs boundary without a caller signal', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const agentLike: any = {
      store: {  },
      config: {},
      processDurableBatchInWorker: async () => ({}),
      runContextGraphSyncWithBackpressure: async (
        _ctx: unknown,
        _contextGraphId: string,
        _lane: string,
        _operationId: string,
        work: () => Promise<unknown>,
      ) => work(),
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };
    let capturedContext: DurableSyncContext | undefined;
    mockedRunDurableSync.mockImplementationOnce(async (syncContext) => {
      capturedContext = syncContext;
      await new Promise<void>((resolve) => {
        if (syncContext.signal?.aborted) resolve();
        else syncContext.signal?.addEventListener('abort', () => resolve(), { once: true });
      });
      return {} as Awaited<ReturnType<typeof runDurableSync>>;
    });

    try {
      const sync = LifecycleSyncMethods.prototype.runLegacyDurableSync.call(
        agentLike,
        ctx,
        'peer-total-timeout',
        [contextGraphId],
        undefined,
        undefined,
        undefined,
        { totalTimeoutMs: 299_000 },
      );
      await vi.advanceTimersByTimeAsync(0);

      expect(capturedContext?.signal).toBeDefined();
      expect(capturedContext?.signal?.aborted).toBe(false);
      const contextGraphBudget = capturedContext!.durableSyncBudget.createContextGraphBudget({
        contextGraphId,
        remainingContextGraphs: 1,
      });
      expect(contextGraphBudget.fetchDeadline).toBe(1_800_000_239_000);

      await vi.advanceTimersByTimeAsync(239_000);
      expect(capturedContext?.signal?.aborted).toBe(false);

      await vi.advanceTimersByTimeAsync(60_000);
      await sync;

      expect(capturedContext?.signal?.aborted).toBe(true);
      expect(contextGraphBudget.createGraphScopedAuthenticationDeadline())
        .toBe(1_800_000_299_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not admit a later Context Graph after the operation is aborted', async () => {
    const controller = new AbortController();
    const admittedContextGraphs: string[] = [];
    const agentLike: any = {
      store: {  },
      config: {},
      processDurableBatchInWorker: async () => ({}),
      runContextGraphSyncWithBackpressure: async (
        _ctx: unknown,
        admittedContextGraphId: string,
        _lane: string,
        _operationId: string,
        work: () => Promise<unknown>,
      ) => {
        admittedContextGraphs.push(admittedContextGraphId);
        return work();
      },
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };
    mockedRunDurableSync.mockImplementationOnce(async () => {
      controller.abort(new Error('whole operation cancelled'));
      return {
        complete: true,
        completedPhases: 2,
      } as Awaited<ReturnType<typeof runDurableSync>>;
    });

    const result = await LifecycleSyncMethods.prototype.runLegacyDurableSync.call(
      agentLike,
      ctx,
      'peer-operation-abort',
      ['cg-a', 'cg-b'],
      undefined,
      undefined,
      undefined,
      { signal: controller.signal },
    );

    expect(controller.signal.aborted).toBe(true);
    expect(admittedContextGraphs).toEqual(['cg-a']);
    expect(mockedRunDurableSync).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      complete: false,
      completedPhases: 2,
    });
  });

  it('forwards the operation signal through the lifecycle store bridge', async () => {
    const controller = new AbortController();
    const insertSyncedQuadsAndInvalidateListCache = vi.fn(async () => {});
    const agentLike: any = {
      config: {},
      chain: { chainId: 'none' },
      store: {  },
      subscribedContextGraphs: new Map(),
      contextGraphBindingState: new ContextGraphBindingState(),
      wireIdToLocalCgId: new Map(),
      bindSubscriptionOnChainId: vi.fn(),
      persistContextGraphSyncStateStrict: vi.fn(),
      processDurableBatchInWorker: async () => ({}),
      insertSyncedQuadsAndInvalidateListCache,
      syncCheckpoints: new Map(),
      oversizeTombstoneLog: { record: () => {} },
      invalidateListContextGraphsCache: vi.fn(),
      contextGraphMetaProjection: { markDirtyFromQuads: vi.fn() },
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };

    await LifecycleSyncMethods.prototype.runLegacyDurableSyncForContextGraph.call(
      agentLike,
      ctx,
      'peer-store-signal',
      contextGraphId,
      1,
      { signal: controller.signal },
    );
    const storeInsert = mockedRunDurableSync.mock.calls[0]![0].storeInsert;
    expect(storeInsert).toBeTypeOf('function');

    await storeInsert!({ quads: [], signal: controller.signal });

    expect(insertSyncedQuadsAndInvalidateListCache).toHaveBeenCalledWith([], {
      fromPeerId: 'peer-store-signal',
      priority: 'background',
      source: 'agent.durableSync.storeInsert',
      signal: controller.signal,
    });
  });

  it.each(['durable', 'graph'] as const)('normalizes selection and freshness once before the %s executor', async entry => {
    const selected = createUalOnlyExactAssetSelection([ual]);
    const explicit = exactAssetFetchSessionPolicy(selected);
    const refreshed = exactAssetFetchSessionPolicy(selected, 'vm-update-refresh');
    const execute = vi.spyOn(recoveryExecution, 'runDurableRecovery')
      .mockResolvedValue({ admission: 'work-started', result: {} as any });
    const graphExecute = vi.spyOn(recoveryGraph, 'runAdmittedDurableGraph')
      .mockResolvedValue({ result: {} as any });
    const signal = new AbortController().signal;
    for (const [input, expected] of [
      [{ exactAssetFetchPolicy: explicit, exactAssetSelection: createUalOnlyExactAssetSelection([ual.replace('/1', '/2')]), forceFreshExactSession: true }, explicit],
      [{ exactAssetSelection: selected, forceFreshExactSession: true }, refreshed],
      [{ exactAssetSelection: selected }, explicit],
    ] as const) {
      const options = { ...input, signal };
      if (entry === 'durable') {
        await LifecycleSyncMethods.prototype.runLegacyDurableSyncDetailed.call(
          { store: {  } } as any, ctx, 'peer', [contextGraphId], undefined, undefined, undefined, options,
        );
      } else {
        await LifecycleSyncMethods.prototype.runLegacyDurableSyncForContextGraphDetailed.call(
          { store: {  } } as any, ctx, 'peer', contextGraphId, 1, options,
        );
      }
      const forwarded = entry === 'durable' ? execute.mock.calls.at(-1)![0].options : graphExecute.mock.calls.at(-1)![0].options;
      expect(forwarded.signal).toBe(signal);
      expect(forwarded).toMatchObject({ exactAssetFetchPolicy: expected });
      expect(forwarded).not.toHaveProperty('exactAssetSelection');
      expect(forwarded).not.toHaveProperty('forceFreshExactSession');
      expect(forwarded).not.toHaveProperty('registeredPublicEvidence');
    }
  });

  it('resolves ordinary authority once and shares the internal executor with snapshot recovery', async () => {
    const ordinaryAuthority = { coalescing: 'allowed' } as any;
    const snapshotAuthority = { coalescing: 'owner-only' } as any;
    const registeredPublicEvidence = {} as any;
    const resolve = vi.spyOn(recoveryAuthority, 'createRecoveryAuthority')
      .mockReturnValue(ordinaryAuthority);
    const execute = vi.spyOn(recoveryExecution, 'runDurableRecovery')
      .mockResolvedValue({ result: {} as any, exactFetchDisposition: 'found' });
    const reenterPublic = vi.fn(() => { throw new Error('Internal recovery must not re-enter public SDK normalization'); });
    const agentLike = { store: {  }, runLegacyDurableSyncDetailed: reenterPublic } as any;
    const signal = new AbortController().signal;
    await LifecycleSyncMethods.prototype.syncExactKnowledgeAssetsFromPeerDetailed.call(
      agentLike, 'fixture-peer', contextGraphId, [ual], { registeredPublicEvidence, signal },
    );
    await exactRecovery.runExactRecovery({ host: (DKGAgentBase as any).createDurableRecoveryCapabilities(agentLike), ctx: createOperationContext('sync'), remotePeerId: 'fixture-peer', contextGraphId: contextGraphId, policy: exactAssetFetchSessionPolicy(createUalOnlyExactAssetSelection([ual])), authority: snapshotAuthority, options: { signal } });
    expect(resolve).toHaveBeenCalledOnce();
    expect(resolve.mock.calls[0][1]).toEqual({ registeredPublicEvidence });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(execute.mock.calls[0][0].authority).toBe(ordinaryAuthority);
    expect(execute.mock.calls[1][0].authority).toBe(snapshotAuthority);
    for (const call of execute.mock.calls) {
      expect(call[0].options.signal).toBe(signal);
      expect(call[0].options).toMatchObject({ source: 'vm-recovery', priority: 1_000 });
      expect(call[0].options).not.toHaveProperty('registeredPublicEvidence');
    }
    expect(reenterPublic).not.toHaveBeenCalled();
  });

  it.each<ExactRecoveryTransportMode>(['legacy', 'stream-preferred', 'stream-required'])(
    'passes the closed %s transport decision through exact durable dispatch', async exactRecoveryTransportMode => {
      const runDurableSyncWithAuthority = vi.spyOn(recoveryExecution, 'runDurableRecovery').mockResolvedValue({
        admission: 'work-started' as const,
        result: {} as Awaited<ReturnType<typeof runDurableSync>>,
        exactFetchDisposition: 'incomplete' as const,
      });
      const signal = new AbortController().signal;
      const onWorkStarted = vi.fn();
      const isCurrent = () => true;
      await LifecycleSyncMethods.prototype.syncExactKnowledgeAssetsFromPeerDetailed.call(
        { store: {  } } as any, 'fixture-peer', contextGraphId,
        { kind: 'ual-only', assetUals: [ual] },
        { exactRecoveryTransportMode, signal, onWorkStarted, isCurrent },
      );
      expect(runDurableSyncWithAuthority.mock.calls[0]?.[0].options).toMatchObject({
        exactRecoveryTransportMode, isCurrent,
        exactAssetFetchPolicy: { kind: 'durable-materialization', selection: { kind: 'ual-only', assetUals: [ual] }, forceFreshSession: false, allowDurableCheckpoints: true },
      });
      // Inside the agent only the boundary made of the caller's callback goes on.
      const { admission, options } = runDurableSyncWithAuthority.mock.calls[0]![0];
      expect(options.signal).toBe(signal);
      expect(options).not.toHaveProperty('onWorkStarted');
      expect(onWorkStarted).not.toHaveBeenCalled();
      admission!.startWork();
      expect(onWorkStarted).toHaveBeenCalledOnce();
    },
  );

  it('selects the dedicated field-sized exact-recovery transfer policy', async () => {
    const physicalResult = {} as Awaited<ReturnType<typeof runDurableSync>>;
    const runDurableSyncWithAuthority = vi.spyOn(recoveryExecution, 'runDurableRecovery').mockResolvedValue({
      result: physicalResult,
      exactFetchDisposition: 'clean-absent' as const,
    });
    const agentLike = { store: {  } };
    const exactUal = 'did:dkg:base:84532/0x1111111111111111111111111111111111111111/1';
    const controller = new AbortController();

    const detailed = await LifecycleSyncMethods.prototype.syncExactKnowledgeAssetsFromPeerDetailed.call(
      agentLike as any,
      '12D3KooWExactRecoveryPeer',
      '0x1111111111111111111111111111111111111111/public-recovery',
      { kind: 'ual-only', assetUals: [exactUal] },
      { signal: controller.signal },
    );

    expect(runDurableSyncWithAuthority).toHaveBeenCalledTimes(1);
    expect(runDurableSyncWithAuthority.mock.calls[0]?.[0].options).toMatchObject({
      exactAssetFetchPolicy: { kind: 'durable-materialization', selection: { kind: 'ual-only', assetUals: [exactUal] }, forceFreshSession: false, allowDurableCheckpoints: true },
      stopOnBackoffWorthyFailure: true,
      priority: 1_000,
      // The admission SOURCE is what makes this show up as `durable:vm-recovery`
      // rather than `durable:unspecified` on the sync-global scheduler, which is
      // the whole point of the label. Without this line, deleting it from the
      // call site keeps every test green and only the Grafana attribution rots.
      source: 'vm-recovery',
    });
    expect(runDurableSyncWithAuthority.mock.calls[0]?.[0].options.signal).toBe(controller.signal);
    expect(runDurableSyncWithAuthority.mock.calls[0]?.[0].options).not.toHaveProperty('totalTimeoutMs');
    expect(detailed).toEqual({ result: physicalResult, disposition: 'clean-absent' });
  });

  it('forwards a caller deadline through the real exact-sync lifecycle boundary', async () => {
    const runDurableSyncWithAuthority = vi.spyOn(recoveryExecution, 'runDurableRecovery').mockResolvedValue({
      result: {} as Awaited<ReturnType<typeof runDurableSync>>,
      exactFetchDisposition: 'incomplete' as const,
    });
    await LifecycleSyncMethods.prototype.syncExactKnowledgeAssetsFromPeerDetailed.call(
      { store: {  } } as any,
      '12D3KooWExactRecoveryPeer',
      '0x1111111111111111111111111111111111111111/public-recovery',
      { kind: 'ual-only', assetUals: ['did:dkg:base:84532/0x1111111111111111111111111111111111111111/1'] },
      { totalTimeoutMs: 120_000 },
    );
    expect(runDurableSyncWithAuthority.mock.calls[0]?.[0].options).toMatchObject({
      totalTimeoutMs: 120_000,
      stopOnBackoffWorthyFailure: true,
      source: 'vm-recovery',
    });
  });

  it.each(['complete', 'responder-busy', 'stream-interrupted', undefined] as const)(
    'carries the stream outcome %s from the per-graph run to the exact-sync result', async (outcome) => {
      const perGraph = vi.spyOn(recoveryGraph, 'runAdmittedDurableGraph')
        .mockResolvedValue({
          result: {} as Awaited<ReturnType<typeof runDurableSync>>,
          exactFetchDisposition: outcome === 'complete' ? 'found' : 'incomplete',
          ...(outcome === undefined ? {} : { exactStreamOutcome: outcome }),
        });
      const agentLike: any = {
        store: {  },
        config: {},
        runContextGraphSyncWithBackpressure: async (
          _ctx: unknown, _contextGraphId: string, _lane: string, _operationId: string,
          work: () => Promise<unknown>,
        ) => work(),
        log: { info: () => {}, warn: () => {}, debug: () => {} },
      };
      agentLike.runLegacyDurableSyncDetailed = LifecycleSyncMethods.prototype.runLegacyDurableSyncDetailed;

      const settled = await LifecycleSyncMethods.prototype.syncExactKnowledgeAssetsFromPeerDetailed.call(
        agentLike,
        '12D3KooWExactStreamOutcomePeer',
        contextGraphId,
        [ual],
        { exactRecoveryTransportMode: 'stream-required' },
      );

      expect(perGraph).toHaveBeenCalledOnce();
      expect(settled.disposition).toBe(outcome === 'complete' ? 'found' : 'incomplete');
      if (outcome === undefined) expect(settled).not.toHaveProperty('streamOutcome');
      else expect(settled.streamOutcome).toBe(outcome);
    });

  it('reports no stream outcome for a run over several graphs', async () => {
    vi.spyOn(recoveryGraph, 'runAdmittedDurableGraph')
      .mockResolvedValue({
        result: {} as Awaited<ReturnType<typeof runDurableSync>>,
        exactFetchDisposition: 'incomplete',
        exactStreamOutcome: 'responder-busy',
      });
    const agentLike: any = {
      store: {  },
      config: {},
      runContextGraphSyncWithBackpressure: async (
        _ctx: unknown, _contextGraphId: string, _lane: string, _operationId: string,
        work: () => Promise<unknown>,
      ) => work(),
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };
    const detailed = await LifecycleSyncMethods.prototype.runLegacyDurableSyncDetailed.call(
      agentLike, ctx, 'peer-multi-stream', ['stream-cg-one', 'stream-cg-two'],
      undefined, undefined, undefined,
      { exactAssetSelection: createUalOnlyExactAssetSelection([ual]) },
    );
    expect(detailed.exactFetchDisposition).toBe('incomplete');
    expect(detailed).not.toHaveProperty('exactStreamOutcome');
  });

  it('projects the public exact-sync result from the detailed implementation', async () => {
    const result = {} as Awaited<ReturnType<typeof runDurableSync>>;
    const syncExactKnowledgeAssetsFromPeerDetailed = vi.fn(async () => ({
      result,
      disposition: 'found' as const,
    }));
    const requestedAssetUals = [ual];

    const projected = await LifecycleSyncMethods.prototype.syncExactKnowledgeAssetsFromPeer.call(
      { syncExactKnowledgeAssetsFromPeerDetailed } as any,
      '12D3KooWExactProjectionPeer',
      contextGraphId,
      requestedAssetUals,
    );

    expect(syncExactKnowledgeAssetsFromPeerDetailed).toHaveBeenCalledWith(
      '12D3KooWExactProjectionPeer',
      contextGraphId,
      { kind: 'ual-only', assetUals: requestedAssetUals },
      {},
    );
    expect(projected).toBe(result);

    const challengePinnedSelection = {
      kind: 'challenge-pinned' as const,
      commitments: [{
        assetUal: ual,
        merkleRootHex: '11'.repeat(32),
        merkleLeafCount: 1n,
      }],
    };
    await LifecycleSyncMethods.prototype.syncExactKnowledgeAssetsFromPeer.call(
      { syncExactKnowledgeAssetsFromPeerDetailed } as any,
      '12D3KooWExactProjectionPeer',
      contextGraphId,
      challengePinnedSelection,
    );
    expect(syncExactKnowledgeAssetsFromPeerDetailed).toHaveBeenLastCalledWith(
      '12D3KooWExactProjectionPeer',
      contextGraphId,
      expect.objectContaining({ kind: 'challenge-pinned' }),
      {},
    );
  });

  it.each([
    ['a positional priority override', [2000]],
    ['a positional AbortSignal', ['SIGNAL']],
    // The shape the 6th-argument check alone cannot see: the 6th is absent-looking
    // and defaults to `{}`, so only the PRESENCE of a 7th reveals that the caller
    // still believes it is passing a cancellation signal. Before the rest-parameter
    // guard this returned normally and dropped the signal.
    ['a cancellation-only legacy call', [undefined, 'SIGNAL']],
    ['both legacy positionals', [2000, 'SIGNAL']],
  ])('rejects the pre-#2006 positional admission shape: %s', async (_label, tail) => {
    // The old signature was (ctx, cg, lane, label, work, priorityOverride?, signal?).
    // A JS caller compiled against it would destructure to undefined and silently
    // lose its priority AND its cancellation — an operation that ignores its abort
    // signal keeps running after the caller gave up. That must fail loudly.
    const legacyArgs = (tail as unknown[]).map(
      (a) => (a === 'SIGNAL' ? new AbortController().signal : a),
    );
    const agentLike = {
      config: {},
      log: { info: () => {}, warn: () => {}, debug: () => {} },
      node: { stopSignal: undefined },
      syncScheduler: { acquire: async () => ({ release: () => {} }) },
    };

    await expect(
      (LifecycleSyncMethods.prototype.runContextGraphSyncWithBackpressure as any).call(
        agentLike,
        {},
        'cg-legacy',
        'durable',
        'label',
        async () => 'done',
        ...legacyArgs,
      ),
    ).rejects.toThrow(/takes a single .admission. object/);
  });

  it('labels changelog-lane admissions at the call site', async () => {
    // The changelog delta lane (OT-RFC-59) is a SEPARATE production admission path
    // from the durable and shared-memory ones already covered. A public Context
    // Graph on a changelog-capable peer never reaches `runLegacyDurableSync`, so a
    // dropped source here would surface only as `changelog:unspecified` on
    // /api/diagnostics/backpressure while every existing source test stayed green.
    const admissions: unknown[][] = [];
    const agentLike = {
      config: {},
      log: { info: () => {}, warn: () => {}, debug: () => {} },
      getPeerProtocols: async () => [PROTOCOL_SYNC_CHANGELOG],
      isPrivateContextGraph: async () => false,
      // Record the admission and return a real accumulator: the lane folds the
      // result, so an empty object would fail inside the merge before the
      // assertion below could run.
      runContextGraphSyncWithBackpressure: async (...args: unknown[]) => {
        admissions.push(args);
        return createDurableSyncAccumulator();
      },
    };

    await LifecycleSyncMethods.prototype.runChangelogLane.call(
      agentLike as never,
      ctx,
      '12D3KooWChangelogPeer',
      ['public-cg'],
      undefined,
      2_000,
      'catchup-foreground',
    );

    expect(admissions).toHaveLength(1);
    const [, contextGraphId, lane, , , admission] = admissions[0] as unknown[];
    expect(contextGraphId).toBe('public-cg');
    expect(lane).toBe('changelog');
    expect(admission).toMatchObject({
      priorityOverride: 2_000,
      source: 'catchup-foreground',
    });
  });

  it('labels standalone SWM recovery admissions at the call site', async () => {
    // The sibling of the VM-recovery assertion above, and the one that had NO
    // coverage: a regression dropping this source would report SWM recovery
    // pressure as `shared-memory:unspecified` on the sync-global scheduler.
    // Asserted on the real prototype so it pins the production call site, not a
    // re-statement of it.
    const runContextGraphSyncWithBackpressure = vi.fn(async () => ({}));
    const agentLike = {
      config: {},
      log: { info: () => {}, warn: () => {}, debug: () => {} },
      runContextGraphSyncWithBackpressure,
    };

    await LifecycleSyncMethods.prototype.recoverContextGraphSwmFromPeer.call(
      agentLike as any,
      '12D3KooWSwmRecoveryPeer',
      'private-cg',
    );

    expect(runContextGraphSyncWithBackpressure).toHaveBeenCalledTimes(1);
    const [, contextGraphId, lane, , , admission] =
      runContextGraphSyncWithBackpressure.mock.calls[0] as unknown as unknown[];
    expect(contextGraphId).toBe('private-cg');
    expect(lane).toBe('swm_recovery');
    expect(admission).toEqual({ source: 'swm-recovery' });
  });

  it.each([
    ['catalog', false, false, false],
    ['legacy', true, true, false],
    // #2858: a blocked private graph keeps its root scope on the member lane.
    ['catalog private-member', false, false, true],
    // The emergency stop restores the legacy root even when persisted receiver
    // authority still describes a selected catalog graph.
    ['catalog with kill switch', false, true, false],
  ] as const)(
    'passes includeRootScope for %s authority during standalone SWM recovery',
    async (_mode, legacySyncAllowed, legacySwmAllowed, onPrivateLane) => {
      const agentLike: any = {
        config: {},
        store: {  },
        writeLocks: new Map(),
        publicSnapshotStore: undefined,
        syncCheckpoints: new Map(),
        workspaceOwnedEntities: new Map(),
        listSubGraphs: async () => [],
        createContextGraphSyncDeadline: () => Date.now() + 10_000,
        fetchSyncPages: async () => {
          throw new Error('recovery mock must own the requester boundary');
        },
        getOrCreateSyncVerifyWorker: () => ({
          processSharedMemoryBatch: async () => {
            throw new Error('recovery mock must own the verifier boundary');
          },
        }),
        oversizeTombstoneLog: { record: vi.fn() },
        invalidateListContextGraphsCache: vi.fn(),
        contextGraphMetaProjection: { markDirtyFromQuads: vi.fn() },
        resolveRfc64CatalogReceiverAuthorityV1: vi.fn(() => ({ legacySyncAllowed })),
        rfc64LegacySwmGossipAllowedForContextGraph: vi.fn(() => legacySwmAllowed),
        rfc64PrivateRootSwmOnLegacyLaneV1: vi.fn(() => onPrivateLane),
        runContextGraphSyncWithBackpressure: async (
          _ctx: unknown,
          _contextGraphId: string,
          _lane: string,
          _operationId: string,
          work: () => Promise<unknown>,
        ) => work(),
        log: { info: () => {}, warn: () => {}, debug: () => {} },
      };
      agentLike.createSwmTargetExecutorSessionV1 =
        createSwmTargetExecutorSessionFactoryForTest(agentLike);

      await LifecycleSyncMethods.prototype.recoverContextGraphSwmFromPeer.call(
        agentLike,
        '12D3KooWSwmRecoveryScopePeer',
        'scope-cg',
      );

      expect(mockedRecoverContextGraphSwm).toHaveBeenCalledTimes(1);
      expect(mockedRecoverContextGraphSwm.mock.calls[0]?.[0].includeRootScope)
        .toBe(legacySwmAllowed || onPrivateLane);
    },
  );

  it('includes a private root at the ordinary execution boundary when the canonical legacy SWM decision is restored', async () => {
    const recoverPrivateTarget = vi.fn(async () => ({
      completed: true,
      insertedDataQuads: 0,
      insertedMetaQuads: 0,
      droppedDataTriples: 0,
    }));
    const privateRootLane = vi.fn(async () => false);
    const agentLike: any = {
      store: {  },
      config: {},
      log: { info: () => {}, warn: () => {}, debug: () => {} },
      resolveRfc64CompleteSwmProviderPeerIdsV1: () => [],
      resolveRfc64CatalogReceiverAuthorityV1: () => ({ legacySyncAllowed: false }),
      rfc64LegacySwmGossipAllowedForContextGraph: () => true,
      rfc64PrivateRootSwmOnLegacyLaneV1: privateRootLane,
      createSwmTargetExecutorSessionV1: () => ({ recoverPrivateTarget }),
      runContextGraphSyncWithBackpressure: async (
        _ctx: unknown,
        _contextGraphId: string,
        _lane: string,
        _operationId: string,
        work: () => Promise<unknown>,
      ) => work(),
    };

    await LifecycleSyncMethods.prototype.syncSharedMemoryFromPeerDetailedExecution.call(
      agentLike,
      '12D3KooWPrivateRootPeer',
      ['private-root-cg'],
      {
        sharedMemorySyncPlan: {
          targets: [{ contextGraphId: 'private-root-cg', lane: 'ordinary-private' }],
        },
      },
    );

    expect(recoverPrivateTarget).toHaveBeenCalledWith(expect.objectContaining({
      contextGraphId: 'private-root-cg',
      includeRootScope: true,
    }));
    expect(privateRootLane).not.toHaveBeenCalled();
  });

  it('reserves settlement time inside an explicit exact-asset timeout while internal VM recovery keeps 600 seconds', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
    const exactUal = 'did:dkg:base:84532/0x1111111111111111111111111111111111111111/1';
    const agentLike: any = {
      store: {  },
      config: {},
      processDurableBatchInWorker: async () => ({}),
      runContextGraphSyncWithBackpressure: async (
        _ctx: unknown,
        _contextGraphId: string,
        _lane: string,
        _operationId: string,
        work: () => Promise<unknown>,
      ) => work(),
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };

    await LifecycleSyncMethods.prototype.runLegacyDurableSync.call(
      agentLike,
      ctx,
      'peer-explicit-exact-budget',
      [contextGraphId],
      undefined,
      undefined,
      undefined,
      {
        exactAssetSelection: { kind: 'ual-only', assetUals: [exactUal] },
        totalTimeoutMs: 30_000,
      },
    );
    expect(mockedRunDurableSyncDetailed).toHaveBeenCalledTimes(1);
    expect(
      mockedRunDurableSyncDetailed.mock.calls[0]![0].durableSyncBudget
        .createContextGraphBudget({ contextGraphId, remainingContextGraphs: 1 })
        .fetchDeadline,
    ).toBe(1_800_000_010_000);

    mockedRunDurableSyncDetailed.mockClear();
    agentLike.runLegacyDurableSyncDetailed = LifecycleSyncMethods.prototype.runLegacyDurableSyncDetailed;
    agentLike.syncExactKnowledgeAssetsFromPeerDetailed =
      LifecycleSyncMethods.prototype.syncExactKnowledgeAssetsFromPeerDetailed;
    await LifecycleSyncMethods.prototype.syncExactKnowledgeAssetsFromPeer.call(
      agentLike,
      'peer-internal-exact-recovery',
      contextGraphId,
      { kind: 'ual-only', assetUals: [exactUal] },
    );
    expect(mockedRunDurableSyncDetailed).toHaveBeenCalledTimes(1);
    expect(
      mockedRunDurableSyncDetailed.mock.calls[0]![0].durableSyncBudget
        .createContextGraphBudget({ contextGraphId, remainingContextGraphs: 1 })
        .fetchDeadline,
    ).toBe(1_800_000_600_000);
  });

  it('keeps a multi-graph exact lifecycle result incomplete after a later clean absence', async () => {
    const exactUal = 'did:dkg:base:84532/0x1111111111111111111111111111111111111111/1';
    const agentLike: any = {
      store: {  },
      config: {},
      processDurableBatchInWorker: async () => ({}),
      runContextGraphSyncWithBackpressure: async (
        _ctx: unknown,
        _contextGraphId: string,
        _lane: string,
        _operationId: string,
        work: () => Promise<unknown>,
      ) => work(),
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };
    mockedRunDurableSyncDetailed
      .mockResolvedValueOnce({
        result: {} as Awaited<ReturnType<typeof runDurableSync>>,
        exactFetchDisposition: 'incomplete',
      })
      .mockResolvedValueOnce({
        result: {} as Awaited<ReturnType<typeof runDurableSync>>,
        exactFetchDisposition: 'clean-absent',
      });

    const detailed = await LifecycleSyncMethods.prototype.runLegacyDurableSyncDetailed.call(
      agentLike,
      ctx,
      'peer-multi-exact',
      ['exact-incomplete-cg', 'exact-clean-cg'],
      undefined,
      undefined,
      undefined,
      { exactAssetSelection: { kind: 'ual-only', assetUals: [exactUal] } },
    );

    expect(mockedRunDurableSyncDetailed).toHaveBeenCalledTimes(2);
    expect(detailed.exactFetchDisposition).toBe('incomplete');
  });

  it('keeps caller-signalled durable sync off the non-cancellable changelog lane', async () => {
    const runChangelogLane = vi.fn(async () => ({ remainingLegacyCgs: [] }));
    const runLegacyDurableSync = vi.fn(async () => ({
      insertedTriples: 0,
      complete: false,
    }));
    const changelogCapableStore = {
      changelogHead: async () => undefined,
      readChanges: async () => [],
      headSeq: async () => 0,
      clearReconcileFlag: async () => {},
      needsReconcile: false,
    };
    const agentLike: any = {
      config: {
        nodeRole: 'core',
        rfc64CatalogExecutionPlan: resolveRfc64CatalogExecutionPlanV1({
          configuredContextGraphs: [],
          activation: {
            enabled: false,
            selectedContextGraphs: [],
            selectedPublicContextGraphs: [],
            rollout: { killSwitch: false, defaultMode: 'catalog', contextGraphModes: {} },
          },
        }),
      },
      subscribedContextGraphs: new Map(),
      resolveRfc64CatalogReceiverAuthorityV1: () => ({ legacySyncAllowed: true }),
      store: changelogCapableStore,
      runChangelogLane,
      runLegacyDurableSync,
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };

    await LifecycleSyncMethods.prototype.syncFromPeerDetailed.call(
      agentLike,
      'peer-changelog-capable',
      [contextGraphId],
    );
    expect(runChangelogLane).toHaveBeenCalledTimes(1);
    expect(runLegacyDurableSync).not.toHaveBeenCalled();

    const selected = createUalOnlyExactAssetSelection([ual]);
    const selectedOptions = [
      { exactAssetSelection: selected, forceFreshExactSession: true },
      { exactAssetFetchPolicy: exactAssetFetchSessionPolicy(selected, 'vm-update-refresh') },
    ];
    for (const options of selectedOptions) {
      await LifecycleSyncMethods.prototype.syncFromPeerDetailed.call(
        agentLike, 'peer-changelog-capable', [contextGraphId], undefined, undefined, undefined, options,
      );
      expect(runChangelogLane).toHaveBeenCalledTimes(1);
      expect(runLegacyDurableSync.mock.calls.at(-1)?.[6]).toBe(options);
    }
    await LifecycleSyncMethods.prototype.syncFromPeerDetailed.call(
      agentLike, 'peer-changelog-capable', [contextGraphId], undefined, undefined, undefined,
      { forceFreshExactSession: true },
    );
    expect(runChangelogLane).toHaveBeenCalledTimes(2);

    const controller = new AbortController();
    controller.abort(new Error('caller cancelled before lane selection'));
    await LifecycleSyncMethods.prototype.syncFromPeerDetailed.call(
      agentLike,
      'peer-changelog-capable',
      [contextGraphId],
      undefined,
      undefined,
      undefined,
      { signal: controller.signal },
    );
    expect(runChangelogLane).toHaveBeenCalledTimes(2);
    expect(runLegacyDurableSync).toHaveBeenCalledTimes(3);
    expect(runLegacyDurableSync.mock.calls.at(-1)?.[6].signal).toBe(controller.signal);
  });

  it('filters catalog-authoritative CGs before direct durable requester admission', async () => {
    const runLegacyDurableSync = vi.fn(async () => ({
      ...createDurableSyncAccumulator(),
      complete: true,
    }));
    const agentLike: any = {
      config: {
        nodeRole: 'core',
        rfc64CatalogExecutionPlan: resolveRfc64CatalogExecutionPlanV1({
          configuredContextGraphs: [],
          activation: {
          enabled: true,
          selectedContextGraphs: ['legacy-cg', 'catalog-cg'],
          selectedPublicContextGraphs: [],
          rollout: {
            killSwitch: false,
            contextGraphModes: { 'legacy-cg': 'legacy', 'catalog-cg': 'catalog' },
          },
          },
        }),
      },
      subscribedContextGraphs: new Map(),
      resolveRfc64CatalogReceiverAuthorityV1:
        Rfc64CatalogMethods.prototype.resolveRfc64CatalogReceiverAuthorityV1,
      resolveRfc64AcceptedCompatibilityAuthorityV1:
        (Rfc64CatalogMethods.prototype as any).resolveRfc64AcceptedCompatibilityAuthorityV1,
      store: {  },
      runLegacyDurableSync,
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };

    await LifecycleSyncMethods.prototype.syncFromPeerDetailed.call(
      agentLike,
      'peer-mixed-rollout',
      ['legacy-cg', 'catalog-cg', 'unselected-cg'],
    );
    expect(runLegacyDurableSync).toHaveBeenCalledTimes(1);
    expect(runLegacyDurableSync.mock.calls[0]?.[2]).toEqual(['legacy-cg']);

    runLegacyDurableSync.mockClear();
    const catalogOnly = await LifecycleSyncMethods.prototype.syncFromPeerDetailed.call(
      agentLike,
      'peer-catalog-only',
      ['catalog-cg'],
    );
    expect(runLegacyDurableSync).not.toHaveBeenCalled();
    expect(catalogOnly.complete).toBe(false);

    // The private member predicate is a separate, authenticated exception for
    // an unselected graph. A selected catalog graph remains excluded.
    agentLike.rfc64PrivateRootSwmOnLegacyLaneV1 = vi.fn(async (id: string) => id === 'unselected-cg');
    await LifecycleSyncMethods.prototype.syncFromPeerDetailed.call(
      agentLike,
      'peer-private-curator',
      ['catalog-cg', 'unselected-cg'],
    );
    expect(runLegacyDurableSync).toHaveBeenCalledTimes(1);
    expect(runLegacyDurableSync.mock.calls[0]?.[2]).toEqual(['unselected-cg']);
  });

  it('retries a transient binding read, caches only the successful proof, and persists the CG id', async () => {
    const root = new Uint8Array(32);
    root[31] = 2;
    const rootHex = Array.from(root, (byte) => byte.toString(16).padStart(2, '0')).join('');
    const getContextGraphNameHash = vi.fn()
      .mockRejectedValueOnce(Object.assign(
        new Error('all configured RPC endpoints failed'),
        { code: 'RPC_ENDPOINTS_EXHAUSTED' },
      ))
      .mockResolvedValue(ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)));
    const chain = {
      chainId: 'otp:2043',
      getLatestMerkleRoot: async () => root,
      getMerkleRootCount: async () => 2n,
      getKAContextGraphId: async () => 14n,
      getContextGraphNameHash,
      getLatestMerkleRootPublisher: async () => '0x2222222222222222222222222222222222222222',
      verifyKAUpdate: async () => ({
        verified: true,
        onChainMerkleRoot: root,
        blockNumber: 123,
        txIndex: 4,
        merkleRootCount: 2n,
      }),
    } as ChainAdapter;
    const subscription: { onChainId?: string; subscribed: boolean } = { subscribed: true };
    const bindSubscriptionOnChainId = vi.fn(
      (_localId: string, sub: typeof subscription, onChainId: string) => {
        sub.onChainId = onChainId;
      },
    );
    const persistContextGraphSyncStateStrict = vi.fn();
    const onAtomicCommitStarted = vi.fn();
    const agentLike: any = {
      config: {},
      chain,
      store: {  },
      subscribedContextGraphs: new Map([[contextGraphId, subscription]]),
      contextGraphBindingState: new ContextGraphBindingState(),
      wireIdToLocalCgId: new Map(),
      graphScopedStoreClosed: false,
      workLifetime: new AgentWorkLifetime(),
      bindSubscriptionOnChainId,
      persistContextGraphSyncStateStrict,
      processDurableBatchInWorker: async () => ({}),
      insertSyncedQuadsAndInvalidateListCache: async () => {},
      syncCheckpoints: new Map(),
      oversizeTombstoneLog: { record: () => {} },
      invalidateListContextGraphsCache: vi.fn(),
      contextGraphMetaProjection: { markDirtyFromQuads: vi.fn() },
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };
    agentLike.localCgMatchesOnChainSlot = (DKGAgent.prototype as any).localCgMatchesOnChainSlot;
    agentLike.requireLocalCgMatchesOnChainSlot = (
      DKGAgent.prototype as any
    ).requireLocalCgMatchesOnChainSlot;
    agentLike.isWireIdKeyedSubscription = (DKGAgent.prototype as any).isWireIdKeyedSubscription;
    agentLike.raceChainPolicyRead = (DKGAgent.prototype as any).raceChainPolicyRead;

    await LifecycleSyncMethods.prototype.runLegacyDurableSyncForContextGraph.call(
      agentLike,
      ctx,
      'peer-remote',
      contextGraphId,
      1,
      { onAtomicCommitStarted },
    );
    expect(mockedRunDurableSync).toHaveBeenCalledTimes(1);
    const storeGraphScopedAsset = mockedRunDurableSync.mock.calls[0]![0].storeGraphScopedAsset;
    expect(storeGraphScopedAsset).toBeTypeOf('function');

    const asset: VerifiedGraphScopedAsset = {
      merkleRootHex: fixtureRoot([
        {
          subject: ual,
          predicate: `${DKG}merkleRoot`,
          object: `"${rootHex}"`,
          graph: metaGraph,
        },
        {
          subject: ual,
          predicate: `${DKG}transactionHash`,
          object: `"0x${'02'.padStart(64, '0')}"`,
          graph: metaGraph,
        },
      ]),
      contextGraphId,
      ual,
      assertionVersion: 2n,
      assertionGraph,
      metaGraph,
      dataQuads: [],
      metadataQuads: [
        {
          subject: ual,
          predicate: `${DKG}merkleRoot`,
          object: `"${rootHex}"`,
          graph: metaGraph,
        },
        {
          subject: ual,
          predicate: `${DKG}transactionHash`,
          object: `"0x${'02'.padStart(64, '0')}"`,
          graph: metaGraph,
        },
      ],
    };
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const firstMaterialization = storeGraphScopedAsset!(
        graphScopedStoreRequest(asset, Date.now() + 120_000),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(getContextGraphNameHash).toHaveBeenCalledTimes(1);
      expect(bindSubscriptionOnChainId).not.toHaveBeenCalled();
      expect(persistContextGraphSyncStateStrict).not.toHaveBeenCalled();
      expect(onAtomicCommitStarted).not.toHaveBeenCalled();
      expect(mockedMaterialize).not.toHaveBeenCalled();
      expect(agentLike.invalidateListContextGraphsCache).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_099);
      expect(getContextGraphNameHash).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(firstMaterialization).resolves.toBe('applied');
      expect(onAtomicCommitStarted).toHaveBeenCalledTimes(1);
      expect(onAtomicCommitStarted).toHaveBeenCalledWith(contextGraphId, ual);
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
    await expect(storeGraphScopedAsset!(
      graphScopedStoreRequest(asset, Date.now() + 60_000),
    )).resolves.toBe('applied');

    expect(getContextGraphNameHash).toHaveBeenCalledTimes(2);

    expect(bindSubscriptionOnChainId).toHaveBeenCalledWith(
      contextGraphId,
      subscription,
      '14',
    );
    expect(subscription.onChainId).toBe('14');
    expect(persistContextGraphSyncStateStrict).toHaveBeenCalledWith(
      contextGraphId,
      expect.objectContaining({ onChainId: '14', lastReconciledOrdinal: 0 }),
      'on-chain id binding',
      expect.any(Function),
    );
    expect(bindSubscriptionOnChainId.mock.invocationCallOrder[0]).toBeLessThan(
      mockedMaterialize.mock.invocationCallOrder[0]!,
    );
    expect(persistContextGraphSyncStateStrict.mock.invocationCallOrder[0]).toBeLessThan(
      mockedMaterialize.mock.invocationCallOrder[0]!,
    );
    expect(onAtomicCommitStarted.mock.invocationCallOrder[0]).toBeLessThan(
      mockedMaterialize.mock.invocationCallOrder[0]!,
    );
    expect(onAtomicCommitStarted).toHaveBeenCalledTimes(2);
    const materializedAsset = mockedMaterialize.mock.calls[0]![0].asset as unknown as Record<
      string,
      unknown
    >;
    expect('verifiedOnChainContextGraphId' in materializedAsset).toBe(false);
    const shouldQuarantineCommitted = mockedMaterialize.mock.calls[0]![0]
      .shouldQuarantineCommitted;
    expect(shouldQuarantineCommitted?.()).toBe(false);
    subscription.onChainId = undefined;
    expect(shouldQuarantineCommitted?.()).toBe(true);
    subscription.onChainId = '14';
    agentLike.subscribedContextGraphs.delete(contextGraphId);
    expect(shouldQuarantineCommitted?.()).toBe(true);
    agentLike.subscribedContextGraphs.set(contextGraphId, subscription);

    subscription.onChainId = undefined;
    persistContextGraphSyncStateStrict.mockRejectedValueOnce(new Error('subscription store unavailable'));
    const bindsBeforeRejectedSave = bindSubscriptionOnChainId.mock.calls.length;
    const materializationsBeforeRejectedSave = mockedMaterialize.mock.calls.length;
    await expect(storeGraphScopedAsset!(
      graphScopedStoreRequest(asset, Date.now() + 60_000),
    )).rejects.toThrow('subscription store unavailable');
    expect(subscription.onChainId).toBeUndefined();
    expect(bindSubscriptionOnChainId).toHaveBeenCalledTimes(bindsBeforeRejectedSave);
    expect(mockedMaterialize).toHaveBeenCalledTimes(materializationsBeforeRejectedSave);
  });

  it.each([
    ['on-demand', undefined],
    ['always-on', { id: contextGraphId, subscribed: true, onChainId: '14', lastReconciledOrdinal: 0 }],
  ] as const)('late-binds an %s subscription from a graph-scoped asset within its lifetime', async (
    syncMode,
    expectedRow,
  ) => {
    const root = new Uint8Array(32);
    root[31] = 2;
    const chain = {
      chainId: 'otp:2043',
      getLatestMerkleRoot: async () => root,
      getMerkleRootCount: async () => 2n,
      getKAContextGraphId: async () => 14n,
      getContextGraphNameHash: async () => ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)),
      getLatestMerkleRootPublisher: async () => '0x2222222222222222222222222222222222222222',
      verifyKAUpdate: async () => ({
        verified: true,
        onChainMerkleRoot: root,
        blockNumber: 123,
        txIndex: 4,
        merkleRootCount: 2n,
      }),
    } as ChainAdapter;
    const persisted = new Map<string, Record<string, unknown>>();
    const subscription: { subscribed: boolean; syncMode: typeof syncMode; onChainId?: string } = {
      subscribed: true,
      syncMode,
    };
    let persistChain = Promise.resolve();
    const storeGraphScopedAsset = await captureGraphScopedStore(chain, vi.fn(), {
      onAgentLike: (agentLike) => {
        agentLike.config = {
          contextGraphSubscriptionStore: {
            loadAll: async () => [...persisted.values()],
            save: async (record: Record<string, unknown>) => {
              persisted.set(String(record.id), { ...record });
            },
            delete: async (id: string) => { persisted.delete(id); },
          },
        };
        agentLike.subscribedContextGraphs.set(contextGraphId, subscription);
        agentLike.bindSubscriptionOnChainId = (
          _localId: string,
          sub: typeof subscription,
          onChainId: string,
        ) => {
          sub.onChainId = onChainId;
        };
        agentLike.enqueueContextGraphSubscriptionPersistWrite = (
          _contextGraphId: string,
          write: () => Promise<void>,
        ) => {
          const run = persistChain.then(write);
          persistChain = run.catch(() => undefined);
          return run;
        };
        // The real strict writers, so the late bind meets the store itself.
        for (const method of [
          'persistContextGraphSubscriptionStrict',
          'persistContextGraphSyncStateStrict',
          'persistContextGraphSubscriptionProjectionStrict',
        ]) {
          agentLike[method] = (LifecycleSyncMethods.prototype as any)[method];
        }
      },
    });

    await expect(storeGraphScopedAsset(
      graphScopedStoreRequest(graphScopedAsset(root), Date.now() + 60_000),
    )).resolves.toBe('applied');

    expect(subscription.onChainId).toBe('14');
    expect(mockedMaterialize).toHaveBeenCalledOnce();
    expect([...persisted.values()]).toEqual(
      expectedRow === undefined ? [] : [expect.objectContaining(expectedRow)],
    );
  });

  it('retains a chain-authenticated public asset when no subscription exists', async () => {
    const root = new Uint8Array(32);
    root[31] = 2;
    const chain = {
      chainId: 'otp:2043',
      getLatestMerkleRoot: async () => root,
      getMerkleRootCount: async () => 2n,
      getKAContextGraphId: async () => 14n,
      getContextGraphNameHash: async () => (
        ethers.keccak256(ethers.toUtf8Bytes(contextGraphId))
      ),
      getLatestMerkleRootPublisher: async () => '0x2222222222222222222222222222222222222222',
      verifyKAUpdate: async () => ({
        verified: true,
        onChainMerkleRoot: root,
        blockNumber: 123,
        txIndex: 4,
        merkleRootCount: 2n,
      }),
    } as ChainAdapter;

    const storeGraphScopedAsset = await captureGraphScopedStore(chain);
    await expect(storeGraphScopedAsset(
      graphScopedStoreRequest(graphScopedAsset(root), Date.now() + 60_000),
    )).resolves.toBe('applied');

    expect(mockedMaterialize).toHaveBeenCalledOnce();
    expect(mockedMaterialize.mock.calls[0]![0].shouldQuarantineCommitted?.()).toBe(false);
  });

  it('wires durable VM reconciliation to named-lifecycle cleanup without failing materialization', async () => {
    const root = new Uint8Array(32);
    root[31] = 2;
    const chain = {
      chainId: 'otp:2043',
      getLatestMerkleRoot: async () => root,
      getMerkleRootCount: async () => 2n,
      getKAContextGraphId: async () => 14n,
      getContextGraphNameHash: async () => ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)),
      getLatestMerkleRootPublisher: async () => '0x2222222222222222222222222222222222222222',
      verifyKAUpdate: async () => ({
        verified: true,
        onChainMerkleRoot: root,
        blockNumber: 123,
        txIndex: 4,
        merkleRootCount: 2n,
      }),
    } as ChainAdapter;
    const clearPublishedKnowledgeAssetSwm = vi.fn(async () => {
      throw new Error('cleanup store unavailable');
    });
    const warnings = vi.fn();
    let agentLike!: any;
    mockedReconcileFinalizedSwmTwin.mockImplementationOnce(async ({ retire }) => {
      await retire({
        contextGraphId,
        kaUal: ual,
        agentAddress: '0x1111111111111111111111111111111111111111',
        kaNumber: 1n,
        swmGraph: 'urn:swm',
      } satisfies FinalizedSwmTwinRetirement);
      return 'retired';
    });
    const storeGraphScopedAsset = await captureGraphScopedStore(chain, warnings, {
      onAgentLike: (value) => {
        agentLike = value;
        value.publisher = { clearPublishedKnowledgeAssetSwm };
      },
    });

    await expect(storeGraphScopedAsset(
      graphScopedStoreRequest(graphScopedAsset(root), Date.now() + 60_000),
    )).resolves.toBe('applied');

    expect(clearPublishedKnowledgeAssetSwm).toHaveBeenCalledWith(
      contextGraphId,
      {
        kind: 'named-lifecycle',
        identity: {
          agentAddress: '0x1111111111111111111111111111111111111111',
          kaNumber: 1n,
        },
      },
      undefined,
      ctx,
      ual,
    );
    expect(warnings).toHaveBeenCalledWith(
      ctx,
      expect.stringContaining('Deferred SWM twin reconciliation'),
    );
    expect(mockedMaterialize).toHaveBeenCalledOnce();
    expect(agentLike.invalidateListContextGraphsCache).toHaveBeenCalled();
  });

  it.each([
    ['the root graph', undefined],
    ['a named subgraph', 'code'],
  ] as const)(
    'retires the legacy marker in the namespace of a twin retired from %s',
    async (_label, subGraphName) => {
      const root = new Uint8Array(32);
      root[31] = 2;
      const chain = {
        chainId: 'otp:2043',
        getLatestMerkleRoot: async () => root,
        getMerkleRootCount: async () => 2n,
        getKAContextGraphId: async () => 14n,
        getContextGraphNameHash: async () => ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)),
        getLatestMerkleRootPublisher: async () => '0x2222222222222222222222222222222222222222',
        verifyKAUpdate: async () => ({
          verified: true,
          onChainMerkleRoot: root,
          blockNumber: 123,
          txIndex: 4,
          merkleRootCount: 2n,
        }),
      } as ChainAdapter;
      // The reconciler derives the twin's namespace from the authenticated
      // asset and hands it to the retirement callback.
      mockedReconcileFinalizedSwmTwin.mockImplementationOnce(async ({ retire }) => {
        await retire({
          contextGraphId,
          kaUal: ual,
          agentAddress: '0x1111111111111111111111111111111111111111',
          kaNumber: 1n,
          swmGraph: 'urn:swm',
          ...(subGraphName === undefined ? {} : { subGraphName }),
        } satisfies FinalizedSwmTwinRetirement);
        return 'retired';
      });
      let endRetirement!: () => void;
      const retireLegacySwmAfterVerifiedVmTwin = vi.fn(() => new Promise<void>(resolve => { endRetirement = resolve; }));
      const warnings = vi.fn();
      const onVersionConfirmed = vi.fn();
      const storeGraphScopedAsset = await captureGraphScopedStore(chain, warnings, {
        onAgentLike: (value) => {
          Object.assign(value, { retireLegacySwmAfterVerifiedVmTwin, onVersionConfirmed });
        },
      });

      const stored = storeGraphScopedAsset(graphScopedStoreRequest(graphScopedAsset(root), Date.now() + 60_000));
      await vi.waitFor(() => expect(retireLegacySwmAfterVerifiedVmTwin).toHaveBeenCalled());
      await new Promise(resolve => setImmediate(resolve));
      // The author's record may follow only once the shared copy is gone.
      expect(onVersionConfirmed).not.toHaveBeenCalled();
      endRetirement();
      await expect(stored).resolves.toBe('applied');
      expect(onVersionConfirmed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ contextGraphId, ual }));

      // A root marker must never be retired on the evidence of a subgraph twin.
      expect(retireLegacySwmAfterVerifiedVmTwin).toHaveBeenCalledExactlyOnceWith({
        contextGraphId,
        kaUal: ual,
        assertionVersion: 2n,
        subGraphName,
      });
      expect(warnings).not.toHaveBeenCalled();
    },
  );

  it('maps already-retired SWM recovery evidence to metadata suppression at the lifecycle boundary', async () => {
    let disposition: unknown;
    mockedReconcileFinalizedSwmTwinFromDescriptor.mockResolvedValueOnce(
      'already-retired-finalized',
    );
    mockedRunSharedMemorySync.mockImplementationOnce(async (syncContext) => {
      disposition = await syncContext.reconcileFinalizedTwin?.(contextGraphId, {
        kaUal: ual,
      } as never);
      return {
        insertedTriples: 0,
        fetchedMetaTriples: 0,
        fetchedDataTriples: 0,
        insertedMetaTriples: 0,
        insertedDataTriples: 0,
        bytesReceived: 0,
        resumedPhases: 0,
        timedOutPhases: 0,
        completedPhases: 1,
        checkpointAdvances: 0,
        deniedPhases: 0,
        emptyResponses: 0,
        droppedDataTriples: 0,
        failedPeers: 0,
        failedPhases: 0,
        backoffWorthyFailures: 0,
        deferredBackpressure: 0,
        metadataContinuationYields: 0,
        replayPhaseBytesReceived: 0,
        snapshotPhaseBytesReceived: 0,
      };
    });
    const agentLike: any = {
      config: {},
      store: {  },
      writeLocks: new Map(),
      publicSnapshotStore: undefined,
      syncCheckpoints: new Map(),
      workspaceOwnedEntities: new Map(),
      oversizeTombstoneLog: { record: () => {} },
      contextGraphMetaProjection: { markDirtyFromQuads: () => {} },
      invalidateListContextGraphsCache: vi.fn(),
      listSubGraphs: async () => [],
      fetchSyncPages: async () => { throw new Error('unexpected fetch'); },
      getOrCreateSyncVerifyWorker: () => { throw new Error('unexpected verifier'); },
      runContextGraphSyncWithBackpressure: async (
        _ctx: unknown,
        _cg: string,
        _lane: string,
        _operation: string,
        work: () => Promise<unknown>,
      ) => work(),
      publisher: { clearPublishedKnowledgeAssetSwm: vi.fn() },
      // The selected catalog receiver can still have legacy SWM root authority
      // after the global emergency stop restores ordinary synchronization.
      resolveRfc64CompleteSwmProviderPeerIdsV1: () => [],
      resolveRfc64CatalogReceiverAuthorityV1: () => ({ legacySyncAllowed: false }),
      rfc64LegacySwmGossipAllowedForContextGraph: () => true,
      log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    };
    agentLike.retireFinalizedSwmTwinCandidate = (
      LifecycleSyncMethods.prototype as any
    ).retireFinalizedSwmTwinCandidate;
    agentLike.createSwmTargetExecutorSessionV1 =
      createSwmTargetExecutorSessionFactoryForTest(agentLike);

    await LifecycleSyncMethods.prototype.syncSharedMemoryFromPeerDetailedExecution.call(
      agentLike,
      '12D3KooWLifecyclePeer',
      [contextGraphId],
      {
        sharedMemorySyncPlan: {
          targets: [{ contextGraphId, lane: 'selected-public' }],
        },
      },
    );

    expect(mockedReconcileFinalizedSwmTwinFromDescriptor).toHaveBeenCalledOnce();
    expect(mockedRunSharedMemorySync.mock.calls[0]?.[0].includeRootScope).toBe(true);
    expect(disposition).toBe('suppress-metadata');
  });

  it('retires a fresh SWM twin through named lifecycle cleanup and suppresses its metadata', async () => {
    let disposition: unknown;
    const retirement = {
      contextGraphId,
      kaUal: ual,
      agentAddress: '0x1111111111111111111111111111111111111111',
      kaNumber: 1n,
      swmGraph: 'urn:swm',
    } satisfies FinalizedSwmTwinRetirement;
    mockedReconcileFinalizedSwmTwinFromDescriptor.mockImplementationOnce(
      async ({ retire }) => {
        await retire(retirement);
        return 'retired';
      },
    );
    mockedRunSharedMemorySync.mockImplementationOnce(async (syncContext) => {
      disposition = await syncContext.reconcileFinalizedTwin?.(contextGraphId, {
        kaUal: ual,
      } as never);
      return {
        insertedTriples: 0,
        fetchedMetaTriples: 0,
        fetchedDataTriples: 0,
        insertedMetaTriples: 0,
        insertedDataTriples: 0,
        bytesReceived: 0,
        resumedPhases: 0,
        timedOutPhases: 0,
        completedPhases: 1,
        checkpointAdvances: 0,
        deniedPhases: 0,
        emptyResponses: 0,
        droppedDataTriples: 0,
        failedPeers: 0,
        failedPhases: 0,
        backoffWorthyFailures: 0,
        deferredBackpressure: 0,
        metadataContinuationYields: 0,
        replayPhaseBytesReceived: 0,
        snapshotPhaseBytesReceived: 0,
      };
    });
    const clearPublishedKnowledgeAssetSwm = vi.fn(async () => {});
    const agentLike: any = {
      config: {},
      store: {  },
      writeLocks: new Map(),
      publicSnapshotStore: undefined,
      syncCheckpoints: new Map(),
      workspaceOwnedEntities: new Map(),
      oversizeTombstoneLog: { record: () => {} },
      contextGraphMetaProjection: { markDirtyFromQuads: () => {} },
      invalidateListContextGraphsCache: vi.fn(),
      listSubGraphs: async () => [],
      fetchSyncPages: async () => { throw new Error('unexpected fetch'); },
      getOrCreateSyncVerifyWorker: () => { throw new Error('unexpected verifier'); },
      runContextGraphSyncWithBackpressure: async (
        _ctx: unknown,
        _cg: string,
        _lane: string,
        _operation: string,
        work: () => Promise<unknown>,
      ) => work(),
      publisher: { clearPublishedKnowledgeAssetSwm },
      // Ordinary public CG: no RFC-64 complete-provider authority applies.
      resolveRfc64CompleteSwmProviderPeerIdsV1: () => [],
      resolveRfc64CatalogReceiverAuthorityV1: () => ({ legacySyncAllowed: true }),
      rfc64LegacySwmGossipAllowedForContextGraph: () => true,
      log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    };
    agentLike.retireFinalizedSwmTwinCandidate = (
      LifecycleSyncMethods.prototype as any
    ).retireFinalizedSwmTwinCandidate;
    agentLike.createSwmTargetExecutorSessionV1 =
      createSwmTargetExecutorSessionFactoryForTest(agentLike);

    await LifecycleSyncMethods.prototype.syncSharedMemoryFromPeerDetailedExecution.call(
      agentLike,
      '12D3KooWLifecyclePeer',
      [contextGraphId],
      {
        sharedMemorySyncPlan: {
          targets: [{ contextGraphId, lane: 'selected-public' }],
        },
      },
    );

    expect(mockedReconcileFinalizedSwmTwinFromDescriptor).toHaveBeenCalledOnce();
    expect(clearPublishedKnowledgeAssetSwm).toHaveBeenCalledWith(
      contextGraphId,
      {
        kind: 'named-lifecycle',
        identity: {
          agentAddress: retirement.agentAddress,
          kaNumber: retirement.kaNumber,
        },
      },
      undefined,
      expect.objectContaining({ operationName: 'sync' }),
      ual,
    );
    expect(agentLike.invalidateListContextGraphsCache).toHaveBeenCalledOnce();
    expect(disposition).toBe('suppress-metadata');
  });

  it('does not let a stale strict snapshot overwrite a newer host-only persistence write', async () => {
    const oldSubscription = { subscribed: true, onChainId: '14' };
    const hostOnlySubscription = { subscribed: false, coreHosted: true, onChainId: '14' };
    let durableRecord: Record<string, unknown> | undefined;
    let releaseHostWrite!: () => void;
    const hostWriteGate = new Promise<void>((resolve) => { releaseHostWrite = resolve; });
    let persistChain = Promise.resolve();
    const enqueueContextGraphSubscriptionPersistWrite = (
      _contextGraphId: string,
      write: () => Promise<void>,
    ) => {
      const run = persistChain.then(write);
      persistChain = run.catch(() => undefined);
      return run;
    };
    const agentLike: any = {
      store: {  },
      config: {
        contextGraphSubscriptionStore: {
          loadAll: async () => [],
          save: async (record: Record<string, unknown>) => { durableRecord = { ...record }; },
          delete: async () => { durableRecord = undefined; },
        },
      },
      subscribedContextGraphs: new Map([[contextGraphId, oldSubscription]]),
      contextGraphBindingState: new ContextGraphBindingState(),
      enqueueContextGraphSubscriptionPersistWrite,
      persistContextGraphSubscriptionProjectionStrict:
        LifecycleSyncMethods.prototype.persistContextGraphSubscriptionProjectionStrict,
    };

    const capturedSubscription = oldSubscription;
    agentLike.subscribedContextGraphs.set(contextGraphId, hostOnlySubscription);
    const hostWrite = enqueueContextGraphSubscriptionPersistWrite(contextGraphId, async () => {
      await hostWriteGate;
      durableRecord = { id: contextGraphId, ...hostOnlySubscription };
    });
    const staleStrictWrite = LifecycleSyncMethods.prototype.persistContextGraphSubscriptionStrict.call(
      agentLike,
      contextGraphId,
      { ...capturedSubscription, onChainId: '15', lastReconciledOrdinal: 0 },
      undefined,
      () => agentLike.subscribedContextGraphs.get(contextGraphId) === capturedSubscription,
    );

    releaseHostWrite();
    await hostWrite;
    await expect(staleStrictWrite).rejects.toThrow(/changed before.*persisted/);
    expect(durableRecord).toEqual({ id: contextGraphId, ...hostOnlySubscription });
  });

  it('does not reuse a proof or roll an authoritative binding across same-name CG slots', async () => {
    const root = new Uint8Array(32);
    root[31] = 2;
    const rootHex = Array.from(root, (byte) => byte.toString(16).padStart(2, '0')).join('');
    const expectedNameHash = ethers.keccak256(ethers.toUtf8Bytes(contextGraphId));
    const getContextGraphNameHash = vi.fn(async () => expectedNameHash);
    const kaNumberMask = (1n << 96n) - 1n;
    const chain = {
      chainId: 'otp:2043',
      getLatestMerkleRoot: async () => root,
      getMerkleRootCount: async () => 2n,
      getKAContextGraphId: async (kaId: bigint) => (
        (kaId & kaNumberMask) === 1n ? 14n : 15n
      ),
      getContextGraphNameHash,
      getLatestMerkleRootPublisher: async () => '0x2222222222222222222222222222222222222222',
      verifyKAUpdate: async () => ({
        verified: true,
        onChainMerkleRoot: root,
        blockNumber: 123,
        txIndex: 4,
        merkleRootCount: 2n,
      }),
    } as ChainAdapter;
    const subscription: { onChainId?: string; subscribed: boolean } = { subscribed: true };
    const agentLike: any = {
      config: {},
      chain,
      store: {  },
      subscribedContextGraphs: new Map([[contextGraphId, subscription]]),
      contextGraphBindingState: new ContextGraphBindingState(),
      wireIdToLocalCgId: new Map(),
      graphScopedStoreClosed: false,
      workLifetime: new AgentWorkLifetime(),
      bindSubscriptionOnChainId: vi.fn(
        (_localId: string, sub: typeof subscription, onChainId: string) => {
          sub.onChainId = onChainId;
        },
      ),
      persistContextGraphSyncStateStrict: vi.fn(),
      processDurableBatchInWorker: async () => ({}),
      insertSyncedQuadsAndInvalidateListCache: async () => {},
      syncCheckpoints: new Map(),
      oversizeTombstoneLog: { record: () => {} },
      invalidateListContextGraphsCache: vi.fn(),
      contextGraphMetaProjection: { markDirtyFromQuads: vi.fn() },
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };
    agentLike.localCgMatchesOnChainSlot = (DKGAgent.prototype as any).localCgMatchesOnChainSlot;
    agentLike.requireLocalCgMatchesOnChainSlot = (
      DKGAgent.prototype as any
    ).requireLocalCgMatchesOnChainSlot;
    agentLike.isWireIdKeyedSubscription = (DKGAgent.prototype as any).isWireIdKeyedSubscription;
    agentLike.raceChainPolicyRead = (DKGAgent.prototype as any).raceChainPolicyRead;

    await LifecycleSyncMethods.prototype.runLegacyDurableSyncForContextGraph.call(
      agentLike,
      ctx,
      'peer-remote',
      contextGraphId,
      1,
    );
    const storeGraphScopedAsset = mockedRunDurableSync.mock.calls[0]![0].storeGraphScopedAsset;
    const asset = (kaNumber: number): VerifiedGraphScopedAsset => {
      const assetUal = `did:dkg:otp:2043/0x1111111111111111111111111111111111111111/${kaNumber}`;
      return {
      merkleRootHex: fixtureRoot([
          {
            subject: assetUal,
            predicate: `${DKG}merkleRoot`,
            object: `"${rootHex}"`,
            graph: metaGraph,
          },
          {
            subject: assetUal,
            predicate: `${DKG}transactionHash`,
            object: `"0x${'02'.padStart(64, '0')}"`,
            graph: metaGraph,
          },
        ]),
        contextGraphId,
        ual: assetUal,
        assertionVersion: 2n,
        assertionGraph: `${assertionGraph}-${kaNumber}`,
        metaGraph,
        dataQuads: [],
        metadataQuads: [
          {
            subject: assetUal,
            predicate: `${DKG}merkleRoot`,
            object: `"${rootHex}"`,
            graph: metaGraph,
          },
          {
            subject: assetUal,
            predicate: `${DKG}transactionHash`,
            object: `"0x${'02'.padStart(64, '0')}"`,
            graph: metaGraph,
          },
        ],
      };
    };

    await expect(storeGraphScopedAsset!(
      graphScopedStoreRequest(asset(1), Date.now() + 60_000),
    )).resolves.toBe('applied');
    await expect(storeGraphScopedAsset!(
      graphScopedStoreRequest(asset(2), Date.now() + 60_000),
    )).rejects.toMatchObject({
      code: 'VM_CHAIN_CONTEXT_GRAPH_MISMATCH',
    });

    expect(getContextGraphNameHash).toHaveBeenCalledTimes(2);
    expect(getContextGraphNameHash.mock.calls.map(([id]) => id)).toEqual([14n, 15n]);
    expect(agentLike.persistContextGraphSyncStateStrict).toHaveBeenCalledOnce();
    expect(agentLike.bindSubscriptionOnChainId).toHaveBeenCalledOnce();
    expect(subscription.onChainId).toBe('14');
    expect(mockedMaterialize).toHaveBeenCalledTimes(1);
  });

  it('aborts real graph-scoped authentication before materialization', async () => {
    const controller = new AbortController();
    const timeoutError = new Error('whole durable operation expired');
    timeoutError.name = 'AbortError';
    let authenticationStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      authenticationStarted = resolve;
    });
    let authenticationSignal: AbortSignal | undefined;
    const chain = {
      chainId: 'otp:2043',
      getLatestMerkleRoot: (
        _kaId: bigint,
        options?: { signal?: AbortSignal },
      ) => new Promise<Uint8Array>((_resolve, reject) => {
        authenticationSignal = options?.signal;
        if (!authenticationSignal) {
          reject(new Error('authentication root read received no abort signal'));
          return;
        }
        authenticationStarted();
        authenticationSignal.addEventListener(
          'abort',
          () => reject(authenticationSignal?.reason),
          { once: true },
        );
      }),
      getMerkleRootCount: async () => 2n,
      getKAContextGraphId: async () => 14n,
    } as ChainAdapter;
    const onAtomicCommitStarted = vi.fn();
    const storeGraphScopedAsset = await captureGraphScopedStore(
      chain,
      vi.fn(),
      {
        signal: controller.signal,
        onAtomicCommitStarted,
      },
    );

    const pending = storeGraphScopedAsset(graphScopedStoreRequest(
      graphScopedAsset(new Uint8Array(32)),
      Date.now() + 120_000,
      controller.signal,
    ));
    await started;
    controller.abort(timeoutError);

    await expect(pending).rejects.toBe(timeoutError);
    expect(authenticationSignal?.aborted).toBe(true);
    expect(onAtomicCommitStarted).not.toHaveBeenCalled();
    expect(mockedMaterialize).not.toHaveBeenCalled();
  });

  it('registers the physical store before invoking a pluggable chain adapter', async () => {
    const root = new Uint8Array(32);
    let agentLike: any;
    let physicalRunsSeenByAdapter = -1;
    const chain = {
      chainId: 'otp:2043',
      getLatestMerkleRoot: async () => {
        physicalRunsSeenByAdapter = agentLike.workLifetime.physicalRuns.size;
        return root;
      },
      getMerkleRootCount: async () => 2n,
      getKAContextGraphId: async () => 14n,
      getContextGraphNameHash: async () => ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)),
      getLatestMerkleRootPublisher: async () => '0x2222222222222222222222222222222222222222',
      verifyKAUpdate: async () => ({
        verified: true,
        onChainMerkleRoot: root,
        blockNumber: 123,
        txIndex: 4,
        merkleRootCount: 2n,
      }),
    } as ChainAdapter;
    const storeGraphScopedAsset = await captureGraphScopedStore(chain, vi.fn(), {
      onAgentLike: (captured) => { agentLike = captured; },
    });

    const pending = storeGraphScopedAsset(graphScopedStoreRequest(
      graphScopedAsset(root),
      Date.now() + 120_000,
    ));
    expect(agentLike.workLifetime.physicalRuns.size).toBe(1);
    await expect(pending).resolves.toBe('applied');
    expect(physicalRunsSeenByAdapter).toBe(1);
    expect(agentLike.workLifetime.physicalRuns.size).toBe(0);
  });

  it('rejects an ordinary durable asset when its subscription rebinds during authentication', async () => {
    const root = new Uint8Array(32);
    let releaseRoot!: () => void;
    let markRootReadStarted!: () => void;
    const rootReadStarted = new Promise<void>((resolve) => { markRootReadStarted = resolve; });
    const rootGate = new Promise<void>((resolve) => { releaseRoot = resolve; });
    const chain = {
      chainId: 'otp:2043',
      getLatestMerkleRoot: async () => {
        markRootReadStarted();
        await rootGate;
        return root;
      },
      getMerkleRootCount: async () => 2n,
      getKAContextGraphId: async () => 14n,
      getContextGraphNameHash: async () => ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)),
      getLatestMerkleRootPublisher: async () => '0x2222222222222222222222222222222222222222',
      verifyKAUpdate: async () => ({
        verified: true,
        onChainMerkleRoot: root,
        blockNumber: 123,
        txIndex: 4,
        merkleRootCount: 2n,
      }),
    } as ChainAdapter;
    const subscription = { subscribed: true, onChainId: '14', lastReconciledOrdinal: 9 };
    const bindSubscriptionOnChainId = vi.fn();
    const persistContextGraphSyncStateStrict = vi.fn();
    const syncCheckpoints = new Map([['unchanged', 17]]);
    const agentLike: any = {
      config: {},
      chain,
      store: {  },
      subscribedContextGraphs: new Map([[contextGraphId, subscription]]),
      contextGraphBindingState: new ContextGraphBindingState(),
      wireIdToLocalCgId: new Map(),
      graphScopedStoreClosed: false,
      workLifetime: new AgentWorkLifetime(),
      bindSubscriptionOnChainId,
      persistContextGraphSyncStateStrict,
      processDurableBatchInWorker: async () => ({}),
      insertSyncedQuadsAndInvalidateListCache: async () => {},
      syncCheckpoints,
      oversizeTombstoneLog: { record: () => {} },
      invalidateListContextGraphsCache: vi.fn(),
      contextGraphMetaProjection: { markDirtyFromQuads: vi.fn() },
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };
    agentLike.localCgMatchesOnChainSlot = (DKGAgent.prototype as any).localCgMatchesOnChainSlot;
    agentLike.requireLocalCgMatchesOnChainSlot = (
      DKGAgent.prototype as any
    ).requireLocalCgMatchesOnChainSlot;
    agentLike.isWireIdKeyedSubscription = (DKGAgent.prototype as any).isWireIdKeyedSubscription;
    agentLike.raceChainPolicyRead = (DKGAgent.prototype as any).raceChainPolicyRead;
    await LifecycleSyncMethods.prototype.runLegacyDurableSyncForContextGraph.call(
      agentLike,
      ctx,
      'peer-stale-exact',
      contextGraphId,
      1,
    );
    const storeGraphScopedAsset = mockedRunDurableSync.mock.calls[0]![0]
      .storeGraphScopedAsset!;
    const pending = storeGraphScopedAsset(graphScopedStoreRequest(
      graphScopedAsset(root),
      Date.now() + 120_000,
    ));
    await rootReadStarted;
    const reboundSubscription = { subscribed: true, onChainId: '15', lastReconciledOrdinal: 0 };
    agentLike.subscribedContextGraphs.set(contextGraphId, reboundSubscription);
    releaseRoot();

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(bindSubscriptionOnChainId).not.toHaveBeenCalled();
    expect(persistContextGraphSyncStateStrict).not.toHaveBeenCalled();
    expect(mockedMaterialize).not.toHaveBeenCalled();
    expect(syncCheckpoints).toEqual(new Map([['unchanged', 17]]));
    expect(subscription).toEqual({ subscribed: true, onChainId: '14', lastReconciledOrdinal: 9 });
    expect(agentLike.subscribedContextGraphs.get(contextGraphId)).toBe(reboundSubscription);
  });

  /** What the subscription setter does when it stores `next` over the live row. */
  function storeAgain(agent: any, next: Record<string, unknown>): void {
    continueContextGraphSubscriptionLine(
      agent.subscribedContextGraphs.get(contextGraphId),
      next as never,
    );
    agent.subscribedContextGraphs.set(contextGraphId, next);
  }

  /**
   * Run one graph-scoped store whose authentication waits on a chain read, and
   * apply `whileAuthenticating` to the live rows before that read answers.
   */
  async function storeWithRowChangeDuringAuthentication(
    captured: Record<string, unknown>,
    whileAuthenticating: (agentLike: any) => void,
  ) {
    const root = new Uint8Array(32);
    let releaseRoot!: () => void;
    let markRootReadStarted!: () => void;
    const rootReadStarted = new Promise<void>((resolve) => { markRootReadStarted = resolve; });
    const rootGate = new Promise<void>((resolve) => { releaseRoot = resolve; });
    const chain = {
      chainId: 'otp:2043',
      getLatestMerkleRoot: async () => {
        markRootReadStarted();
        await rootGate;
        return root;
      },
      getMerkleRootCount: async () => 2n,
      getKAContextGraphId: async () => 14n,
      getContextGraphNameHash: async () => ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)),
      getLatestMerkleRootPublisher: async () => '0x2222222222222222222222222222222222222222',
      verifyKAUpdate: async () => ({
        verified: true,
        onChainMerkleRoot: root,
        blockNumber: 123,
        txIndex: 4,
        merkleRootCount: 2n,
      }),
    } as ChainAdapter;
    let agentLike!: any;
    const storeGraphScopedAsset = await captureGraphScopedStore(chain, vi.fn(), {
      onAgentLike: (created) => {
        agentLike = created;
        created.subscribedContextGraphs.set(contextGraphId, captured);
        created.persistContextGraphSyncStateStrict = vi.fn(async () => {});
      },
    });
    const pending = storeGraphScopedAsset(graphScopedStoreRequest(
      graphScopedAsset(root),
      Date.now() + 120_000,
    ));
    await rootReadStarted;
    whileAuthenticating(agentLike);
    releaseRoot();
    return { pending, agentLike };
  }

  it.each([
    // What a repeated subscribe or a catch-up readiness result stores: the
    // same admission and binding, other readiness bookkeeping.
    ['with other bookkeeping', { sharedMemorySynced: false, lastReconciledOrdinal: 3 }],
    ['with a first hosting added', { coreHosted: true }],
  ])('stores a durable asset whose row was stored again %s and the same binding during authentication', async (_what, change) => {
    const captured = { subscribed: true, syncMode: 'always-on', synced: false, onChainId: '14', metaSynced: true };
    const storedAgain = { ...captured, ...change };
    mockedMaterialize.mockImplementationOnce(async request => {
      expect(request.isCurrent?.()).toBe(true);
      return { outcome: 'applied', contentAdded: false };
    });
    const { pending, agentLike } = await storeWithRowChangeDuringAuthentication(
      captured,
      (agent) => storeAgain(agent, storedAgain),
    );

    await expect(pending).resolves.toBe('applied');
    expect(mockedMaterialize).toHaveBeenCalledOnce();
    expect(agentLike.bindSubscriptionOnChainId).not.toHaveBeenCalled();
    expect(agentLike.persistContextGraphSyncStateStrict).not.toHaveBeenCalled();
    expect(agentLike.subscribedContextGraphs.get(contextGraphId)).toBe(storedAgain);
    // The completed operation must no longer authorize escaped storage work.
    expect(mockedMaterialize.mock.calls[0]![0].isCurrent?.()).toBe(false);
  });

  it('binds the row that was stored again, not the one the store started under', async () => {
    const captured = { subscribed: true, syncMode: 'always-on', synced: false };
    const storedAgain = { ...captured, sharedMemorySynced: false };
    const { pending, agentLike } = await storeWithRowChangeDuringAuthentication(
      captured,
      (agent) => storeAgain(agent, storedAgain),
    );

    await expect(pending).resolves.toBe('applied');
    expect(agentLike.persistContextGraphSyncStateStrict).toHaveBeenCalledWith(
      contextGraphId,
      { ...storedAgain, onChainId: '14', lastReconciledOrdinal: 0 },
      'on-chain id binding',
      expect.any(Function),
    );
    expect(agentLike.bindSubscriptionOnChainId).toHaveBeenCalledOnce();
    expect(agentLike.bindSubscriptionOnChainId.mock.calls[0]![1]).toBe(storedAgain);
  });

  it.each([
    ['is no longer subscribed', (row: Record<string, unknown>) => ({ ...row, subscribed: false })],
    ['changed its lifetime', (row: Record<string, unknown>) => ({ ...row, syncMode: 'on-demand' })],
    ['is bound to another name commitment', (row: Record<string, unknown>) => ({ ...row, onChainHash: `0x${'ab'.repeat(32)}` })],
    ['lost its metadata proof', (row: Record<string, unknown>) => ({ ...row, metaSynced: false })],
    ['waits for metadata again', (row: Record<string, unknown>) => ({ ...row, pendingMeta: true })],
    ['went away', () => undefined],
  ] as const)('still refuses a durable asset whose row %s during authentication', async (_what, change) => {
    const captured = { subscribed: true, syncMode: 'always-on', synced: false, onChainId: '14', metaSynced: true };
    const { pending, agentLike } = await storeWithRowChangeDuringAuthentication(captured, (agent) => {
      const next = change(captured);
      if (next === undefined) agent.subscribedContextGraphs.delete(contextGraphId);
      else storeAgain(agent, next);
    });

    await expect(pending).rejects.toMatchObject({
      name: 'AbortError',
      message: expect.stringContaining('changed during graph-scoped store'),
    });
    expect(mockedMaterialize).not.toHaveBeenCalled();
    expect(agentLike.bindSubscriptionOnChainId).not.toHaveBeenCalled();
    expect(agentLike.persistContextGraphSyncStateStrict).not.toHaveBeenCalled();
  });

  it('still refuses a durable asset when its subscription was deleted and subscribed again during authentication', async () => {
    // A fresh, unbound subscription: its binding generation is 0, and it is 0
    // again after the subscription is deleted and the graph subscribed anew.
    const captured = { subscribed: true, syncMode: 'always-on', synced: false };
    const { pending, agentLike } = await storeWithRowChangeDuringAuthentication(captured, (agent) => {
      agent.subscribedContextGraphs.delete(contextGraphId);
      agent.contextGraphBindingState.delete(contextGraphId);
      agent.subscribedContextGraphs.set(contextGraphId, { ...captured });
    });

    await expect(pending).rejects.toMatchObject({
      name: 'AbortError',
      message: expect.stringContaining('changed during graph-scoped store'),
    });
    expect(mockedMaterialize).not.toHaveBeenCalled();
    expect(agentLike.bindSubscriptionOnChainId).not.toHaveBeenCalled();
    expect(agentLike.persistContextGraphSyncStateStrict).not.toHaveBeenCalled();
  });

  it('still refuses a row stored again with the same fields once its binding generation moved', async () => {
    const captured = { subscribed: true, syncMode: 'always-on', synced: false, onChainId: '14', metaSynced: true };
    const { pending } = await storeWithRowChangeDuringAuthentication(captured, (agent) => {
      storeAgain(agent, { ...captured });
      agent.contextGraphBindingState.bump(contextGraphId);
    });

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockedMaterialize).not.toHaveBeenCalled();
  });

  it('cancels and retries a hung root read within the graph deadline', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const signals: AbortSignal[] = [];
      const getLatestMerkleRoot = vi.fn((
        _kaId: bigint,
        options?: { signal?: AbortSignal },
      ) => new Promise<Uint8Array>((_resolve, reject) => {
        const signal = options?.signal;
        if (!signal) throw new Error('authentication root read received no abort signal');
        signals.push(signal);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }));
      const chain = {
        chainId: 'otp:2043',
        getLatestMerkleRoot,
        getMerkleRootCount: async () => 2n,
        getKAContextGraphId: async () => 14n,
      } as ChainAdapter;
      const warnings = vi.fn();
      const storeGraphScopedAsset = await captureGraphScopedStore(chain, warnings);
      const pending = storeGraphScopedAsset(graphScopedStoreRequest(
        graphScopedAsset(new Uint8Array(32)),
        Date.now() + 120_000,
      ));
      const rejection = expect(pending).rejects.toMatchObject({ code: 'RPC_TIMEOUT' });

      await vi.runAllTimersAsync();
      await rejection;
      expect(getLatestMerkleRoot).toHaveBeenCalledTimes(5);
      expect(signals).toHaveLength(5);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      expect(warnings).toHaveBeenCalledTimes(4);
      expect(mockedMaterialize).not.toHaveBeenCalled();
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it('cancels and retries a hung V1 publish provenance read within the graph deadline', async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5);
    try {
      const root = new Uint8Array(32);
      root[31] = 1;
      const signals: AbortSignal[] = [];
      const resolvePublishByTxHash = vi.fn((
        _txHash: string,
        options?: { signal?: AbortSignal },
      ) => new Promise<never>((_resolve, reject) => {
        const signal = options?.signal;
        if (!signal) throw new Error('V1 provenance read received no abort signal');
        signals.push(signal);
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }));
      const chain = {
        chainId: 'otp:2043',
        getLatestMerkleRoot: async () => root,
        getMerkleRootCount: async () => 1n,
        getKAContextGraphId: async () => 14n,
        getContextGraphNameHash: async () => ethers.keccak256(
          ethers.toUtf8Bytes(contextGraphId),
        ),
        resolvePublishByTxHash,
      } as ChainAdapter;
      const warnings = vi.fn();
      const storeGraphScopedAsset = await captureGraphScopedStore(chain, warnings);
      const pending = storeGraphScopedAsset(graphScopedStoreRequest(
        graphScopedAsset(root, 1n),
        Date.now() + 120_000,
      ));
      const rejection = expect(pending).rejects.toMatchObject({ code: 'RPC_TIMEOUT' });

      await vi.runAllTimersAsync();
      await rejection;
      expect(resolvePublishByTxHash).toHaveBeenCalledTimes(5);
      expect(signals).toHaveLength(5);
      expect(signals.every((signal) => signal.aborted)).toBe(true);
      expect(warnings).toHaveBeenCalledTimes(4);
      expect(mockedMaterialize).not.toHaveBeenCalled();
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it('does not retry deterministic chain evidence mismatches', async () => {
    const expectedRoot = new Uint8Array(32);
    const actualRoot = new Uint8Array(32);
    actualRoot[31] = 1;
    const getLatestMerkleRoot = vi.fn(async () => actualRoot);
    const warnings = vi.fn();
    const chain = {
      chainId: 'otp:2043',
      getLatestMerkleRoot,
      getMerkleRootCount: async () => 2n,
      getKAContextGraphId: async () => 14n,
    } as ChainAdapter;
    const storeGraphScopedAsset = await captureGraphScopedStore(chain, warnings);

    await expect(storeGraphScopedAsset(graphScopedStoreRequest(
      graphScopedAsset(expectedRoot),
      Date.now() + 60_000,
    ))).rejects.toMatchObject({ code: 'VM_CHAIN_ROOT_MISMATCH' });
    expect(getLatestMerkleRoot).toHaveBeenCalledTimes(1);
    expect(warnings).not.toHaveBeenCalled();
    expect(mockedMaterialize).not.toHaveBeenCalled();
  });

  it('cancels sibling chain reads when one authentication read fails early', async () => {
    const deterministicError = Object.assign(new Error('contract view reverted'), {
      code: 'CALL_EXCEPTION',
    });
    let siblingSignal: AbortSignal | undefined;
    const chain = {
      chainId: 'otp:2043',
      getLatestMerkleRoot: async () => { throw deterministicError; },
      getMerkleRootCount: (
        _kaId: bigint,
        options?: { signal?: AbortSignal },
      ) => new Promise<bigint>((_resolve, reject) => {
        siblingSignal = options?.signal;
        siblingSignal?.addEventListener(
          'abort',
          () => reject(siblingSignal?.reason),
          { once: true },
        );
      }),
      getKAContextGraphId: async () => 14n,
    } as ChainAdapter;
    const storeGraphScopedAsset = await captureGraphScopedStore(chain);

    await expect(storeGraphScopedAsset(graphScopedStoreRequest(
      graphScopedAsset(new Uint8Array(32)),
      Date.now() + 60_000,
    ))).rejects.toBe(deterministicError);
    expect(siblingSignal?.aborted).toBe(true);
    expect(mockedMaterialize).not.toHaveBeenCalled();
  });
});

describe('agent composition of the owner requests', () => {
  afterEach(() => vi.restoreAllMocks());
  /** The requests that the agent gives its runner. */
  async function dependenciesOf(agentLike: any): Promise<DurableRecoveryRunnerDependencies> {
    let given!: DurableRecoveryRunnerDependencies;
    vi.spyOn(DurableRecoveryRunner.prototype, 'run').mockImplementation(async ({ dependencies }) => {
      given = dependencies;
      return { outcome: 'terminal', result: createIncompleteDurableSyncResult(), peerResults: [], slices: 0, safeOffset: 0 };
    });
    await LifecycleSyncMethods.prototype.syncDurableRecoveryContextGraph.call(
      Object.assign(agentLike, {
        durableRecovery: new DurableRecoveryRunner(), runGraphOwnedRound: LifecycleSyncMethods.prototype.runGraphOwnedRound,
      }), contextGraphId);
    return given;
  }
  /** Both requests as the runner makes them. What the recovery layer gets for each is seen by `round` and `exact`. */
  async function requests(exactResult: { disposition: 'found' | 'incomplete'; complete: boolean } = { disposition: 'found', complete: true }) {
    const { disposition, complete } = exactResult;
    const node = { stopSignal: undefined as AbortSignal | undefined };
    const round = vi.spyOn(ownedRound, 'runGraphOwnedDurableRecovery')
      .mockImplementation(async () => ({ result: createIncompleteDurableSyncResult(), decision: { strategy: 'legacy' } }));
    const exact = vi.spyOn(exactRecovery, 'runExactRecovery')
      .mockImplementation(async () => ({ disposition, admission: 'work-started', result: { ...createIncompleteDurableSyncResult(), complete } }));
    const { executeSlice, executeExactSlice } = await dependenciesOf({ node, store: {}, config: { durableSyncEnabled: true } });
    return { executeSlice, executeExactSlice: executeExactSlice!, round, exact, node, admission: new DurableSyncAdmissionBoundary() };
  }
  /** What every request is bound to: the graph, the agent's capabilities and an authority of its own. */
  const bound = { host: expect.objectContaining({ owner: expect.anything() }), authority: expect.anything(),
    ctx: expect.objectContaining({ operationName: 'sync' }), remotePeerId: 'peer', contextGraphId };
  it('makes each round with its own input, admission boundary, capabilities and authority, and the current shutdown signal', async () => {
    const h = await requests();
    for (const requesterScope of ['durable-recovery-meta:first', 'durable-recovery-meta:second']) {
      const recovery = { meta: { requesterScope }, holdings: {} } as unknown as GraphOwnedDurableRecoveryRequest['recovery'];
      const admission = new DurableSyncAdmissionBoundary();
      h.node.stopSignal = new AbortController().signal;
      expect(await h.executeSlice('peer', recovery, admission)).toMatchObject({ decision: { strategy: 'legacy' } });
      expect(h.round).toHaveBeenLastCalledWith({ ...bound, recovery, admission, options: {
        stopOnBackoffWorthyFailure: true, totalTimeoutMs: DURABLE_RECOVERY_HARD_TIMEOUT_MS, settlementSliceTimeoutMs: 120_000,
        signal: h.node.stopSignal, priority: FOREGROUND_CATCHUP_SYNC_PRIORITY, source: 'vm-recovery',
      } });
      const given = h.round.mock.lastCall![0];
      expect(given.recovery).toBe(recovery);
      expect(given.admission).toBe(admission);
      expect(given.options!.signal).toBe(h.node.stopSignal);
    }
    const [first, second] = h.round.mock.calls.map(([request]) => request);
    expect(second!.host).not.toBe(first!.host);
    expect(second!.authority).not.toBe(first!.authority);
  });
  it('makes each exact request with its own assets, admission boundary, capabilities and authority, and the current shutdown signal', async () => {
    const h = await requests();
    for (const assetUals of [[ual], [ual.replace('/1', '/2')]]) {
      const admission = new DurableSyncAdmissionBoundary();
      h.node.stopSignal = new AbortController().signal;
      expect(await h.executeExactSlice('peer', assetUals, admission)).toEqual({ selection: 'complete',
        diagnostics: expect.not.objectContaining({ complete: expect.anything() }) });
      expect(h.exact).toHaveBeenLastCalledWith({ ...bound, admission,
        policy: exactAssetFetchSessionPolicy(createUalOnlyExactAssetSelection(assetUals)),
        options: { signal: h.node.stopSignal, totalTimeoutMs: DURABLE_RECOVERY_HARD_TIMEOUT_MS } });
      const given = h.exact.mock.lastCall![0];
      expect(given.policy.selection).toMatchObject({ kind: 'ual-only', assetUals });
      expect(given.admission).toBe(admission);
      expect(given.options.signal).toBe(h.node.stopSignal);
    }
    const [first, second] = h.exact.mock.calls.map(([request]) => request);
    expect(second!.host).not.toBe(first!.host);
    expect(second!.authority).not.toBe(first!.authority);
  });
  it.each([['incomplete', true], ['found', false]] as const)('does not complete %s / stored=%s', async (disposition, complete) => {
    const h = await requests({ disposition, complete });
    expect((await h.executeExactSlice('peer', [ual], h.admission)).selection).toBe('incomplete');
  });
  it('preserves a failed exact request', async () => {
    const h = await requests();
    h.exact.mockRejectedValueOnce(new Error('transport failed'));
    await expect(h.executeExactSlice('peer', [ual], h.admission)).rejects.toThrow('transport failed');
  });

  /** What the node's admission does with a request: it fails, runs the work, or has no free slot. */
  const slots = {
    failing: async () => { throw new Error('local failure'); },
    free: async (...[, , , , work, options]: Parameters<LifecycleSyncMethods['runContextGraphSyncWithBackpressure']>) => {
      options?.onWorkStarted?.();
      return work();
    },
    taken: async () => { throw new SyncBackpressureBusyError('busy'); },
  };
  it.each([
    { request: 'round', slot: 'failing', admission: 'not-started', runs: 0, failure: 'local failure' },
    { request: 'round', slot: 'free', admission: 'work-started', runs: 1, failure: 'peer reset' },
    { request: 'round', slot: 'taken', admission: 'local-admission-deferred', runs: 0, failure: undefined },
    { request: 'exact', slot: 'failing', admission: 'not-started', runs: 0, failure: 'local failure' },
    { request: 'exact', slot: 'free', admission: 'work-started', runs: 1, failure: 'peer reset' },
    { request: 'exact', slot: 'taken', admission: 'local-admission-deferred', runs: 0, failure: undefined },
  ] as const)('tells the runner of a $request request at a $slot slot: $admission, also when it throws', async (expected) => {
    const work = async () => { throw new Error('peer reset'); };
    const runs = expected.request === 'round' ? vi.spyOn(recoveryGraph, 'runAdmittedGraphOwnedDurableGraph').mockImplementation(work)
      : vi.spyOn(recoveryGraph, 'runAdmittedDurableGraph').mockImplementation(work);
    const { executeSlice, executeExactSlice } = await dependenciesOf({
      store: {}, config: {}, node: {}, log: { info: () => {}, warn: () => {}, debug: () => {} },
      runContextGraphSyncWithBackpressure: slots[expected.slot],
      canUseLegacyDurableSyncForContextGraphV1: async () => true,
    });
    const { admission, result: { failure } } = await runRecoveryRequest<{ failure?: string }>(async (boundary) => {
      if (expected.request === 'exact') await executeExactSlice!('peer', [ual], boundary);
      else await executeSlice('peer', { meta: { requesterScope: 'durable-recovery-meta:composition' }, holdings: {} }, boundary);
      return {};
    }, (error) => ({ failure: (error as Error).message }));
    expect({ admission, failure, runs: runs.mock.calls.length })
      .toEqual({ admission: expected.admission, failure: expected.failure, runs: expected.runs });
  });
});
