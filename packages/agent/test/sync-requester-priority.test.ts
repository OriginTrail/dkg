import { describe, expect, it } from 'vitest';
import { createOperationContext, PROTOCOL_SYNC_CHANGELOG, syncProgressUsage, SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';
import {
  runDurableSync,
  type DurableSyncFetchRequest,
} from '../src/sync/requester/durable-sync.js';
import { uniformDurableSyncBudget } from './durable-sync-test-helpers.js';
import { runSharedMemorySync } from '../src/sync/requester/shared-memory-sync.js';
import { runOrderedContextGraphSyncs } from '../src/sync/requester/ordered-sync.js';
import {
  resolveSyncGlobalBackpressure,
  SyncBackpressureBusyError,
  withGlobalSyncBackpressure,
} from '../src/sync/backpressure.js';
import { syncPriorityClass } from '../src/sync/policy.js';
import { LifecycleSyncMethods } from '../src/dkg-agent-lifecycle.js';
import { toSyncTransportFailureError } from '../src/sync/error-tags.js';
import { createSwmTargetExecutorSessionFactoryForTest } from
  './_helpers/swm-target-executor-session-fixture.js';

const ctx = createOperationContext('sync');
const noop = () => {};

function page(contextGraphId: string, phase: string) {
  return {
    quads: [],
    bytesReceived: 0,
    resumedFromOffset: 0,
    nextOffset: 0,
    checkpointKey: `${contextGraphId}:${phase}`,
    completed: true,
    timedOut: false,
  };
}

function durableContext(contextGraphIds: string[]) {
  return {
    ctx,
    remotePeerId: 'peer',
    contextGraphIds,
    durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 1_000),
    fetchSyncPages: async ({
      contextGraphId,
      phase,
    }: DurableSyncFetchRequest) => page(contextGraphId, phase),
    processDurableBatchInWorker: async () => ({
      verifiedData: [], verifiedMeta: [], totalFetchedDataQuads: 0, totalFetchedMetaQuads: 0,
      rejectedKcs: 0, emptyResponses: 1, metaOnlyResponses: 0, dataRejectedMissingMeta: 0,
    }),
    storeInsert: async () => {},
    deleteCheckpoint: noop,
    setCheckpoint: noop,
    logInfo: noop,
    logWarn: noop,
    logDebug: noop,
  };
}

function lifecycleAgent(
  priorities: Record<string, number>,
  runAdmission: (contextGraphId: string, work: () => Promise<unknown>) => Promise<unknown>,
) {
  return {
    config: { syncContextGraphPriorities: priorities },
    createContextGraphSyncDeadline: () => Date.now() + 1_000,
    createGraphScopedAuthenticationDeadline: () => Date.now() + 1_000,
    fetchSyncPages: async (
      _ctx: unknown,
      _peer: string,
      contextGraphId: string,
      _swm: boolean,
      phase: 'data' | 'meta',
    ) => ({
      ...page(contextGraphId, phase),
      quads: phase === 'data'
        ? [{
            subject: `urn:${contextGraphId}`,
            predicate: 'urn:predicate',
            object: 'urn:object',
            graph: 'urn:graph',
          }]
        : [],
    }),
    processDurableBatchInWorker: async (dataQuads: unknown[], metaQuads: unknown[]) => ({
      verifiedData: dataQuads,
      verifiedMeta: metaQuads,
      totalFetchedDataQuads: dataQuads.length,
      totalFetchedMetaQuads: metaQuads.length,
      rejectedKcs: 0,
      emptyResponses: 0,
      metaOnlyResponses: 0,
      dataRejectedMissingMeta: 0,
    }),
    insertSyncedQuadsAndInvalidateListCache: async () => {},
    syncCheckpoints: new Map(),
    runLegacyDurableSyncForContextGraph: LifecycleSyncMethods.prototype.runLegacyDurableSyncForContextGraph,
    runContextGraphSyncWithBackpressure: async (
      _ctx: unknown,
      contextGraphId: string,
      _lane: string,
      _label: string,
      work: () => Promise<unknown>,
    ) => runAdmission(contextGraphId, work),
    log: { info: noop, warn: noop, debug: noop },
  };
}

describe('requester per-CG priority admission', () => {
  it('wires configured priority order through the durable lifecycle admission boundary', async () => {
    const admissions: string[] = [];
    const agent = lifecycleAgent(
      { high: 100, low: -10 },
      async (contextGraphId, work) => {
        admissions.push(contextGraphId);
        return work();
      },
    );

    await (LifecycleSyncMethods.prototype.runLegacyDurableSync as any).call(
      agent,
      ctx,
      'peer',
      ['low', 'high', 'default'],
    );

    expect(admissions).toEqual(['high', 'default', 'low']);
  });

  it('admits system Context Graphs last so their failures cannot starve user graphs', async () => {
    // System graphs are the observed poison transfers in the per-peer fanout,
    // and the fanout stops on the first failure — so they must run after every
    // user graph even when the agent config never mentions them. An explicit
    // operator entry (0 here) restores ordinary scheduling.
    const admissions: string[] = [];
    const agent = lifecycleAgent(
      { [SYSTEM_CONTEXT_GRAPHS.ONTOLOGY]: 0 },
      async (contextGraphId, work) => {
        admissions.push(contextGraphId);
        return work();
      },
    );

    await (LifecycleSyncMethods.prototype.runLegacyDurableSync as any).call(
      agent,
      ctx,
      'peer',
      [SYSTEM_CONTEXT_GRAPHS.AGENTS, 'user-a', SYSTEM_CONTEXT_GRAPHS.ONTOLOGY, 'user-b'],
    );

    expect(admissions).toEqual([
      'user-a', SYSTEM_CONTEXT_GRAPHS.ONTOLOGY, 'user-b', SYSTEM_CONTEXT_GRAPHS.AGENTS,
    ]);
  });

  it('preserves completed durable progress when a later admission is deferred', async () => {
    const admissions: string[] = [];
    const agent = lifecycleAgent({}, async (contextGraphId, work) => {
      admissions.push(contextGraphId);
      if (contextGraphId === 'second') {
        throw new SyncBackpressureBusyError('queue full');
      }
      return work();
    });

    const summary = await (LifecycleSyncMethods.prototype.runLegacyDurableSync as any).call(
      agent,
      ctx,
      'peer',
      ['first', 'second', 'third'],
    );

    expect(admissions).toEqual(['first', 'second']);
    expect(summary.insertedDataTriples).toBe(1);
    expect(summary.insertedTriples).toBe(1);
    expect(summary.deferredBackpressure).toBe(1);
    expect(summary.failedPeers).toBe(0);
    expect(summary.backoffWorthyFailures).toBe(0);
    expect(summary.complete).toBe(false);
  });

  it.each([
    ['summary with diagnostics', 'summary', 'queue_full', 'slots=full', 0],
    ['summary without diagnostics', 'summary', 'queue_full', undefined, 0],
    ['logged without diagnostics', 'logged', 'queue_full', undefined, 0],
    ['unreported with diagnostics', 'not-reported', 'queue_full', 'slots=full', 1],
    ['displaced with diagnostics', 'not-reported', 'displaced', 'slots=full', 1],
    ['timed out', 'not-reported', 'queue_timeout', undefined, 1],
  ] as const)('logs a durable deferral %s according to its reporting disposition', async (_case, reported, reason, state, count) => {
    const lines: string[] = [];
    const refusal = Object.assign(new SyncBackpressureBusyError('busy', reason, state), { reported });
    const agent = lifecycleAgent({}, async (contextGraphId, work) => {
      if (contextGraphId === 'second') throw new Error('wrapped refusal', { cause: refusal });
      return work();
    });
    (agent.log as { info: (ctx: unknown, message: string) => void }).info = (_ctx, message) => { lines.push(message); };
    syncProgressUsage.reset();
    const summary = await (LifecycleSyncMethods.prototype.runLegacyDurableSync as any).call(agent, ctx, 'peer', ['first', 'second']);
    expect(summary.deferredBackpressure).toBe(1);
    // Counted for the `sync_progress` line whoever reported it, once, for the graph that was put off.
    expect(syncProgressUsage.take()).toMatchObject({ durableDeferrals: 1, deferredGraphs: 1 });
    expect(lines.filter((line) => line.startsWith('Deferring'))).toEqual(count === 0 ? [] : [
      'Deferring durable sync at CG second due to local backpressure: busy',
    ]);
  });

  it.each(['summary', 'logged', 'not-reported'] as const)('marks changelog admission pressure deferred without routing that graph to legacy, and counts it once: %s', async (reported) => {
    const admissions: string[] = [];
    const lines: string[] = [];
    const emptyResult = {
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
      emptyResponses: 0,
      metaOnlyResponses: 0,
      dataRejectedMissingMeta: 0,
      rejectedKcs: 0,
      failedPeers: 0,
      failedPhases: 0,
      deniedPhases: 0,
      backoffWorthyFailures: 0,
      deferredBackpressure: 0,
    };
    const agent = {
      config: { syncContextGraphPriorities: {} },
      getPeerProtocols: async () => [PROTOCOL_SYNC_CHANGELOG],
      isPrivateContextGraph: async () => false,
      runContextGraphSyncWithBackpressure: async (
        _ctx: unknown,
        contextGraphId: string,
        _lane: string,
        _label: string,
        work: () => Promise<unknown>,
      ) => {
        admissions.push(contextGraphId);
        if (contextGraphId === 'second') {
          throw Object.assign(new SyncBackpressureBusyError('queue full'), { reported });
        }
        return work();
      },
      runChangelogSyncForCg: async () => ({ ...emptyResult, completedPhases: 1 }),
      log: { info: (_ctx: unknown, message: string) => { lines.push(message); }, warn: noop },
    };
    syncProgressUsage.reset();

    const lane = await (LifecycleSyncMethods.prototype.runChangelogLane as any).call(
      agent,
      ctx,
      'peer',
      ['first', 'second', 'third'],
    );

    expect(admissions).toEqual(['first', 'second']);
    expect(lane.result.completedPhases).toBe(1);
    expect(lane.result.deferredBackpressure).toBe(1);
    expect(lane.remainingLegacyCgs).toEqual([]);
    expect(syncProgressUsage.take()).toMatchObject({ durableDeferrals: 1, deferredGraphs: 1 });
    // This lane has its line in every case, as before.
    expect(lines).toEqual(['Deferring changelog sync at CG second due to local backpressure: queue full']);
  });

  it('preserves completed shared-memory progress when a later admission is deferred', async () => {
    const admissions: string[] = [];
    const warnings: string[] = [];
    const contextGraphIds = ['first', 'second', 'third'];
    let createTargetExecutorSession:
      | ReturnType<typeof createSwmTargetExecutorSessionFactoryForTest>
      | undefined;
    const agent = {
      config: { syncContextGraphPriorities: {} },
      store: {},
      listSubGraphs: async () => [],
      createContextGraphSyncDeadline: () => Date.now() + 1_000,
      fetchSyncPages: async (
        _ctx: unknown,
        _peer: string,
        contextGraphId: string,
        _swm: boolean,
        phase: string,
      ) => ({
        ...page(contextGraphId, phase),
        nextOffset: 1,
      }),
      getOrCreateSyncVerifyWorker: () => ({
        processSharedMemoryBatch: async () => ({
          verifiedData: [],
          verifiedMeta: [],
          totalFetchedDataQuads: 0,
          totalFetchedMetaQuads: 0,
          droppedDataTriples: 0,
          emptyResponses: 1,
          entityCreators: [],
        }),
      }),
      runContextGraphSyncWithBackpressure: async (
        _ctx: unknown,
        contextGraphId: string,
        _lane: string,
        _label: string,
        work: () => Promise<unknown>,
      ) => {
        admissions.push(contextGraphId);
        if (contextGraphId === 'second') {
          throw new SyncBackpressureBusyError('queue full');
        }
        return work();
      },
      syncCheckpoints: new Map(),
      workspaceOwnedEntities: new Map(),
      log: {
        info: noop,
        warn: (_ctx: unknown, message: string) => warnings.push(message),
        debug: noop,
      },
      resolveRfc64CompleteSwmProviderPeerIdsV1: () => [],
      resolveRfc64CatalogReceiverAuthorityV1: () => ({ legacySyncAllowed: true }),
      rfc64LegacySwmGossipAllowedForContextGraph: () => true,
      createSwmTargetExecutorSessionV1: () => {
        createTargetExecutorSession ??=
          createSwmTargetExecutorSessionFactoryForTest(agent as never);
        return createTargetExecutorSession();
      },
      syncSharedMemoryFromPeerDetailedExecution:
        LifecycleSyncMethods.prototype.syncSharedMemoryFromPeerDetailedExecution,
    };

    const summary = await (
      LifecycleSyncMethods.prototype.syncSharedMemoryFromPeerDetailed as any
    ).call(agent, 'peer', contextGraphIds, {
      sharedMemorySyncPlan: {
        targets: contextGraphIds.map((contextGraphId) => ({
          contextGraphId,
          lane: 'selected-public',
        })),
      },
    });

    expect(admissions).toEqual(['first', 'second']);
    expect(warnings).toEqual([]);
    expect(summary.completedPhases).toBe(2);
    expect(summary.checkpointAdvances).toBe(2);
    expect(summary.deferredBackpressure).toBe(1);
    expect(summary.failedPeers).toBe(0);
    expect(summary.backoffWorthyFailures).toBe(0);
  });

  it.each([
    {
      name: 'counts several failed Context Graphs from one remote as one failed peer',
      failure: () => toSyncTransportFailureError(new Error('the peer went away')),
      counters: { failedPeers: 1, failedPhases: 0, deniedPhases: 0, backoffWorthyFailures: 2 },
    },
    {
      name: 'counts each refused Context Graph as denied, with no reason to pause the peer',
      failure: (graphId: string) => Object.assign(
        new Error(`Sync denied by peer for "${graphId}" (meta)`), { syncDenied: true },
      ),
      counters: { failedPeers: 0, failedPhases: 0, deniedPhases: 2, backoffWorthyFailures: 0 },
    },
    {
      name: 'counts each local error as a failed phase and does not put it on the peer',
      failure: () => new Error('local lookup failed'),
      counters: { failedPeers: 0, failedPhases: 2, deniedPhases: 0, backoffWorthyFailures: 0 },
    },
  ])('$name', async ({ failure, counters }) => {
    // Words that a broken connection's message has too.
    const contextGraphIds = ['closed-beta', 'presets'];
    let createTargetExecutorSession:
      | ReturnType<typeof createSwmTargetExecutorSessionFactoryForTest>
      | undefined;
    const agent = {
      config: { syncContextGraphPriorities: {} },
      store: {},
      listSubGraphs: async () => [],
      fetchSyncPages: async (_ctx: unknown, _peerId: string, graphId: string) => { throw failure(graphId); },
      createContextGraphSyncDeadline: () => Date.now() + 1_000,
      runContextGraphSyncWithBackpressure: async (
        _ctx: unknown,
        _contextGraphId: string,
        _lane: string,
        _label: string,
        work: () => Promise<unknown>,
      ) => work(),
      syncCheckpoints: new Map(),
      workspaceOwnedEntities: new Map(),
      log: { info: noop, warn: noop, debug: noop },
      resolveRfc64CompleteSwmProviderPeerIdsV1: () => [],
      rfc64LegacySwmGossipAllowedForContextGraph: () => true,
      createSwmTargetExecutorSessionV1: () => {
        createTargetExecutorSession ??=
          createSwmTargetExecutorSessionFactoryForTest(agent as never);
        return createTargetExecutorSession();
      },
      syncSharedMemoryFromPeerDetailedExecution:
        LifecycleSyncMethods.prototype.syncSharedMemoryFromPeerDetailedExecution,
    };

    const summary = await (
      LifecycleSyncMethods.prototype.syncSharedMemoryFromPeerDetailed as any
    ).call(agent, 'peer', contextGraphIds, {
      sharedMemorySyncPlan: {
        targets: contextGraphIds.map((contextGraphId) => ({
          contextGraphId,
          lane: 'ordinary-private',
        })),
      },
    });

    expect(summary).toMatchObject(counters);
  });

  it('runs a mixed durable list in the supplied stable priority order', async () => {
    const admissions: string[] = [];
    await runOrderedContextGraphSyncs({
      work: ['high-a', 'high-b', 'default', 'low'].map((contextGraphId) => ({
        contextGraphId,
        lane: 'durable' as const,
        operationId: contextGraphId,
        run: async () => {
          await runDurableSync(durableContext([contextGraphId]));
          return 0;
        },
      })),
      emptyResult: () => 0,
      runWithAdmission: async (item, work) => {
        admissions.push(item.contextGraphId);
        return work();
      },
      merge: (summary) => summary,
      markDeferred: (summary) => summary,
    });
    expect(admissions).toEqual(['high-a', 'high-b', 'default', 'low']);
  });

  it('runs a mixed SWM list in the supplied stable priority order', async () => {
    const admissions: string[] = [];
    await runOrderedContextGraphSyncs({
      work: ['high-a', 'high-b', 'default', 'low'].map((contextGraphId) => ({
        contextGraphId,
        lane: 'shared_memory' as const,
        operationId: contextGraphId,
        run: async () => {
          await runSharedMemorySync({
            mode: { kind: 'ordinary' },
            ctx,
            remotePeerId: 'peer',
            contextGraphIds: [contextGraphId],
            createContextGraphSyncDeadline: () => Date.now() + 1_000,
            fetchSyncPages: async (_ctx, _peer, id, _swm, phase) => page(id, phase),
            processSharedMemoryBatch: async () => ({
              verifiedData: [], verifiedMeta: [], totalFetchedDataQuads: 0, totalFetchedMetaQuads: 0,
              droppedDataTriples: 0, emptyResponses: 1, entityCreators: [],
            }),
            ensureContextGraph: async () => {},
            storeInsert: async () => {},
            deleteCheckpoint: noop,
            setCheckpoint: noop,
            ensureOwnedMap: () => new Map(),
            logInfo: noop,
            logWarn: noop,
            logDebug: noop,
          });
          return 0;
        },
      })),
      emptyResult: () => 0,
      runWithAdmission: async (item, work) => {
        admissions.push(item.contextGraphId);
        return work();
      },
      merge: (summary) => summary,
      markDeferred: (summary) => summary,
    });
    expect(admissions).toEqual(['high-a', 'high-b', 'default', 'low']);
  });

  it('lets a later high-priority single-CG job start before a batch low-priority tail', async () => {
    const policy = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 4 });
    const priorities: Record<string, number> = { 'low-1': -10, 'low-2': -10, high: 100 };
    const starts: string[] = [];
    let releaseLowOne!: () => void;
    let lowOneBlocked = true;
    const runContextGraphSync = <T>(contextGraphId: string, work: () => Promise<T>) => {
      const priority = priorities[contextGraphId] ?? 0;
      return withGlobalSyncBackpressure({
        policy,
        ctx,
        label: contextGraphId,
        contextGraphId,
        priority,
        priorityClass: syncPriorityClass(priority),
      }, async () => {
        starts.push(contextGraphId);
        return work();
      });
    };
    const runBatch = (contextGraphIds: string[]) => runOrderedContextGraphSyncs({
      work: contextGraphIds.map((contextGraphId) => ({
        contextGraphId,
        lane: 'durable' as const,
        operationId: contextGraphId,
        run: async () => {
          await runDurableSync({
            ...durableContext([contextGraphId]),
            fetchSyncPages: async ({
              contextGraphId: id,
              phase,
            }: DurableSyncFetchRequest) => {
              if (id === 'low-1' && phase === 'meta' && lowOneBlocked) {
                await new Promise<void>((resolve) => { releaseLowOne = resolve; });
                lowOneBlocked = false;
              }
              return page(id, phase);
            },
          });
          return 0;
        },
      })),
      priorities,
      emptyResult: () => 0,
      runWithAdmission: (item, work) => runContextGraphSync(item.contextGraphId, work),
      merge: (summary) => summary,
      markDeferred: (summary) => summary,
    });
    const batch = runBatch(['low-1', 'low-2']);
    while (!starts.includes('low-1')) await new Promise((resolve) => setTimeout(resolve, 0));
    const high = runBatch(['high']);
    await new Promise((resolve) => setTimeout(resolve, 0));
    releaseLowOne();
    await Promise.all([batch, high]);
    expect(starts).toEqual(['low-1', 'high', 'low-2']);
  });
});
