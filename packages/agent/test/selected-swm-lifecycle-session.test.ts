import { describe, expect, it, vi } from 'vitest';
import { DKGEvent, TypedEventBus, contextGraphWorkspaceMetaGraphUri } from '@origintrail-official/dkg-core';
import type { SharedMemorySyncResult } from '../src/dkg-agent-types.js';
import { classifySharedMemoryFreshness } from '../src/sync/shared-memory-freshness.js';
import { SELECTED_SWM_COVERED_RETRY_BUDGET_MS } from '../src/sync/selected-swm-continuation.js';
import {
  DKG,
  PEER,
  callSelectedSharedMemoryFromPeerDetailed,
  callSelectedSharedMemorySummary,
  callSyncSharedMemoryFromPeerDetailed,
  createSelectedSwmLifecycleHarness,
  snapshotManifest,
} from './selected-swm-test-helpers.js';

describe('selected RFC-64 SWM lifecycle retained sessions', () => {
  it('releases retained prefixes on node-lifecycle cleanup', async () => {
    const publicCg = 'selected-cross-outer-node-close';
    const manifest = snapshotManifest(publicCg, 2);
    const previousBudget = process.env.DKG_SWM_CATCHUP_PASS_BUDGET_MS;
    process.env.DKG_SWM_CATCHUP_PASS_BUDGET_MS = '0';
    const harness = createSelectedSwmLifecycleHarness({
      contextGraphs: { public: publicCg },
      manifest,
      clock: { now: () => 1_000, deadline: () => 1_001 },
      metaPages: [
        {
          quads: manifest.meta.slice(0, 2),
          resumedFromOffset: 0,
          nextOffset: 2,
          completed: false,
          timedOut: true,
        },
        {
          quads: manifest.meta,
          resumedFromOffset: 0,
          nextOffset: manifest.meta.length,
          completed: true,
          timedOut: false,
        },
      ],
    });
    const plan = {
      targets: [{ contextGraphId: publicCg, lane: 'selected-public' as const }],
    };

    try {
      await callSelectedSharedMemorySummary(harness.agent, [publicCg], {
        selectedSwmPriority: true,
        recoveryTargets: plan.targets,
      });
      await harness.agent.closeSelectedSwmMetaTransfers();
      await callSelectedSharedMemorySummary(harness.agent, [publicCg], {
        selectedSwmPriority: true,
        recoveryTargets: plan.targets,
      });

      expect(harness.probes.metaRequesterScopes).toHaveLength(2);
      expect(harness.probes.metaRequesterScopes[1]).not.toBe(
        harness.probes.metaRequesterScopes[0],
      );
      expect(harness.probes.processedMetaBatches).toEqual([manifest.meta]);
    } finally {
      if (previousBudget === undefined) {
        delete process.env.DKG_SWM_CATCHUP_PASS_BUDGET_MS;
      } else {
        process.env.DKG_SWM_CATCHUP_PASS_BUDGET_MS = previousBudget;
      }
      await harness.close();
    }
  });

  it('resolves a completed metadata continuation while a later snapshot yield remains active', async () => {
    const publicCg = 'selected-metadata-complete-snapshot-incomplete';
    const manifest = snapshotManifest(publicCg, 2);
    const firstPrefix = manifest.meta.slice(0, 3);
    const finalSuffix = manifest.meta.slice(3);
    let wallNow = 1_000;
    const previousMaxPasses = process.env.DKG_SWM_CATCHUP_MAX_PASSES;
    process.env.DKG_SWM_CATCHUP_MAX_PASSES = '2';
    const harness = createSelectedSwmLifecycleHarness({
      contextGraphs: { public: publicCg },
      manifest,
      clock: { now: () => wallNow, deadline: () => wallNow + 1 },
      metaPages: [
        {
          quads: firstPrefix,
          resumedFromOffset: 0,
          nextOffset: firstPrefix.length,
          completed: false,
          timedOut: true,
        },
        {
          quads: finalSuffix,
          resumedFromOffset: firstPrefix.length,
          nextOffset: manifest.meta.length,
          completed: true,
          timedOut: false,
        },
      ],
      onSnapshotRead: ({ publicAdmission, snapshotRead }) => {
        if (publicAdmission === 2 && snapshotRead === 1) wallNow += 120_000;
      },
    });

    const eventBus = new TypedEventBus();
    const events: unknown[] = [];
    eventBus.on(DKGEvent.MEMORY_GRAPH_CHANGED, event => { events.push(event); });
    // Preserve the real admission and continuation plan. The fixture's
    // snapshot lane times out, so model one independent metadata insertion
    // reported by the executor only on the continuation.
    const create = harness.agent.createSwmTargetExecutorSessionV1;
    let rounds = 0;
    harness.agent.createSwmTargetExecutorSessionV1 = () => {
      const session = create();
      const run = session.syncPublicTarget.bind(session);
      vi.spyOn(session, 'syncPublicTarget').mockImplementation(async input => {
        const result = await run(input);
        return ++rounds === 2 ? { ...result, insertedMetaTriples: 1, insertedTriples: 1 } : result;
      });
      return session;
    };
    Object.assign(harness.agent, { eventBus });
    try {
      const summary = await callSelectedSharedMemorySummary(
        harness.agent,
        [publicCg],
        {
          selectedSwmPriority: true,
          priority: 2_000,
          recoveryTargets: [{ contextGraphId: publicCg, lane: 'selected-public' }],
        },
      );

      expect(events).toEqual([expect.objectContaining({
        contextGraphId: publicCg, layers: ['swm'], source: 'sync', refreshOnly: true,
      })]);
      expect(summary.continuationPasses).toBe(1);
      expect(summary.metadataContinuationYields).toBe(1);
      expect(summary.timedOutPhases).toBe(1);
      expect(summary.resolvedMetadataContinuationYields).toBe(1);
      expect(summary.snapshotPlaneIncomplete).toBe(1);
      expect(summary.failedPhases).toBe(1);
      expect(summary.resolvedSnapshotPlaneIncomplete).toBe(0);
      const freshness = classifySharedMemoryFreshness(summary);
      expect(freshness.timedOut).toBe(false);
      expect(freshness.backoffWorthyFailure).toBe(false);
      expect(freshness.phaseFailed).toBe(true);
    } finally {
      if (previousMaxPasses === undefined) {
        delete process.env.DKG_SWM_CATCHUP_MAX_PASSES;
      } else {
        process.env.DKG_SWM_CATCHUP_MAX_PASSES = previousMaxPasses;
      }
      await harness.close();
    }
  });

  it('grants the newly capable snapshot domain a pass after an empty metadata EOF page', async () => {
    const publicCg = 'selected-empty-meta-eof-before-snapshots';
    const manifest = snapshotManifest(publicCg, 3);
    let wallNow = 1_000;
    const harness = createSelectedSwmLifecycleHarness({
      contextGraphs: { public: publicCg },
      manifest,
      clock: { now: () => wallNow, deadline: () => wallNow + 1 },
      metaPages: [
        {
          // The first pass retained the entire manifest, but did not receive
          // the responder EOF marker before its bounded deadline.
          quads: manifest.meta,
          resumedFromOffset: 0,
          nextOffset: manifest.meta.length,
          completed: false,
          timedOut: true,
        },
        {
          // Exact empty EOF tail. Metadata is now complete, but this pass has
          // no time left to begin the newly discovered snapshot domain.
          quads: [],
          resumedFromOffset: manifest.meta.length,
          nextOffset: manifest.meta.length,
          completed: true,
          timedOut: false,
        },
      ],
      onMetaFetch: ({ fetch }) => {
        if (fetch === 2) wallNow += 120_000;
      },
    });

    try {
      const summary = await callSelectedSharedMemorySummary(
        harness.agent,
        [publicCg],
        {
          selectedSwmPriority: true,
          priority: 2_000,
          recoveryTargets: [{ contextGraphId: publicCg, lane: 'selected-public' }],
        },
      );

      expect(harness.probes.metaFetches()).toBe(2);
      expect(harness.probes.publicAdmissions()).toBe(3);
      expect(harness.probes.snapshotReads()).toBe(3);
      expect(summary.continuationPasses).toBe(2);
      expect(summary.metadataContinuationYields).toBe(1);
      expect(summary.resolvedMetadataContinuationYields).toBe(1);
      expect(summary.snapshotPlaneIncomplete).toBe(1);
      expect(summary.resolvedSnapshotPlaneIncomplete).toBe(1);
      expect(summary.swmCoverage).toMatchObject({
        snapshotsResolved: 3,
        snapshotsTotal: 3,
        missingCount: 0,
      });
      expect(classifySharedMemoryFreshness(summary)).toMatchObject({
        phaseFailed: false,
        timedOut: false,
        backoffWorthyFailure: false,
      });
    } finally {
      await harness.close();
    }
  });

  it('reads the manifest again when the kept one names a snapshot the peer no longer serves', async () => {
    // A Core keeps a copy of an asset it signed a StorageACK for, and its
    // manifest names the copy's snapshot. Once the asset is in Verified Memory
    // the Core drops the copy. A member that read the manifest before then
    // must not keep asking for that snapshot from the manifest it kept.
    const publicCg = 'selected-kept-manifest-names-a-dropped-snapshot';
    const manifest = snapshotManifest(publicCg, 1);
    const harness = createSelectedSwmLifecycleHarness({
      contextGraphs: { public: publicCg },
      manifest: { meta: manifest.meta, payloadByRef: new Map() },
      clock: { now: () => 1_000, deadline: () => 61_000 },
      metaPages: [
        {
          quads: manifest.meta,
          resumedFromOffset: 0,
          nextOffset: manifest.meta.length,
          completed: true,
          timedOut: false,
        },
        // The copy is gone: the peer's manifest is empty now.
        {
          quads: [],
          resumedFromOffset: 0,
          nextOffset: 0,
          completed: true,
          timedOut: false,
        },
      ],
      snapshotAnswer: () => [],
    });
    const options = {
      selectedSwmPriority: true,
      recoveryTargets: [{ contextGraphId: publicCg, lane: 'selected-public' as const }],
    };

    try {
      // The first job reads the manifest, and its continuation pass replays
      // it: the snapshot is asked for twice and never served.
      const first = await callSelectedSharedMemorySummary(harness.agent, [publicCg], options);
      expect(harness.probes.metaFetches()).toBe(1);
      expect(first.continuationPasses).toBe(1);
      expect(harness.probes.snapshotFetches).toHaveLength(2);
      expect(first.swmCoverage).toMatchObject({ snapshotsResolved: 0, snapshotsTotal: 1 });
      expect(classifySharedMemoryFreshness(first).phaseFailed).toBe(true);

      // The next job reads the peer's current manifest instead of the kept one.
      const second = await callSelectedSharedMemorySummary(harness.agent, [publicCg], options);
      expect(harness.probes.metaFetches()).toBe(2);
      expect(harness.probes.snapshotFetches).toHaveLength(2);
      expect(classifySharedMemoryFreshness(second).phaseFailed).toBe(false);
    } finally {
      await harness.close();
    }
  });

  it('treats a responder restart as a new progress generation and completes its replacement prefix', async () => {
    const publicCg = 'selected-restarted-metadata-generation';
    const manifest = snapshotManifest(publicCg, 3);
    const harness = createSelectedSwmLifecycleHarness({
      contextGraphs: { public: publicCg },
      manifest,
      clock: { now: () => 1_000, deadline: () => 1_001 },
      metaPages: [
        {
          quads: manifest.meta.slice(0, 2),
          resumedFromOffset: 0,
          nextOffset: 14_000,
          completed: false,
          timedOut: true,
        },
        {
          quads: manifest.meta.slice(0, 2),
          resumedFromOffset: 0,
          nextOffset: 5_000,
          completed: false,
          timedOut: true,
        },
        {
          quads: manifest.meta.slice(2),
          resumedFromOffset: 5_000,
          nextOffset: 19_000,
          completed: true,
          timedOut: false,
        },
      ],
    });

    try {
      const summary = await callSelectedSharedMemorySummary(
        harness.agent,
        [publicCg],
        {
          selectedSwmPriority: true,
          priority: 2_000,
          recoveryTargets: [{ contextGraphId: publicCg, lane: 'selected-public' }],
        },
      );

      expect(harness.probes.metaFetches()).toBe(3);
      expect(harness.probes.publicAdmissions()).toBe(3);
      expect(harness.probes.processedMetaBatches).toEqual([manifest.meta]);
      expect(summary.continuationPasses).toBe(2);
      expect(summary.metadataContinuationYields).toBe(2);
      expect(summary.resolvedMetadataContinuationYields).toBe(2);
      expect(summary.swmCoverage).toMatchObject({
        snapshotsResolved: 3,
        snapshotsTotal: 3,
        missingCount: 0,
      });
      expect(harness.agent.syncCheckpoints.size).toBe(0);
    } finally {
      await harness.close();
    }
  });

  it('drops a full old prefix and retries once when a fresh responder generation replaces it', async () => {
    const publicCg = 'selected-full-prefix-fresh-generation';
    const manifest = snapshotManifest(publicCg, 1);
    const harness = createSelectedSwmLifecycleHarness({
      contextGraphs: { public: publicCg },
      manifest,
      clock: { now: () => 1_000, deadline: () => 1_001 },
      metaContinuationLimits: { rows: manifest.meta.length, bytesEstimate: 1024 * 1024 },
      metaPages: [
        {
          quads: manifest.meta,
          resumedFromOffset: 0,
          nextOffset: 14_000,
          completed: false,
          timedOut: true,
        },
        {
          // The old prefix owns the entire row allowance, so this first fresh
          // replacement attempt proves the restart by hitting the zero append
          // cap. The requester must discard the old generation and retry.
          quads: manifest.meta,
          resumedFromOffset: 0,
          nextOffset: 2,
          completed: true,
          timedOut: false,
          responderSessionStartedFresh: true,
        },
        {
          quads: manifest.meta,
          resumedFromOffset: 0,
          nextOffset: 2,
          completed: true,
          timedOut: false,
          responderSessionStartedFresh: true,
        },
      ],
    });

    try {
      const summary = await callSelectedSharedMemorySummary(
        harness.agent,
        [publicCg],
        {
          selectedSwmPriority: true,
          priority: 2_000,
          recoveryTargets: [{ contextGraphId: publicCg, lane: 'selected-public' }],
        },
      );

      expect(harness.probes.metaFetches()).toBe(3);
      expect(harness.probes.processedMetaBatches).toEqual([manifest.meta]);
      expect(summary.continuationPasses).toBe(1);
      expect(summary.metadataContinuationYields).toBe(1);
      expect(summary.resolvedMetadataContinuationYields).toBe(1);
      expect(summary.failedPhases).toBe(0);
      expect(harness.agent.syncCheckpoints.size).toBe(0);
    } finally {
      await harness.close();
    }
  });

  it('serializes overlapping selected invocations behind one retained-prefix owner', async () => {
    const publicCg = 'selected-overlap-isolation';
    const manifest = snapshotManifest(publicCg, 2);
    const firstPrefix = manifest.meta.slice(0, 2);
    const finalSuffix = manifest.meta.slice(2);
    const previousBudget = process.env.DKG_SWM_CATCHUP_PASS_BUDGET_MS;
    process.env.DKG_SWM_CATCHUP_PASS_BUDGET_MS = '0';
    let signalFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => { signalFirstStarted = resolve; });
    let releaseFirst!: () => void;
    const firstRelease = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const harness = createSelectedSwmLifecycleHarness({
      contextGraphs: { public: publicCg },
      manifest,
      clock: { now: () => 1_000, deadline: () => 61_000 },
      metaPages: [
        {
          quads: firstPrefix,
          resumedFromOffset: 0,
          nextOffset: firstPrefix.length,
          completed: false,
          timedOut: true,
        },
        {
          quads: finalSuffix,
          resumedFromOffset: firstPrefix.length,
          nextOffset: manifest.meta.length,
          completed: true,
          timedOut: false,
        },
      ],
      onMetaFetch: async ({ fetch }) => {
        if (fetch === 1) {
          signalFirstStarted();
          await firstRelease;
        }
      },
    });
    const plan = {
      targets: [{ contextGraphId: publicCg, lane: 'selected-public' as const }],
    };

    try {
      const first = callSelectedSharedMemorySummary(harness.agent, [publicCg], {
        selectedSwmPriority: true,
        priority: 2_000,
        recoveryTargets: plan.targets,
      });
      await firstStarted;
      const second = callSelectedSharedMemorySummary(harness.agent, [publicCg], {
        selectedSwmPriority: true,
        priority: 2_001,
        recoveryTargets: plan.targets,
      });
      await Promise.resolve();
      expect(harness.probes.metaFetches()).toBe(1);
      releaseFirst();
      await Promise.all([first, second]);

      expect(harness.probes.metaRequesterScopes).toHaveLength(2);
      expect(new Set(harness.probes.metaRequesterScopes).size).toBe(1);
      expect(harness.probes.metaSinceBatchIds).toEqual([undefined, undefined]);
      expect(harness.probes.maxActiveAdmissions()).toBe(1);
      expect(harness.probes.processedMetaBatches).toEqual([manifest.meta]);
      expect(harness.agent.syncCheckpoints.size).toBe(0);
    } finally {
      releaseFirst();
      if (previousBudget === undefined) {
        delete process.env.DKG_SWM_CATCHUP_PASS_BUDGET_MS;
      } else {
        process.env.DKG_SWM_CATCHUP_PASS_BUDGET_MS = previousBudget;
      }
      await harness.close();
    }
  });

  it('does not coalesce selected SWM into an ordinary same-priority flight', async () => {
    const publicCg = 'selected-ordinary-single-flight-isolation';
    const manifest = snapshotManifest(publicCg, 2);
    const firstPrefix = manifest.meta.slice(0, 3);
    const finalSuffix = manifest.meta.slice(3);
    let signalOrdinaryStarted!: () => void;
    const ordinaryStarted = new Promise<void>((resolve) => {
      signalOrdinaryStarted = resolve;
    });
    let releaseOrdinary!: () => void;
    const ordinaryRelease = new Promise<void>((resolve) => {
      releaseOrdinary = resolve;
    });
    const harness = createSelectedSwmLifecycleHarness({
      contextGraphs: { public: publicCg },
      manifest,
      clock: { now: () => 1_000, deadline: () => 1_001 },
      metaPages: [
        {
          quads: manifest.meta,
          resumedFromOffset: 0,
          nextOffset: manifest.meta.length,
          completed: true,
          timedOut: false,
        },
        {
          quads: firstPrefix,
          resumedFromOffset: 0,
          nextOffset: firstPrefix.length,
          completed: false,
          timedOut: true,
        },
        {
          quads: finalSuffix,
          resumedFromOffset: firstPrefix.length,
          nextOffset: manifest.meta.length,
          completed: true,
          timedOut: false,
        },
      ],
      onMetaFetch: async ({ fetch }) => {
        if (fetch === 1) {
          signalOrdinaryStarted();
          await ordinaryRelease;
        }
      },
    });
    const plan = {
      targets: [{ contextGraphId: publicCg, lane: 'selected-public' as const }],
    };
    let ordinary: Promise<SharedMemorySyncResult> | undefined;
    let selected: ReturnType<typeof callSelectedSharedMemoryFromPeerDetailed> | undefined;

    try {
      ordinary = callSyncSharedMemoryFromPeerDetailed(harness.agent, [publicCg], {
        priority: 2_000,
        sharedMemorySyncPlan: plan,
      });
      await ordinaryStarted;

      selected = callSelectedSharedMemoryFromPeerDetailed(harness.agent, [publicCg], {
        selectedSwmPriority: true,
        priority: 2_000,
        recoveryTargets: plan.targets,
      });
      await vi.waitFor(() => expect(harness.probes.metaFetches()).toBeGreaterThanOrEqual(2));
      releaseOrdinary();

      const [ordinarySummary, selectedResult] = await Promise.all([ordinary, selected]);
      const selectedSummary = selectedResult.shared;
      expect(ordinarySummary).not.toBe(selectedSummary);
      expect(harness.probes.metaFetches()).toBe(3);
      expect(harness.probes.metaRequesterScopes[0]).toBeUndefined();
      expect(harness.probes.metaRequesterScopes[1]).toMatch(/^selected-swm-meta:retained:\d+$/);
      expect(harness.probes.metaRequesterScopes[2]).toBe(
        harness.probes.metaRequesterScopes[1],
      );
      expect(selectedSummary.continuationPasses).toBe(1);
      expect(selectedSummary.resolvedMetadataContinuationYields).toBe(1);
      expect(selectedSummary.swmCoverage).toMatchObject({
        contextGraphId: publicCg,
        snapshotsResolved: 2,
        snapshotsTotal: 2,
        missingCount: 0,
      });
      expect(harness.agent.syncCheckpoints.size).toBe(0);
    } finally {
      releaseOrdinary();
      const pending: Promise<unknown>[] = [];
      if (ordinary) pending.push(ordinary);
      if (selected) pending.push(selected);
      await Promise.allSettled(pending);
      await harness.close();
    }
  });

  it('does not coalesce different selected accounting scopes into one flight', async () => {
    const publicCg = 'selected-requested-scope-single-flight-isolation';
    let signalFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => { signalFirstStarted = resolve; });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const harness = createSelectedSwmLifecycleHarness({
      contextGraphs: { public: publicCg },
      manifest: snapshotManifest(publicCg, 0),
      clock: { now: () => 1_000, deadline: () => 61_000 },
      reportEmptyResponse: true,
      onMetaFetch: async ({ fetch }) => {
        if (fetch === 1) {
          signalFirstStarted();
          await firstGate;
        }
      },
    });
    const plan = {
      targets: [{ contextGraphId: publicCg, lane: 'selected-public' as const }],
    };

    try {
      const selectedPublic = callSelectedSharedMemoryFromPeerDetailed(
        harness.agent,
        [publicCg],
        {
          selectedSwmPriority: true,
          requestedScope: { kind: 'selected-public' },
          priority: 2_000,
          recoveryTargets: plan.targets,
        },
      );
      await firstStarted;
      const recoveryPlan = callSelectedSharedMemoryFromPeerDetailed(
        harness.agent,
        [publicCg],
        {
          selectedSwmPriority: true,
          requestedScope: { kind: 'rfc64-recovery-plan' },
          priority: 2_000,
          recoveryTargets: plan.targets,
        },
      );

      releaseFirst();
      const [selectedResult, recoveryResult] = await Promise.all([
        selectedPublic,
        recoveryPlan,
      ]);
      expect(selectedResult.requestedScope).toEqual({
        kind: 'selected-public',
        targets: [{ contextGraphId: publicCg, lane: 'selected-public' }],
      });
      expect(recoveryResult.requestedScope).toMatchObject({
        kind: 'rfc64-recovery-plan',
        plan: {
          providerPeerId: PEER,
          targets: [{ contextGraphId: publicCg, lane: 'selected-public' }],
        },
      });
      expect(selectedResult).not.toBe(recoveryResult);
    } finally {
      releaseFirst();
      await harness.close();
    }
  });

  describe('when the caller already holds the graph from another peer', () => {
    const selectedPublic = (contextGraphId: string) => ({
      selectedSwmPriority: true as const,
      priority: 2_000,
      recoveryTargets: [{ contextGraphId, lane: 'selected-public' as const }],
    });

    it.each([
      // Covered and interrupted: the retry runs within the short limit.
      { covered: true, interrupted: true, retryDeadline: 1_000 + SELECTED_SWM_COVERED_RETRY_BUDGET_MS },
      { covered: false, interrupted: true, retryDeadline: 61_000 },
      // A manifest that only ran out of round time gets a full round whatever other peers gave.
      { covered: true, interrupted: false, retryDeadline: 61_000 },
    ])(
      'resumes an unfinished manifest, within a short limit when the transport interrupted it and the graph is covered '
      + '(covered: $covered, interrupted: $interrupted)',
      async ({ covered, interrupted, retryDeadline }) => {
        const publicCg = `selected-unfinished-manifest-covered-${covered}-interrupted-${interrupted}`;
        const manifest = snapshotManifest(publicCg, 2);
        const prefix = manifest.meta.slice(0, 2);
        const coveredElsewhere = vi.fn(() => covered);
        const harness = createSelectedSwmLifecycleHarness({
          contextGraphs: { public: publicCg },
          manifest,
          clock: { now: () => 1_000, deadline: () => 61_000 },
          metaPages: [
            {
              // An accepted prefix and no EOF: the stream reset after two
              // rows, or the round ran out of time on a quiet transport.
              quads: prefix,
              resumedFromOffset: 0,
              nextOffset: prefix.length,
              completed: false,
              timedOut: true,
              ...(interrupted ? { transportInterruptions: 1 } : {}),
            },
            {
              quads: manifest.meta.slice(prefix.length),
              resumedFromOffset: prefix.length,
              nextOffset: manifest.meta.length,
              completed: true,
              timedOut: false,
            },
          ],
        });

        try {
          const summary = await callSelectedSharedMemorySummary(harness.agent, [publicCg], {
            ...selectedPublic(publicCg),
            coveredElsewhere,
          });

          // Only a manifest the transport interrupted asks whether the graph is covered.
          if (interrupted) expect(coveredElsewhere).toHaveBeenCalledWith(publicCg);
          else expect(coveredElsewhere).not.toHaveBeenCalled();
          // The second round finishes the manifest in every case; only its time limit differs.
          expect(harness.probes.metaFetches()).toBe(2);
          expect(harness.probes.metaDeadlines).toEqual([61_000, retryDeadline]);
          expect(summary.continuationPasses).toBe(1);
          expect(summary.metadataContinuationYields).toBe(1);
          expect(harness.probes.processedMetaBatches).toHaveLength(1);
        } finally {
          await harness.close();
        }
      },
    );

    it('retries the aggregate data of a peer whose round failed after its manifest within the short limit', async () => {
      const publicCg = 'selected-covered-post-metadata-failure';
      const snapshots = snapshotManifest(publicCg, 3);
      // A legacy root makes the round fetch aggregate data after the manifest (#3421).
      const manifest = {
        ...snapshots,
        meta: [...snapshots.meta, {
          subject: 'urn:selected-swm-legacy-op',
          predicate: `${DKG}rootEntity`,
          object: 'urn:selected-swm-legacy-root',
          graph: contextGraphWorkspaceMetaGraphUri(publicCg),
        }],
      };
      const harness = createSelectedSwmLifecycleHarness({
        contextGraphs: { public: publicCg },
        manifest,
        clock: { now: () => 1_000, deadline: () => 61_000 },
        dataFailuresBeforeSuccess: 1,
      });

      try {
        const summary = await callSelectedSharedMemorySummary(harness.agent, [publicCg], {
          ...selectedPublic(publicCg),
          coveredElsewhere: () => true,
        });

        expect(harness.probes.publicAdmissions()).toBe(2);
        expect(harness.probes.dataFetches()).toBe(2);
        expect(harness.probes.dataDeadlines).toEqual([
          61_000,
          1_000 + SELECTED_SWM_COVERED_RETRY_BUDGET_MS,
        ]);
        expect(summary.continuationPasses).toBe(1);
      } finally {
        await harness.close();
      }
    });

    it('still continues a peer whose first round stored its manifest and yielded in snapshots', async () => {
      const publicCg = 'selected-covered-snapshot-yield';
      const manifest = snapshotManifest(publicCg, 3);
      let wallNow = 1_000;
      const harness = createSelectedSwmLifecycleHarness({
        contextGraphs: { public: publicCg },
        manifest,
        clock: { now: () => wallNow, deadline: () => wallNow + 1 },
        onSnapshotRead: ({ publicAdmission, snapshotRead }) => {
          if (publicAdmission === 1 && snapshotRead === 1) wallNow += 120_000;
        },
      });

      try {
        const summary = await callSelectedSharedMemorySummary(harness.agent, [publicCg], {
          ...selectedPublic(publicCg),
          coveredElsewhere: () => true,
        });

        expect(harness.probes.publicAdmissions()).toBe(2);
        expect(summary.continuationPasses).toBe(1);
        expect(summary.swmCoverage).toMatchObject({
          snapshotsResolved: 3,
          snapshotsTotal: 3,
        });
      } finally {
        await harness.close();
      }
    });
  });
});
