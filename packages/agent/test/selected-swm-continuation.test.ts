import { describe, expect, it, vi } from 'vitest';
import {
  SELECTED_SWM_COVERED_RETRY_BUDGET_MS,
  runSelectedSwmContinuations,
} from '../src/sync/selected-swm-continuation.js';
import {
  PEER,
  cleanDurableResult,
  merge,
  result,
  selectedUnit,
} from './selected-swm-test-helpers.js';

describe('selected RFC-64 SWM continuation', () => {
  it('re-enters admission promptly until incomplete coverage becomes complete', async () => {
    const contextGraphId = 'selected-public';
    const admissions: string[] = [];
    const execution = await runSelectedSwmContinuations({
      providerPeerId: PEER,
      units: [selectedUnit(
        contextGraphId,
        result(contextGraphId, 1, 3),
        async () => result(contextGraphId, 3, 3, { insertedDataTriples: 2 }),
      )],
      passConfig: { maxPasses: 4, budgetMs: 600_000 },
      nowMs: () => 1,
      emptyResult: cleanDurableResult,
      runWithAdmission: async (item, run) => {
        admissions.push(item.contextGraphId);
        return run();
      },
      merge,
      markDeferred: (summary) => ({
        ...summary,
        deferredBackpressure: (summary.deferredBackpressure ?? 0) + 1,
      }),
    });

    const { summary } = execution;
    expect(admissions).toEqual([contextGraphId]);
    expect(summary.continuationPasses).toBe(1);
    expect(summary.swmCoverage).toMatchObject({ snapshotsResolved: 3, snapshotsTotal: 3 });
    expect(execution.incompleteContextGraphIds).toEqual([]);
  });

  it('reports useful selected progress as retry-required when the next pass stalls', async () => {
    const contextGraphId = 'selected-progress-then-stalled';
    const initial = result(contextGraphId, 2, 3, { insertedDataTriples: 2 });
    const stalled = result(contextGraphId, 2, 3, { insertedDataTriples: 0 });
    const stop = vi.fn();

    const execution = await runSelectedSwmContinuations({
      providerPeerId: PEER,
      units: [selectedUnit(contextGraphId, initial, async () => stalled)],
      passConfig: { maxPasses: 4, budgetMs: 600_000 },
      nowMs: () => 1,
      emptyResult: cleanDurableResult,
      runWithAdmission: async (_item, run) => run(),
      merge,
      markDeferred: (summary) => summary,
      onStop: stop,
    });

    expect(execution.incompleteContextGraphIds).toEqual([contextGraphId]);
    expect(stop).toHaveBeenCalledWith(expect.objectContaining({
      contextGraphId,
      reason: 'coverage-stalled',
    }));
  });

  it('allows one capable zero-progress retry, then stops when coverage stalls', async () => {
    const contextGraphId = 'selected-stalled';
    const stalled = result(contextGraphId, 0, 3);
    const stop = vi.fn();
    let admissions = 0;

    const { summary } = await runSelectedSwmContinuations({
      providerPeerId: PEER,
      units: [selectedUnit(contextGraphId, stalled, async () => stalled)],
      passConfig: { maxPasses: 4, budgetMs: 600_000 },
      nowMs: () => 1,
      emptyResult: cleanDurableResult,
      runWithAdmission: async (_item, run) => {
        admissions += 1;
        return run();
      },
      merge,
      markDeferred: (summary) => ({
        ...summary,
        deferredBackpressure: (summary.deferredBackpressure ?? 0) + 1,
      }),
      onStop: stop,
    });

    expect(admissions).toBe(1);
    expect(summary.continuationPasses).toBe(1);
    expect(stop).toHaveBeenCalledWith(expect.objectContaining({
      contextGraphId,
      reason: 'coverage-stalled',
    }));
  });

  it('does not treat an allocated zero-offset metadata accumulator as retry capability', async () => {
    const contextGraphId = 'selected-zero-meta-progress';
    const run = vi.fn(async () => cleanDurableResult());
    const stop = vi.fn();
    const unit = selectedUnit(contextGraphId, cleanDurableResult(), run, {
      initial: { progress: 0, generation: 0, completed: false },
    });

    const { summary } = await runSelectedSwmContinuations({
      providerPeerId: PEER,
      units: [unit],
      passConfig: { maxPasses: 4, budgetMs: 600_000 },
      nowMs: () => 1,
      emptyResult: cleanDurableResult,
      runWithAdmission: async (_item, work) => work(),
      merge,
      markDeferred: (current) => current,
      onStop: stop,
    });

    expect(run).not.toHaveBeenCalled();
    expect(summary.continuationPasses).toBe(0);
    expect(stop).toHaveBeenCalledWith(expect.objectContaining({
      contextGraphId,
      reason: 'coverage-stalled',
    }));
  });

  it('keeps independent per-CG coverage and continues only the incomplete graph', async () => {
    const runs: string[] = [];
    const stop = vi.fn();
    const units = ['complete-cg', 'incomplete-cg'].map((contextGraphId) => selectedUnit(
      contextGraphId,
      result(contextGraphId, contextGraphId === 'complete-cg' ? 2 : 1, contextGraphId === 'complete-cg' ? 2 : 5),
      async () => {
        runs.push(contextGraphId);
        return result(contextGraphId, 5, 5);
      },
    ));

    await runSelectedSwmContinuations({
      providerPeerId: PEER,
      units,
      passConfig: { maxPasses: 4, budgetMs: 600_000 },
      nowMs: () => 1,
      emptyResult: cleanDurableResult,
      runWithAdmission: async (_item, run) => run(),
      merge,
      markDeferred: (current) => current,
      onStop: stop,
    });

    expect(runs).toEqual(['incomplete-cg']);
    expect(stop).toHaveBeenCalledWith(expect.objectContaining({
      contextGraphId: 'complete-cg',
      reason: 'plane-proven',
    }));
  });

  it('continues two selected public CGs independently in priority order', async () => {
    const publicA = 'selected-public-a';
    const publicB = 'selected-public-b';
    const runs: string[] = [];
    const admissions: string[] = [];
    const progress: Array<{
      contextGraphId: string;
      progressBefore: number;
      progressAfter: number;
    }> = [];

    const execution = await runSelectedSwmContinuations({
      providerPeerId: PEER,
      units: [publicA, publicB].map((contextGraphId) => selectedUnit(
        contextGraphId,
        result(contextGraphId, 1, 3),
        async () => {
          runs.push(contextGraphId);
          return result(contextGraphId, 3, 3, { insertedDataTriples: 2 });
        },
      )),
      priorities: { [publicA]: 100, [publicB]: 200 },
      passConfig: { maxPasses: 4, budgetMs: 600_000 },
      nowMs: () => 1,
      emptyResult: cleanDurableResult,
      runWithAdmission: async (item, run) => {
        admissions.push(item.contextGraphId);
        return run();
      },
      merge,
      markDeferred: (current) => current,
      onContinuation: (event) => progress.push(event),
    });

    expect(admissions).toEqual([publicB, publicA]);
    expect(runs).toEqual([publicB, publicA]);
    expect(progress).toEqual([
      { contextGraphId: publicB, progressBefore: 1, progressAfter: 3 },
      { contextGraphId: publicA, progressBefore: 1, progressAfter: 3 },
    ]);
    expect(execution.summary.continuationPasses).toBe(2);
    expect(execution.freshnessResolution).toEqual({
      recoverableSnapshotYieldFailures: 2,
      recoverableMetadataContinuationYields: 0,
    });
  });

  it('stops at four total passes even while coverage keeps advancing', async () => {
    const contextGraphId = 'selected-bounded';
    const rounds = [2, 3, 4];
    const stop = vi.fn();
    const { summary } = await runSelectedSwmContinuations({
      providerPeerId: PEER,
      units: [selectedUnit(
        contextGraphId,
        result(contextGraphId, 1, 5),
        async () => result(contextGraphId, rounds.shift()!, 5),
      )],
      passConfig: { maxPasses: 4, budgetMs: 600_000 },
      nowMs: () => 1,
      emptyResult: cleanDurableResult,
      runWithAdmission: async (_item, run) => run(),
      merge,
      markDeferred: (current) => current,
      onStop: stop,
    });

    expect(summary.continuationPasses).toBe(3);
    expect(stop).toHaveBeenCalledWith(expect.objectContaining({
      contextGraphId,
      continuationPasses: 3,
      reason: 'max-passes-reached',
    }));
  });

  it('keeps the total pass cap global across metadata-to-snapshot transition', async () => {
    const contextGraphId = 'selected-domain-transition-bounded';
    let metadataCompleted = false;
    const run = vi.fn(async () => {
      metadataCompleted = true;
      return result(contextGraphId, 0, 3);
    });
    const stop = vi.fn();
    const initialResult = {
      ...cleanDurableResult(),
      timedOutPhases: 1,
      metadataContinuationYields: 1,
    };
    const unit = selectedUnit(contextGraphId, initialResult, run, {
      initial: { progress: 1_000, generation: 0, completed: false },
      afterRun: () => ({ progress: 1_000, generation: 0, completed: metadataCompleted }),
    });

    const { summary } = await runSelectedSwmContinuations({
      providerPeerId: PEER,
      units: [unit],
      passConfig: { maxPasses: 2, budgetMs: 600_000 },
      nowMs: () => 1,
      emptyResult: cleanDurableResult,
      runWithAdmission: async (_item, work) => work(),
      merge,
      markDeferred: (current) => current,
      onStop: stop,
    });

    expect(run).toHaveBeenCalledOnce();
    expect(summary.continuationPasses).toBe(1);
    expect(stop).toHaveBeenCalledWith(expect.objectContaining({
      contextGraphId,
      continuationPasses: 1,
      reason: 'max-passes-reached',
    }));
  });

  it('does not start a continuation after the absolute budget expires', async () => {
    const contextGraphId = 'selected-expired';
    const run = vi.fn(async () => result(contextGraphId, 2, 2));
    const stop = vi.fn();
    const { summary } = await runSelectedSwmContinuations({
      providerPeerId: PEER,
      units: [selectedUnit(contextGraphId, result(contextGraphId, 1, 2), run)],
      passConfig: { maxPasses: 4, budgetMs: 0 },
      nowMs: () => 100,
      emptyResult: cleanDurableResult,
      runWithAdmission: async (_item, work) => work(),
      merge,
      markDeferred: (current) => current,
      onStop: stop,
    });

    expect(run).not.toHaveBeenCalled();
    expect(summary.continuationPasses).toBe(0);
    expect(stop).toHaveBeenCalledWith(expect.objectContaining({
      contextGraphId,
      reason: 'budget-exhausted',
    }));
  });

  it('stops immediately on continuation backpressure', async () => {
    const contextGraphId = 'selected-pressure';
    const incomplete = result(contextGraphId, 1, 3);
    const continuationStop = vi.fn();
    const continuationRun = vi.fn(async () => (
      result(contextGraphId, 1, 3, { deferredBackpressure: 1 })
    ));

    await runSelectedSwmContinuations({
      providerPeerId: PEER,
      units: [selectedUnit(contextGraphId, incomplete, continuationRun)],
      passConfig: { maxPasses: 4, budgetMs: 600_000 },
      nowMs: () => 1,
      emptyResult: cleanDurableResult,
      runWithAdmission: async (_item, run) => run(),
      merge,
      markDeferred: (summary) => ({
        ...summary,
        deferredBackpressure: (summary.deferredBackpressure ?? 0) + 1,
      }),
      onBackpressure: continuationStop,
    });
    expect(continuationRun).toHaveBeenCalledOnce();
    expect(continuationStop).toHaveBeenCalledOnce();
  });

  it('preserves the three-failure peer-dead cutoff across outer continuation batches', async () => {
    const calls: string[] = [];
    const onBackpressure = vi.fn();
    const contextGraphIds = Array.from({ length: 8 }, (_, index) => `selected-dead-${index}`);
    const failed = {
      ...cleanDurableResult(),
      failedPeers: 1,
      backoffWorthyFailures: 1,
    };

    const execution = await runSelectedSwmContinuations({
      providerPeerId: PEER,
      units: contextGraphIds.map((contextGraphId) => selectedUnit(
        contextGraphId,
        result(contextGraphId, 1, 2),
        async () => {
          calls.push(contextGraphId);
          return failed;
        },
      )),
      passConfig: { maxPasses: 4, budgetMs: 600_000 },
      nowMs: () => 1,
      emptyResult: cleanDurableResult,
      runWithAdmission: async (_item, run) => run(),
      merge,
      markDeferred: (current) => current,
      isPeerTransportFailure: (part) => part.failedPeers > 0,
      onBackpressure,
    });

    expect(calls).toEqual(contextGraphIds.slice(0, 3));
    expect(execution.summary.continuationPasses).toBe(3);
    expect(onBackpressure).not.toHaveBeenCalled();
  });

  it('owns continuationPasses even when a part result carries a nonzero counter', async () => {
    const contextGraphId = 'selected-counter-owner';
    const continuation = {
      ...result(contextGraphId, 2, 2, { insertedDataTriples: 1 }),
      continuationPasses: 23,
    };

    const { summary } = await runSelectedSwmContinuations({
      providerPeerId: PEER,
      units: [selectedUnit(
        contextGraphId,
        result(contextGraphId, 1, 2),
        async () => continuation,
      )],
      passConfig: { maxPasses: 4, budgetMs: 600_000 },
      nowMs: () => 1,
      emptyResult: cleanDurableResult,
      runWithAdmission: async (_item, run) => run(),
      merge: (left, right) => ({
        ...merge(left, right),
        continuationPasses:
          (left.continuationPasses ?? 0) + (right.continuationPasses ?? 0),
      }),
      markDeferred: (current) => current,
    });

    expect(summary.continuationPasses).toBe(1);
  });

  describe('when another peer already covered the graph', () => {
    /** A round that accepted part of a manifest and stored nothing. */
    const unfinishedManifestRound = () => ({
      ...cleanDurableResult(),
      timedOutPhases: 1,
      metadataContinuationYields: 1,
    });
    const failedAfterManifestRound = () => ({
      ...cleanDurableResult(),
      failedPhases: 1,
      backoffWorthyFailures: 1,
    });
    /** The pass a covered provider's retry is given. */
    const SHORT = { maxDurationMs: SELECTED_SWM_COVERED_RETRY_BUDGET_MS };
    /** A manifest the transport interrupted three times and left unfinished. */
    const INTERRUPTED = { progress: 1_000, generation: 0, completed: false, transportInterruptions: 3 };

    const continueWalk = (
      unit: ReturnType<typeof selectedUnit>,
      options: Pick<
        Parameters<typeof runSelectedSwmContinuations>[0],
        'coveredElsewhere' | 'onStop'
      >,
    ) => runSelectedSwmContinuations({
      providerPeerId: PEER,
      units: [unit],
      passConfig: { maxPasses: 4, budgetMs: 600_000 },
      nowMs: () => 1,
      emptyResult: cleanDurableResult,
      runWithAdmission: async (_item, work) => work(),
      merge,
      markDeferred: (current) => current,
      ...options,
    });

    it('gives a provider whose manifest the transport interrupted a short retry instead of a full round', async () => {
      const contextGraphId = 'selected-covered-interrupted-manifest';
      // The retry is interrupted again and carries the manifest no further.
      const run = vi.fn(async () => unfinishedManifestRound());
      const coveredElsewhere = vi.fn((id: string) => id === contextGraphId);
      const stop = vi.fn();

      const execution = await continueWalk(
        selectedUnit(contextGraphId, unfinishedManifestRound(), run, {
          initial: INTERRUPTED,
          afterRun: () => INTERRUPTED,
        }),
        { coveredElsewhere, onStop: stop },
      );

      expect(coveredElsewhere).toHaveBeenCalledWith(contextGraphId);
      expect(run.mock.calls).toEqual([[SHORT]]);
      expect(execution.summary.continuationPasses).toBe(1);
      expect(stop).toHaveBeenCalledWith({
        contextGraphId,
        continuationPasses: 1,
        reason: 'coverage-stalled',
      });
      // This provider's own verdict does not change: its manifest is unfinished.
      expect(execution.incompleteContextGraphIds).toEqual([contextGraphId]);
    });

    it('lets that short retry finish a manifest that names snapshots no other peer gave', async () => {
      const contextGraphId = 'selected-covered-distinct-snapshots';
      // The stream works again: the rest of the manifest, and its three snapshots.
      const run = vi.fn(async () => result(contextGraphId, 3, 3, { insertedDataTriples: 3 }));

      const execution = await continueWalk(
        selectedUnit(contextGraphId, unfinishedManifestRound(), run, {
          initial: INTERRUPTED,
          afterRun: () => ({ progress: 2_000, generation: 0, completed: true }),
        }),
        { coveredElsewhere: () => true },
      );

      expect(run.mock.calls).toEqual([[SHORT]]);
      expect(execution.summary.continuationPasses).toBe(1);
      expect(execution.summary.insertedDataTriples).toBe(3);
      expect(execution.incompleteContextGraphIds).toEqual([]);
    });

    it('follows a short retry that carried the manifest further with a pass of full length', async () => {
      const contextGraphId = 'selected-covered-retry-progress';
      const run = vi.fn(async () => (run.mock.calls.length === 1
        // Pages past the kept prefix, until the short limit; no interruption.
        ? unfinishedManifestRound()
        : result(contextGraphId, 3, 3, { insertedDataTriples: 3 })));

      const execution = await continueWalk(
        selectedUnit(contextGraphId, unfinishedManifestRound(), run, {
          initial: INTERRUPTED,
          afterRun: () => (run.mock.calls.length === 1
            ? { progress: 1_500, generation: 0, completed: false, transportInterruptions: 0 }
            : { progress: 2_000, generation: 0, completed: true }),
        }),
        { coveredElsewhere: () => true },
      );

      expect(run.mock.calls).toEqual([[SHORT], [undefined]]);
      expect(execution.summary.continuationPasses).toBe(2);
      expect(execution.incompleteContextGraphIds).toEqual([]);
    });

    it.each([
      ['reports no interruption', 0],
      ['does not say', undefined],
    ] as const)(
      'gives a covered provider whose manifest only ran out of round time a full round, when the round %s',
      async (_case, transportInterruptions) => {
        const contextGraphId = 'selected-covered-manifest-out-of-round-time';
        const run = vi.fn(async () => result(contextGraphId, 3, 3, { insertedDataTriples: 3 }));

        const execution = await continueWalk(
          selectedUnit(contextGraphId, unfinishedManifestRound(), run, {
            initial: {
              progress: 1_000,
              generation: 0,
              completed: false,
              ...(transportInterruptions === undefined ? {} : { transportInterruptions }),
            },
            afterRun: () => ({ progress: 2_000, generation: 0, completed: true }),
          }),
          { coveredElsewhere: () => true },
        );

        // The second round carries the rest of the manifest and its snapshots.
        expect(run.mock.calls).toEqual([[undefined]]);
        expect(execution.summary.continuationPasses).toBe(1);
        expect(execution.incompleteContextGraphIds).toEqual([]);
      },
    );

    it.each([
      ['no other peer covered it yet', () => false],
      ['the caller does not say', undefined],
    ] as const)('gives an interrupted manifest a full round when %s', async (_case, coveredElsewhere) => {
      const contextGraphId = 'selected-uncovered-interrupted-manifest';
      const run = vi.fn(async () => failedAfterManifestRound());
      const stop = vi.fn();

      const execution = await continueWalk(
        selectedUnit(contextGraphId, unfinishedManifestRound(), run, {
          initial: INTERRUPTED,
          afterRun: () => INTERRUPTED,
        }),
        { ...(coveredElsewhere ? { coveredElsewhere } : {}), onStop: stop },
      );

      expect(run.mock.calls).toEqual([[undefined]]);
      expect(execution.summary.continuationPasses).toBe(1);
      expect(stop).toHaveBeenCalledWith({
        contextGraphId,
        continuationPasses: 1,
        reason: 'coverage-stalled',
      });
    });

    it('gives a provider whose round failed after its manifest and stored nothing a short retry', async () => {
      const contextGraphId = 'selected-covered-post-metadata-failure';
      const run = vi.fn(async () => failedAfterManifestRound());
      const stop = vi.fn();

      const execution = await continueWalk(
        selectedUnit(contextGraphId, failedAfterManifestRound(), run, {
          initial: { progress: 12, generation: 0, completed: true },
          afterRun: () => ({ progress: 12, generation: 0, completed: true }),
        }),
        { coveredElsewhere: () => true, onStop: stop },
      );

      expect(run.mock.calls).toEqual([[SHORT]]);
      expect(execution.summary.continuationPasses).toBe(1);
      expect(stop).toHaveBeenCalledWith({
        contextGraphId,
        continuationPasses: 1,
        reason: 'coverage-stalled',
      });
    });

    it('gives a provider whose failed round stored data a full round', async () => {
      const contextGraphId = 'selected-covered-post-metadata-progress';
      const run = vi.fn(async () => result(contextGraphId, 3, 3, { insertedDataTriples: 3 }));

      const execution = await continueWalk(
        selectedUnit(contextGraphId, {
          ...failedAfterManifestRound(),
          insertedTriples: 12,
          insertedMetaTriples: 12,
        }, run, {
          initial: { progress: 12, generation: 0, completed: true },
        }),
        { coveredElsewhere: () => true },
      );

      expect(run.mock.calls).toEqual([[undefined]]);
      expect(execution.summary.continuationPasses).toBe(1);
      expect(execution.incompleteContextGraphIds).toEqual([]);
    });

    it('gives a provider whose complete manifest names snapshots missing here a full round', async () => {
      const contextGraphId = 'selected-covered-snapshot-domain';
      const run = vi.fn(async () => result(contextGraphId, 3, 3));

      const execution = await continueWalk(
        selectedUnit(contextGraphId, result(contextGraphId, 0, 3), run),
        { coveredElsewhere: () => true },
      );

      expect(run.mock.calls).toEqual([[undefined]]);
      expect(execution.summary.continuationPasses).toBe(1);
      expect(execution.incompleteContextGraphIds).toEqual([]);
    });

    it('asks before every pass, so a graph covered mid-walk shortens the pass after an interrupted one', async () => {
      const contextGraphId = 'selected-covered-mid-walk';
      let covered = false;
      // The first pass carries the manifest further and is interrupted; the
      // graph is covered while it runs. The second adds nothing.
      const run = vi.fn(async () => {
        covered = true;
        return unfinishedManifestRound();
      });
      const stop = vi.fn();

      const execution = await continueWalk(
        selectedUnit(contextGraphId, unfinishedManifestRound(), run, {
          initial: INTERRUPTED,
          afterRun: () => ({ ...INTERRUPTED, progress: 2_000 }),
        }),
        { coveredElsewhere: () => covered, onStop: stop },
      );

      expect(run.mock.calls).toEqual([[undefined], [SHORT]]);
      expect(execution.summary.continuationPasses).toBe(2);
      expect(stop).toHaveBeenCalledWith({
        contextGraphId,
        continuationPasses: 2,
        reason: 'coverage-stalled',
      });
    });
  });
});
