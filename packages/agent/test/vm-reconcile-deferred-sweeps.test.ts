// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { DeferredVmSweeps } from '../src/internal/vm-reconcile-deferred-sweeps.js';
import { VmReconcileSchedulingRuntime } from '../src/vm-reconcile-dispatcher.js';
import type { ContextGraphReconcileResult } from '../src/vm-reconcile-service.js';

const stalled: ContextGraphReconcileResult = {
  contextGraphId: 'cold', onChainId: '1', source: 'periodic', status: 'pending', attempted: true,
  watermarkBefore: 2, watermarkAfter: 2, headOrdinal: 4, unresolvedOrdinals: 2, reconciledOrdinals: 0,
};
const slice = { processed: 2, staleTarget: false, shouldContinueImmediately: false };

describe('timer sweeps of bound graphs with no progress', () => {
  it('spaces repeated unchanged gaps, caps the delay and resets on a changed head', () => {
    let now = 0;
    const history = new DeferredVmSweeps(() => now);
    for (const wait of [0, 120_000, 240_000, 300_000, 300_000]) {
      history.observe(stalled, slice, false);
      if (wait) {
        now += wait - 1;
        expect(history.due(['cold', 'hot'])).toEqual(['hot']);
        now++;
      }
      expect(history.due(['cold'])).toEqual(['cold']);
    }
    history.observe({ ...stalled, headOrdinal: 5 }, { ...slice, processed: 3 }, false);
    expect(history.due(['cold'])).toEqual(['cold']);
  });

  it('counts positions whose assets rest, so that their graph waits as well', () => {
    let now = 0;
    const history = new DeferredVmSweeps(() => now);
    for (const resting of [{ processed: 0, resting: 2 }, { processed: 1, resting: 1 }]) {
      history.clear('cold');
      for (let pass = 0; pass < 2; pass += 1) history.observe(stalled, { ...slice, ...resting }, false);
      expect(history.due(['cold'])).toEqual([]);
      now += 120_000;
      expect(history.due(['cold'])).toEqual(['cold']);
    }
    for (let pass = 0; pass < 2; pass += 1) history.observe(stalled, { ...slice, processed: 0, resting: 1 }, false);
    expect(history.due(['cold'])).toEqual(['cold']);
  });

  it('never counts partial inventory, immediate continuations, stale targets or local pressure', () => {
    for (const change of [{ processed: 1 }, { shouldContinueImmediately: true }, { staleTarget: true },
      { localAdmissionDeferred: true }, { refused: true }]) {
      const history = new DeferredVmSweeps();
      history.observe(stalled, slice, false);
      history.observe(stalled, { ...slice, ...change }, change.refused === true);
      history.observe(stalled, slice, false);
      expect(history.due(['cold'])).toEqual(['cold']);
    }
  });

  it('leaves a single worker free for active graphs and still accepts live, manual and complete passes', async () => {
    const cold = Array.from({ length: 24 }, (_, i) => 'cold-' + i);
    const calls: string[] = [];
    const runtime: VmReconcileSchedulingRuntime<void> = new VmReconcileSchedulingRuntime<void>(
      async (contextGraphId, source) => {
        calls.push(source + ':' + contextGraphId);
        if (contextGraphId !== 'hot') runtime.recordSweepOutcome({ ...stalled, contextGraphId, source }, slice, false);
      }, () => {}, { concurrency: 1, periodicBoundBatchSize: 32, maxPending: 40 },
    );
    try {
      for (let n = 0; n < 2; n++) {
        await runtime.completeSweep(cold, [], () => true);
        await runtime.waitForIdle();
      }
      expect(calls).toHaveLength(48);
      calls.length = 0;
      runtime.scheduleSweep([...cold, 'hot'], [], () => true);
      runtime.triggerLive('cold-4');
      await runtime.triggerManual('cold-8');
      await runtime.waitForIdle();
      expect(calls).toEqual(['periodic:hot', 'live:cold-4', 'manual:cold-8']);
      runtime.releaseLiveHold('cold-7');
      calls.length = 0;
      // A one-worker timer admits at most two new tasks per turn.
      runtime.scheduleSweep(['cold-4', 'cold-8', 'cold-9'], [], () => true);
      await runtime.waitForIdle();
      expect(calls).toEqual(['periodic:cold-4', 'periodic:cold-8']);
      runtime.scheduleSweep(['cold-7', 'cold-9'], [], () => true);
      await runtime.waitForIdle();
      expect(calls).toEqual(['periodic:cold-4', 'periodic:cold-8', 'periodic:cold-7']);
      await runtime.completeSweep(['cold-9'], [], () => true);
      expect(calls).toContain('periodic:cold-9');
    } finally { await runtime.close(); }
  });
});
