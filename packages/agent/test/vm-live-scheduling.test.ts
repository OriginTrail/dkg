import { vmTimerAdmission } from '../src/internal/vm-reconcile-targets.js';
import { describe, it, expect, vi } from 'vitest';
import { ContextGraphBindingState } from '../src/context-graph-binding-state.js';
import { registrationCovered } from '../src/internal/vm-registration-inventory.js';
import { VmRegistrationHints } from '../src/internal/vm-registration-hints.js';
import { VmReconcileSchedulingRuntime } from '../src/chain-reconciler.js';
import { ContextGraphNameAbsentError } from '../src/vm-reconcile-service.js';

describe('live VM reconciliation', () => {
  it('drops an unfinished manual pass after removal, replacement or rebind', () => {
    const hints = new VmRegistrationHints(1);
    const row = { subscribed: true, syncMode: 'on-demand' as const, synced: false, onChainId: '42' };
    const current = new Map([['ui', row]]);
    const bindings = new ContextGraphBindingState();
    for (const change of ['removed', 'replaced', 'rebound']) {
      hints.progress('ui', row, '42', true);
      hints.restart();
      expect(hints.resume(current, bindings, () => true)).toEqual(['ui']);
      const changed = change === 'removed' ? new Map() : new Map([['ui', change === 'replaced' ? { ...row } : row]]);
      if (change === 'rebound') row.onChainId = '43';
      expect(hints.resume(changed, bindings, () => true)).toEqual([]);
      row.onChainId = '42';
      expect(hints.resume(current, bindings, () => true)).toEqual([]);
    }
  });

  it('checks a bounded page of legacy ordinals at a time and stops at the observed asset', async () => {
    const hints = new VmRegistrationHints(1);
    hints.observe('42', 100, 'ui', { kaId: 91n });
    const observed = hints.lookup(42n)!;
    const read = vi.fn(async (index: bigint) => index === 0n ? 91n : 22n);
    expect(await registrationCovered(42n, observed, 9, hints, read)).toBe(false);
    expect(read).toHaveBeenCalledTimes(8);
    hints.reoffer(42n, observed, 'ui');
    expect(await registrationCovered(42n, observed, 9, hints, read)).toBe(true);
    expect(read).toHaveBeenCalledTimes(9);
    hints.acknowledge(42n, observed);
    expect(hints.lookup(42n)).toBeUndefined();
  });

  it('does not carry progress from a superseded legacy scan into the next registration', async () => {
    const hints = new VmRegistrationHints(1);
    hints.observe('42', 100, 'ui', { kaId: 7n });
    const first = hints.lookup(42n)!;
    const pending = registrationCovered(42n, first, 17, hints, async () => 3n);
    hints.observe('42', 101, 'ui', { kaId: 8n });
    expect(await pending).toBe(false);
    const read = vi.fn(async () => 8n);
    expect(await registrationCovered(42n, hints.lookup(42n)!, 18, hints, read)).toBe(true);
    expect(read).toHaveBeenCalledWith(17n);
  });

  it('offers an immediate candidate once until another registration arrives', () => {
    const hints = new VmRegistrationHints(1);
    hints.observe('42', 100);
    expect(hints.candidate('42', 'ui')?.block).toBe(100);
    expect(hints.candidate('42', 'ui')).toBeUndefined();
    hints.observe('42', 101);
    expect(hints.candidate('42', 'ui')?.block).toBe(101);
  });

  it('revalidates a reverse candidate at startup without assigning it the registration', async () => {
    const registrations = new VmRegistrationHints(1);
    registrations.observe('42', 100);
    const read = vi.fn(async (_key: string) => undefined);
    const runtime = new VmReconcileSchedulingRuntime(read, () => undefined);
    const tick = async () => {
      runtime.timerTick(vmTimerAdmission({ selected: [
        { id: 'ui', mode: 'live', kind: 'reverse', onChainId: '42' },
        { id: 'unbound', mode: 'live', kind: 'unbound' },
      ],
        registrations, isLifecycleCurrent: () => true }), new Set(), () => false);
      await runtime.waitForIdle();
    };
    try {
      await tick();
      await tick();
      expect(read).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenCalledWith('ui', 'live');
      expect(read).toHaveBeenCalledWith('unbound', 'live');
      expect(registrations.discoveryBlock()).toBe(100);
      expect(registrations.match('42', 'real-owner')).toBe(true);
    } finally { await runtime.close(); }
  });

  it('retains a failed retry at capacity and admits its own next slice on recovery', async () => {
    const gate = Promise.withResolvers<void>();
    let attempts = 0;
    const scheduler: VmReconcileSchedulingRuntime<void> = new VmReconcileSchedulingRuntime(async key => {
      if (key !== 'failed') return gate.promise;
      if (++attempts === 1) throw new Error('offline');
      if (attempts === 2) scheduler.triggerLive(key);
    }, () => undefined, { concurrency: 1, maxPending: 1 });
    scheduler.triggerLive('failed');
    await scheduler.waitForIdle();
    scheduler.triggerLive('active');
    scheduler.triggerLive('pending');
    const tick = () => scheduler.revisitLiveOnly(['failed'], new Set(), () => false);
    tick();
    expect(attempts).toBe(1);
    gate.resolve();
    await scheduler.waitForIdle();
    tick();
    tick();
    await scheduler.waitForIdle();
    expect(attempts).toBe(3);
  });

  it('keeps a failed live obligation when binding changed mid-pass and a retry found the queue full', async () => {
    const gate = Promise.withResolvers<void>();
    let attempts = 0;
    const runtime: VmReconcileSchedulingRuntime<void> = new VmReconcileSchedulingRuntime(async key => {
      if (key !== 'graph') return gate.promise;
      if (++attempts === 1) {
        runtime.releaseLiveHold(key);
        throw new Error('asset count timeout');
      }
    }, () => {}, { concurrency: 1, maxPending: 1 });
    runtime.triggerLive('graph');
    await runtime.waitForIdle();
    runtime.triggerLive('active');
    runtime.triggerLive('queued');
    const tick = () => runtime.revisitLiveOnly(['graph'], new Set(), () => false);
    tick();
    expect(attempts).toBe(1);
    gate.resolve();
    await runtime.waitForIdle();
    tick();
    await runtime.waitForIdle();
    tick();
    await runtime.waitForIdle();
    expect(attempts).toBe(2);
    await runtime.close();
  });

  it('retries on the timer after a deferred nudge was turned away by a full queue', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const gate = Promise.withResolvers<void>();
    const attempts: string[] = [];
    const canAdmit = vi.fn(() => true);
    const runtime: VmReconcileSchedulingRuntime<void> = new VmReconcileSchedulingRuntime(async (key, source) => {
      if (key !== 'graph') return gate.promise;
      attempts.push(source);
      if (attempts.length === 1) {
        runtime.deferForLocalRpcRefusal(key, { isCurrent: () => true, canAdmit });
        throw new Error('local refusal');
      }
    }, () => {}, { concurrency: 1, maxPending: 1 });
    try {
      runtime.triggerPeriodic('graph');
      await runtime.waitForIdle();
      runtime.triggerLive('active');
      runtime.triggerLive('queued');
      await vi.advanceTimersByTimeAsync(2500);
      expect(canAdmit).toHaveBeenCalled();
      expect(attempts).toEqual(['periodic']);
      gate.resolve();
      await runtime.waitForIdle();
      runtime.revisitLiveOnly(['graph'], new Set(), () => false);
      await runtime.waitForIdle();
      runtime.revisitLiveOnly(['graph'], new Set(), () => false);
      await runtime.waitForIdle();
      expect(attempts).toEqual(['periodic', 'live']);
    } finally { gate.resolve(); await runtime.close(); vi.useRealTimers(); }
  });

  it('prioritizes live work on a mixed timer tick and accepts a separate explicit sweep', async () => {
    const gate = Promise.withResolvers<void>();
    const seen: string[] = [];
    const runtime = new VmReconcileSchedulingRuntime(async (key, source) => {
      seen.push(key + '/' + source);
      if (key === 'ui') await gate.promise;
    }, () => {}, { concurrency: 1, maxPending: 2, periodicBoundBatchSize: 1 });
    const targets = { selected: [
      { id: 'bound', mode: 'periodic', kind: 'bound' },
      { id: 'ui', mode: 'live', kind: 'reverse', onChainId: '42' },
      { id: 'idle', mode: 'live', kind: 'unbound' },
    ], isLifecycleCurrent: () => true } as const;
    runtime.timerTick(vmTimerAdmission(targets), new Set(['ui']), () => false);
    await Promise.resolve();
    expect(seen).toEqual(['ui/live']);
    gate.resolve();
    await runtime.waitForIdle();
    expect(seen).toEqual(['ui/live', 'bound/periodic']);
    await runtime.completeSweep(['explicit'], [], () => true);
    expect(seen).toEqual(['ui/live', 'bound/periodic', 'explicit/periodic']);
    await runtime.close();
  });

  it('retains the live obligation when a queued pass is upgraded to manual', async () => {
    const gate = Promise.withResolvers<void>();
    const sources: string[] = [];
    const runtime = new VmReconcileSchedulingRuntime(async (id, source) => {
      if (id === 'other') { await gate.promise; return 0; }
      sources.push(source);
      return sources.length === 1 ? 1 : 0;
    }, () => {}, { pendingLive: remaining => remaining > 0 });
    runtime.triggerLive('other');
    runtime.triggerLive('graph');
    const pass = runtime.triggerManual('graph');
    gate.resolve();
    await expect(pass).resolves.toBe(1);
    await runtime.waitForIdle();
    expect(sources).toEqual(['manual']);
    for (let i = 0; i < 2; i++) {
      runtime.revisitLiveOnly(['graph'], new Set(), () => false);
      await runtime.waitForIdle();
    }
    expect(sources).toEqual(['manual', 'live']);
    await runtime.close();
  });

  it.each(['manual', 'sweep'])('retains a pending ordinal after a fresh explicit %s pass', async source => {
    const attempts: string[] = [];
    const runtime = new VmReconcileSchedulingRuntime(async (_id, kind) => {
      attempts.push(kind);
      return { pending: attempts.length === 1 ? 1 : 0 };
    }, () => {}, { pendingLive: result => result.pending > 0, retainLive: key => key === 'x' });
    try {
      if (source === 'manual') await expect(runtime.triggerManual('x')).resolves.toEqual({ pending: 1 });
      else await runtime.completeSweep(['x'], [], () => true);
      await runtime.waitForIdle();
      expect(attempts).toHaveLength(1);
      for (let turn = 0; turn < 2; turn++) {
        runtime.timerTick(vmTimerAdmission({ selected: [{ id: 'x', mode: 'live', kind: 'authoritative', onChainId: '42' }],
          isLifecycleCurrent: () => true }), new Set(), () => false);
        await runtime.waitForIdle();
      }
      expect(attempts).toEqual([source === 'manual' ? 'manual' : 'periodic', 'live']);
    } finally { await runtime.close(); }
  });

  it('retains a newer discovery revision without a trailing pass across a covered miss', async () => {
    let now = 0;
    const attempts: number[] = [];
    const gate = Promise.withResolvers<void>();
    const registrations = new VmRegistrationHints(1);
    const runtime = new VmReconcileSchedulingRuntime(async key => {
      attempts.push(now);
      if (attempts.length > 1) return;
      await gate.promise;
      throw new ContextGraphNameAbsentError(key, 101);
    }, () => {}, { absentTargetBackoff: { baseMs: 50, now: () => now } });
    const tick = () => runtime.timerTick(vmTimerAdmission({ selected: [{ id: 'x', mode: 'live', kind: 'unbound' }],
      registrations, isLifecycleCurrent: () => true }), new Set(), () => false);
    try {
      registrations.observe('42', 100);
      tick();
      await Promise.resolve();
      expect(attempts).toEqual([0]);
      registrations.observe('43', 102);
      tick();
      gate.resolve();
      await runtime.waitForIdle();
      now = 49;
      tick();
      await runtime.waitForIdle();
      expect(attempts).toEqual([0]);
      now = 50;
      tick();
      await runtime.waitForIdle();
      expect(attempts).toEqual([0, 50]);
    } finally { gate.resolve(); await runtime.close(); }
  });

  it('ends speculative discovery only once finalized absence covers the event', async () => {
    let now = 0, through = 99;
    const attempts: number[] = [];
    const registrations = new VmRegistrationHints(1);
    const runtime = new VmReconcileSchedulingRuntime(async key => {
      attempts.push(now);
      throw new ContextGraphNameAbsentError(key, through);
    }, () => {}, { absentTargetBackoff: { baseMs: 50, now: () => now } });
    const tick = async () => {
      runtime.timerTick(vmTimerAdmission({ selected: [{ id: 'x', mode: 'live', kind: 'unbound' }], registrations, isLifecycleCurrent: () => true }), new Set(), () => false);
      await runtime.waitForIdle();
    };
    try {
      registrations.observe('42', 100);
      await tick();
      through = 100;
      now = 50;
      await tick();
      now = 10_000;
      await tick();
      expect(attempts).toEqual([0, 50]);
      registrations.observe('43', 101);
      await tick();
      expect(attempts).toEqual([0, 50, 10_000]);
    } finally { await runtime.close(); }
  });

  it('does not consume an event arriving while finalized discovery is in progress', async () => {
    const gate = Promise.withResolvers<void>();
    const registrations = new VmRegistrationHints(1);
    let attempts = 0;
    const runtime = new VmReconcileSchedulingRuntime(async key => {
      if (++attempts === 1) {
        await gate.promise;
        throw new ContextGraphNameAbsentError(key, 101);
      }
    }, () => {});
    try {
      registrations.observe('42', 100);
      runtime.timerTick(vmTimerAdmission({ selected: [{ id: 'x', mode: 'live', kind: 'unbound' }], registrations, isLifecycleCurrent: () => true }), new Set(), () => false);
      await Promise.resolve();
      expect(attempts).toBe(1);
      runtime.triggerLive('x');
      runtime.triggerLive('x');
      gate.resolve();
      await runtime.waitForIdle();
      expect(attempts).toBe(2);
      runtime.revisitLiveOnly(['x'], new Set(), () => false);
      await runtime.waitForIdle();
      expect(attempts).toBe(2);
    } finally { gate.resolve(); await runtime.close(); }
  });

  it('backs off absent names until their deadline or a fresh binding', async () => {
    let now = 0;
    const attempts: number[] = [];
    const runtime = new VmReconcileSchedulingRuntime(async key => {
      attempts.push(now);
      if (attempts.length <= 2) throw new ContextGraphNameAbsentError(key);
    }, () => {}, { absentTargetBackoff: { baseMs: 50, now: () => now } });
    runtime.triggerLive('graph');
    await runtime.waitForIdle();
    for (now of [10, 49, 50, 100, 149]) {
      runtime.revisitLiveOnly(['graph'], new Set(), () => false);
      await runtime.waitForIdle();
    }
    expect(attempts).toEqual([0, 50]);
    runtime.releaseLiveHold('graph');
    runtime.revisitLiveOnly(['graph'], new Set(), () => false);
    await runtime.waitForIdle();
    expect(attempts).toEqual([0, 50, 149]);
    await runtime.close();
  });

  it('rotates past repeated failures to serve a dropped registration', async () => {
    const seen: string[] = [];
    const runtime = new VmReconcileSchedulingRuntime(async key => {
      seen.push(key);
      if (key !== 'last') throw new Error('unavailable');
    }, () => undefined, { concurrency: 1, maxPending: 1 });
    const keys = ['first', 'second', 'last', 'removed'];
    for (const key of keys) runtime.triggerLive(key);
    await runtime.waitForIdle();
    expect(seen).toEqual(['first', 'second']);
    for (let tick = 0; tick < 4; tick++) {
      runtime.revisitLiveOnly(tick ? keys : keys.slice(0, 3), new Set(), () => false);
      await runtime.waitForIdle();
    }
    expect(seen.filter(key => key === 'last')).toHaveLength(1);
    expect(seen).not.toContain('removed');
    await runtime.close();
  });
});
