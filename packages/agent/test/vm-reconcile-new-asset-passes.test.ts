// SPDX-License-Identifier: Apache-2.0
/** Passes that only a new asset set off (#4550): how the queue treats them, and what the scan keeps for the others. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { reconcileContextGraph, type PendingOrdinalRecoveryResult } from '../src/chain-reconciler.js';
import { createCursorState } from '../src/reconcile-cursor.js';
import { VmReconcileSchedulingRuntime } from '../src/vm-reconcile-dispatcher.js';
import type { VmReconcileSource } from '../src/vm-reconcile-service.js';
import { makeDeps, recoveryTarget } from './support/chain-reconciler-fixture.js';

const runtimes: Array<VmReconcileSchedulingRuntime<void>> = [];
afterEach(async () => { await Promise.all(runtimes.splice(0).map((runtime) => runtime.close())); });

/** A queue with one place, and a pass in it that ends when the test says so. */
function busyQueue() {
  const ran: string[] = [];
  let end!: (error?: Error) => void;
  const runtime = new VmReconcileSchedulingRuntime<void>(async (key, source) => {
    ran.push(`${key}:${source}`);
    if (ran.length === 1) await new Promise<void>((resolve, reject) => { end = (error) => error ? reject(error) : resolve(); });
  }, () => undefined, { concurrency: 1 });
  runtimes.push(runtime);
  const ask = (key: string, source: VmReconcileSource) => {
    if (source === 'periodic') runtime.triggerPeriodic(key);
    else if (source === 'manual') void runtime.triggerManual(key);
    else runtime.continueLive(key, source);
  };
  return {
    runtime, ran, ask,
    end: async (error?: Error) => {
      await vi.waitFor(() => expect(ran).toHaveLength(1));
      end(error);
      await runtime.waitForIdle();
    },
  };
}

describe('a queued pass for a new asset', () => {
  it.each([
    ['new-asset', 'new-asset'], ['live', 'live'], ['periodic', 'live'], ['manual', 'manual'],
  ] as const)('joins a %s request as one %s pass, in either order', async (other, joined) => {
    const { ran, ask, end } = busyQueue();
    ask('busy', 'live');
    ask('first', 'new-asset'); ask('first', other);
    ask('second', other); ask('second', 'new-asset');
    // Behind the running pass of the same graph too.
    ask('busy', 'new-asset'); ask('busy', other);
    await end();
    expect(ran[0]).toBe('busy:live');
    expect(ran.slice(1).sort()).toEqual([`busy:${joined}`, `first:${joined}`, `second:${joined}`]);
  });

  it('goes ahead of the sweep like a live one', async () => {
    const { ran, ask, end } = busyQueue();
    ask('busy', 'live'); ask('swept', 'periodic'); ask('graph', 'new-asset');
    await end();
    expect(ran).toEqual(['busy:live', 'graph:new-asset', 'swept:periodic']);
  });

  it('is dropped when the running pass of its graph fails, and none is taken before the sweep then', async () => {
    const { runtime, ran, ask, end } = busyQueue();
    ask('graph', 'live'); ask('graph', 'new-asset');
    await end(new Error('no answer'));
    expect(runtime.continueLive('graph', 'new-asset')).toBe(false);
    expect(ran).toEqual(['graph:live']);
    ask('graph', 'periodic');
    await runtime.waitForIdle();
    ask('graph', 'new-asset');
    await runtime.waitForIdle();
    expect(ran).toEqual(['graph:live', 'graph:periodic', 'graph:new-asset']);
  });

  it('does not bring back a graph whose sweeps are spaced because nothing changes there', async () => {
    const swept: string[] = [];
    const runtime = new VmReconcileSchedulingRuntime<void>(async (key, source) => { swept.push(`${key}:${source}`); }, () => undefined, {});
    runtimes.push(runtime);
    const nothing = { processed: 2, staleTarget: false, shouldContinueImmediately: false };
    const result = {
      contextGraphId: 'graph', onChainId: '1', source: 'periodic', status: 'pending', attempted: true,
      watermarkBefore: 2, watermarkAfter: 2, headOrdinal: 4, unresolvedOrdinals: 2, reconciledOrdinals: 0,
    } as const;
    for (let pass = 0; pass < 2; pass += 1) runtime.recordSweepOutcome(result, nothing, false);
    expect(runtime.continueLive('graph', 'new-asset')).toBe(true);
    await runtime.waitForIdle();
    runtime.scheduleSweep(['graph'], [], () => true);
    await runtime.waitForIdle();
    expect(swept).toEqual(['graph:new-asset']);
    expect(runtime.continueLive('graph')).toBe(true);
    await runtime.waitForIdle();
    runtime.scheduleSweep(['graph'], [], () => true);
    await runtime.waitForIdle();
    expect(swept).toEqual(['graph:new-asset', 'graph:live', 'graph:periodic']);
  });
});

describe('a pass that asked for new assets only, while the cooldown of their graph held the others back', () => {
  /** Where the scan is after one pass from position 5 on, over twenty missing assets. A pass takes eight. */
  async function scanAfter(newestPerPass: number, recovered: Partial<PendingOrdinalRecoveryResult>) {
    const { deps } = makeDeps({
      getKCCount: async () => 20, maxOrdinalsPerPass: 8, recentOrdinalsPerPass: newestPerPass,
      reconcileOrdinal: async (_cg, _onChain, ordinal) => ({ status: 'pending', recovery: recoveryTarget(ordinal) }),
      recoverPendingOrdinals: async () => ({
        outcomes: new Map(), attemptedOrdinals: [], continuationOrdinal: undefined, hasImmediateRecoveryWork: false, ...recovered,
      }),
    });
    const state = createCursorState(0);
    state.scanOrdinal = 5;
    await reconcileContextGraph(deps, state, 'cg', 1n);
    return { next: state.scanOrdinal, leftOver: [...state.passedOver?.ordinals ?? []] };
  }

  it.each<[string, Partial<PendingOrdinalRecoveryResult>]>([
    ['every peer was asked for the new ones', { attemptedOrdinals: [19] }],
    ['a peer is left to be asked for them', { attemptedOrdinals: [19], hasImmediateRecoveryWork: true }],
    ['a new one is left', { attemptedOrdinals: [19], continuationOrdinal: 18 }],
  ])('leaves the scan as after a pass that the cooldown stopped altogether (%s)', async (_when, recovered) => {
    const [edge, core] = [4, 0];
    const stopped = { cooldownOnly: true, continuationOrdinal: 6 };
    expect(await scanAfter(edge, stopped)).toEqual({ next: 9, leftOver: [5, 6, 7, 8] });
    expect(await scanAfter(edge, { ...recovered, heldBackOrdinal: 6 })).toEqual({ next: 9, leftOver: [5, 6, 7, 8] });
    expect(await scanAfter(core, stopped)).toEqual({ next: 6, leftOver: [5] });
    expect(await scanAfter(core, { ...recovered, heldBackOrdinal: 6 })).toEqual({ next: 6, leftOver: [5] });
  });

  it('remembers what it held back also when nobody could be asked for the new ones', async () => {
    expect(await scanAfter(4, { heldBackOrdinal: 6 })).toEqual({ next: 9, leftOver: [5, 6, 7, 8] });
    expect(await scanAfter(0, { heldBackOrdinal: 6 })).toEqual({ next: 13, leftOver: [5, 6, 7, 8, 9, 10, 11, 12] });
  });
});
