import { describe, expect, it, vi } from 'vitest';
import { backpressureRegistry, createOperationContext, getMetrics } from '@origintrail-official/dkg-core';
import { getSyncBackpressureSnapshot, resolveSyncGlobalBackpressure, SyncBackpressureBusyError, syncAdmissionWouldBeRefused, withGlobalSyncBackpressure } from '../src/sync/backpressure.js';
import { LifecycleSyncMethods } from '../src/dkg-agent-lifecycle.js';
import { tick } from './_helpers/priority-admission.js';

describe('sync backpressure', () => {
  it('serializes concurrent sync work when global limit is 1 while non-sync work can proceed', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({
      syncGlobalMaxInflight: 1,
      syncGlobalQueueLimit: 2,
    });
    const events: string[] = [];
    let releaseFirst!: () => void;

    const first = withGlobalSyncBackpressure(
      { policy, ctx, label: 'first' },
      async () => {
        events.push('first-start');
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        events.push('first-end');
      },
    );
    await tick();

    const second = withGlobalSyncBackpressure(
      { policy, ctx, label: 'second' },
      async () => {
        events.push('second-start');
      },
    );
    await tick();

    const third = withGlobalSyncBackpressure(
      { policy, ctx, label: 'third' },
      async () => {
        events.push('third-start');
      },
    );
    await tick();

    expect(getSyncBackpressureSnapshot(policy)).toMatchObject({
      inflight: 1,
      queued: 2,
      limit: 1,
      queueLimit: 2,
      queuedByPriorityClass: { elevated: 0, default: 2, deprioritized: 0 },
    });

    events.push('storage-ack-work');
    expect(events).toEqual(['first-start', 'storage-ack-work']);

    releaseFirst();
    await Promise.all([first, second, third]);
    expect(events).toEqual([
      'first-start',
      'storage-ack-work',
      'first-end',
      'second-start',
      'third-start',
    ]);
  });

  it('starts foreground on the next release without preempting two active VM recoveries', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({
      syncGlobalMaxInflight: 2,
      syncGlobalQueueLimit: 4,
    });
    const events: string[] = [];
    let releaseVmA!: () => void;
    let releaseVmB!: () => void;
    let releaseForeground!: () => void;
    const blockingWork = (label: string, setRelease: (release: () => void) => void) =>
      async () => {
        events.push(`${label}-start`);
        await new Promise<void>((resolve) => setRelease(resolve));
        events.push(`${label}-end`);
      };

    const vmA = withGlobalSyncBackpressure({
      policy, ctx, label: 'durable:vm-a', priority: 1_000, source: 'vm-recovery',
    }, blockingWork('vm-a', (release) => { releaseVmA = release; }));
    const vmB = withGlobalSyncBackpressure({
      policy, ctx, label: 'durable:vm-b', priority: 1_000, source: 'vm-recovery',
    }, blockingWork('vm-b', (release) => { releaseVmB = release; }));
    await tick();

    const queuedVm = withGlobalSyncBackpressure({
      policy, ctx, label: 'durable:vm-c', priority: 1_000, source: 'vm-recovery',
    }, async () => { events.push('vm-c-start'); });
    const foreground = withGlobalSyncBackpressure({
      policy, ctx, label: 'durable:foreground', priority: 2_000,
      source: 'catchup-foreground',
    }, blockingWork('foreground', (release) => { releaseForeground = release; }));
    await tick();

    expect(events).toEqual(['vm-a-start', 'vm-b-start']);
    releaseVmA();
    await tick();
    expect(events).toEqual(['vm-a-start', 'vm-b-start', 'vm-a-end', 'foreground-start']);

    releaseForeground();
    await foreground;
    await tick();
    expect(events).toContain('vm-c-start');
    releaseVmB();
    await Promise.all([vmA, vmB, queuedVm]);
  });

  it('carries the admission source from the production helper through to the scheduler', async () => {
    // The two halves of this contract were covered separately: the call sites
    // were proven to SUPPLY a source, and `withGlobalSyncBackpressure` was proven
    // to RENDER it as `<work class>:<source>`. Nothing covered the line between
    // them — the `source,` handed to `withGlobalSyncBackpressure` inside
    // `runContextGraphSyncWithBackpressure`. Dropping it leaves both groups green
    // while every real admission reports `durable:unspecified` on
    // /api/diagnostics/backpressure, which is the attribution issue #2006 had to
    // reconstruct from daemon logs.
    const agentLike = {
      config: { syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 1 },
      node: { stopSignal: undefined },
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };

    let releaseWork!: () => void;
    const admitted = LifecycleSyncMethods.prototype.runContextGraphSyncWithBackpressure.call(
      agentLike as never,
      createOperationContext('sync'),
      'urn:cg:private:e2e',
      'durable' as never,
      'durable:urn:cg:private:e2e',
      () => new Promise<void>((resolve) => { releaseWork = resolve; }),
      { source: 'catchup-foreground' },
    );
    await tick();

    // Release in `finally`: this admission is registered in the SHARED
    // backpressureRegistry, so a failed assertion that skipped the release would
    // leave it active and cascade into every later test in this file.
    try {
      const snapshot = backpressureRegistry.capture().schedulers.find(
        (scheduler) => scheduler.scheduler === 'sync-global',
      );
      expect(snapshot).toMatchObject({
        lanes: [expect.objectContaining({
          activeOperations: [expect.objectContaining({ operation: 'durable:catchup-foreground' })],
        })],
      });
      // …and the Context Graph id still never reaches node-wide diagnostics.
      expect(JSON.stringify(snapshot)).not.toContain('urn:cg:private');
    } finally {
      releaseWork();
      await admitted;
    }
  });

  it('removes CG and peer correlation identifiers from node-wide pressure diagnostics', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({
      syncGlobalMaxInflight: 1,
      syncGlobalQueueLimit: 1,
    });
    let releaseRunning!: () => void;
    const running = withGlobalSyncBackpressure(
      {
        policy,
        ctx,
        label: 'durable:urn:cg:private:peer-a',
        source: 'catchup-foreground',
      },
      async () => new Promise<void>((resolve) => {
        releaseRunning = resolve;
      }),
    );
    await tick();
    const queued = withGlobalSyncBackpressure(
      {
        policy,
        ctx,
        label: 'swm-recovery:urn:cg:private:peer-b',
        source: 'reconcile',
      },
      async () => undefined,
    );
    await tick();

    const snapshot = backpressureRegistry.capture().schedulers.find(
      (scheduler) => scheduler.scheduler === 'sync-global',
    );
    // The operation dimension pairs the collapsed work class with the bounded
    // admission origin, so a saturated queue can be attributed to a trigger
    // (issue #2006 had to reconstruct that from daemon logs) without any
    // Context Graph or peer identifier reaching node-wide diagnostics.
    expect(snapshot).toMatchObject({
      lanes: [expect.objectContaining({
        activeOperations: [expect.objectContaining({ operation: 'durable:catchup-foreground' })],
        queuedOperations: [expect.objectContaining({ operation: 'swm-recovery:reconcile' })],
      })],
    });
    expect(JSON.stringify(snapshot)).not.toContain('urn:cg:private');
    expect(JSON.stringify(snapshot)).not.toContain('peer-a');
    expect(JSON.stringify(snapshot)).not.toContain('peer-b');

    releaseRunning();
    await Promise.all([running, queued]);
  });

  it('clamps an unknown admission origin instead of widening the diagnostic label space', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({
      syncGlobalMaxInflight: 1,
      syncGlobalQueueLimit: 1,
    });
    let releaseRunning!: () => void;
    // The union is compile-time only; a value crossing the worker RPC boundary
    // (or an outright cast) must not be able to smuggle an identifier into a
    // metric/log dimension or blow up its cardinality.
    const running = withGlobalSyncBackpressure(
      {
        policy,
        ctx,
        label: 'durable:cg-x:peer-x',
        // The option is typed `SyncAdmissionSource`; the cast is the point —
        // the scheduler clamp is defence in depth for exactly this.
        source: 'leak-urn:cg:private:xyz' as never,
      },
      async () => new Promise<void>((resolve) => {
        releaseRunning = resolve;
      }),
    );
    await tick();

    const snapshot = backpressureRegistry.capture().schedulers.find(
      (scheduler) => scheduler.scheduler === 'sync-global',
    );
    expect(snapshot).toMatchObject({
      lanes: [expect.objectContaining({
        activeOperations: [expect.objectContaining({ operation: 'durable:unspecified' })],
      })],
    });
    expect(JSON.stringify(snapshot)).not.toContain('leak-');
    expect(JSON.stringify(snapshot)).not.toContain('urn:cg:private');

    releaseRunning();
    await running;
  });

  it('starts a later elevated CG before an earlier deprioritized queued CG', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 3 });
    const events: string[] = [];
    let unblock!: () => void;
    const running = withGlobalSyncBackpressure({ policy, ctx, label: 'running' }, async () => {
      events.push('running');
      await new Promise<void>((resolve) => { unblock = resolve; });
    });
    await tick();
    const low = withGlobalSyncBackpressure({
      policy, ctx, label: 'low', contextGraphId: 'low', lane: 'durable',
      priority: -10, priorityClass: 'deprioritized',
    }, async () => { events.push('low'); });
    const high = withGlobalSyncBackpressure({
      policy, ctx, label: 'high', contextGraphId: 'high', lane: 'durable',
      priority: 10, priorityClass: 'elevated',
    }, async () => { events.push('high'); });
    await tick();
    expect(events).toEqual(['running']);
    unblock();
    await Promise.all([running, low, high]);
    expect(events).toEqual(['running', 'high', 'low']);
  });

  it('bounds an aged lower-priority entry behind one raw-priority overtake', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 3 });
    const events: string[] = [];
    let unblock!: () => void;
    const running = withGlobalSyncBackpressure({ policy, ctx, label: 'running' }, async () => {
      await new Promise<void>((resolve) => { unblock = resolve; });
    });
    await tick();
    const agedLow = withGlobalSyncBackpressure({
      policy, ctx, label: 'aged-low', priority: -1, priorityClass: 'deprioritized',
      agingThresholdMs: 0,
    }, async () => { events.push('aged-low'); });
    const high = withGlobalSyncBackpressure({
      policy, ctx, label: 'high', priority: 100, priorityClass: 'elevated',
      agingThresholdMs: 0,
    }, async () => { events.push('high'); });
    unblock();
    await Promise.all([running, agedLow, high]);
    expect(events).toEqual(['high', 'aged-low']);
  });

  it('displaces only strictly lower-priority queued work when the queue is full', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 1 });
    const events: string[] = [];
    let unblock!: () => void;
    const running = withGlobalSyncBackpressure({ policy, ctx, label: 'running' }, async () => {
      await new Promise<void>((resolve) => { unblock = resolve; });
    });
    await tick();
    const displaced = withGlobalSyncBackpressure({
      policy, ctx, label: 'low', contextGraphId: 'low', priority: -1, priorityClass: 'deprioritized',
    }, async () => { events.push('low'); }).catch((error: unknown) => error);
    await tick();
    const high = withGlobalSyncBackpressure({
      policy, ctx, label: 'high', contextGraphId: 'high', priority: 1, priorityClass: 'elevated',
    }, async () => { events.push('high'); });
    const displacedError = await displaced;
    expect(displacedError).toMatchObject({ name: 'SyncBackpressureBusyError', reason: 'displaced' });
    unblock();
    await Promise.all([running, high]);
    expect(events).toEqual(['high']);
  });

  it('reads a background recovery refusal from the partitioned limiter without taking part in it', async () => {
    const ctx = createOperationContext('sync');
    // One background sync at a time and nothing queued.
    const policy = resolveSyncGlobalBackpressure({
      syncGlobalQueueLimit: 0,
      syncAdmission: {
        mode: 'partitioned',
        globalMaxInflight: 3,
        fast: { maxInflight: 1 },
        slow: { maxInflight: 2, foregroundReserved: 1 },
      },
    });
    const recovery = {
      contextGraphId: 'graph-a', lane: 'durable', priority: 1_000, source: 'vm-recovery',
    } as const;
    expect(syncAdmissionWouldBeRefused(policy, recovery)).toBe(false);

    let releaseOther!: () => void;
    const other = withGlobalSyncBackpressure({
      policy, ctx, label: 'durable:graph-b', contextGraphId: 'graph-b',
      lane: 'durable', priority: 1_000, source: 'vm-recovery',
    }, async () => { await new Promise<void>((resolve) => { releaseOther = resolve; }); });
    await tick();
    try {
      // Another graph's fetch holds the one background slot. The read says
      // this graph's would be refused, and with the same terms it is.
      expect(syncAdmissionWouldBeRefused(policy, recovery)).toBe(true);
      await expect(withGlobalSyncBackpressure(
        { policy, ctx, label: 'durable:graph-a', ...recovery },
        async () => undefined,
      )).rejects.toThrow(SyncBackpressureBusyError);
      // Foreground catch-up and the fast lane keep capacity of their own.
      expect(syncAdmissionWouldBeRefused(policy, { ...recovery, source: 'catchup-foreground' })).toBe(false);
      expect(syncAdmissionWouldBeRefused(policy, { lane: 'changelog', source: 'reconcile' })).toBe(false);
      expect(getSyncBackpressureSnapshot(policy)).toMatchObject({ inflight: 1, queued: 0 });
    } finally {
      releaseOther();
      await other;
    }
    expect(syncAdmissionWouldBeRefused(policy, recovery)).toBe(false);
  });

  it('reports no refusal while the shared queue has room, or when admission is disabled', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 1 });
    let releaseFirst!: () => void;
    const first = withGlobalSyncBackpressure({ policy, ctx, label: 'first' }, async () => {
      await new Promise<void>((resolve) => { releaseFirst = resolve; });
    });
    await tick();
    // It would queue behind the running work.
    expect(syncAdmissionWouldBeRefused(policy)).toBe(false);
    const second = withGlobalSyncBackpressure({ policy, ctx, label: 'second' }, async () => undefined);
    await tick();
    expect(syncAdmissionWouldBeRefused(policy)).toBe(true);
    // A disabled caller cannot bypass an active process limit. Once drained,
    // admission may be disabled and the probe again reports no refusal.
    const disabled = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 0 });
    const work = vi.fn(async () => 'done');
    const runDisabled = () => withGlobalSyncBackpressure({ policy: disabled, ctx, label: 'disabled' }, work);
    try {
      expect(() => syncAdmissionWouldBeRefused(disabled)).toThrow(/Incompatible/);
      await expect(runDisabled()).rejects.toThrow(/Incompatible/);
      expect(work).not.toHaveBeenCalled();
    } finally {
      releaseFirst();
      await Promise.all([first, second]);
    }
    expect(syncAdmissionWouldBeRefused(disabled)).toBe(false);
    await expect(runDisabled()).resolves.toBe('done');
    expect(work).toHaveBeenCalledOnce();
    expect(syncAdmissionWouldBeRefused(policy)).toBe(false);
  });

  it('removes aborted queued work without starting it', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 1 });
    let unblock!: () => void;
    let queuedStarted = false;
    const running = withGlobalSyncBackpressure({ policy, ctx, label: 'running' }, async () => {
      await new Promise<void>((resolve) => { unblock = resolve; });
    });
    await tick();
    const controller = new AbortController();
    const queued = withGlobalSyncBackpressure({
      policy, ctx, label: 'queued', signal: controller.signal,
    }, async () => { queuedStarted = true; });
    await tick();
    controller.abort(new Error('stop'));
    await expect(queued).rejects.toThrow('stop');
    expect(getSyncBackpressureSnapshot(policy).queued).toBe(0);
    unblock();
    await running;
    expect(queuedStarted).toBe(false);
  });

  it('rejects excess sync work instead of growing an unbounded queue', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({
      syncGlobalMaxInflight: 1,
      syncGlobalQueueLimit: 1,
    });
    const events: string[] = [];
    const logs: string[] = [];
    let releaseFirst!: () => void;

    const first = withGlobalSyncBackpressure(
      { policy, ctx, label: 'first' },
      async () => {
        events.push('first-start');
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      },
    );
    await tick();

    const second = withGlobalSyncBackpressure(
      { policy, ctx, label: 'second' },
      async () => {
        events.push('second-start');
      },
    );
    await tick();

    await expect(withGlobalSyncBackpressure(
      {
        policy,
        ctx,
        label: 'third',
        logInfo: (_opCtx, message) => logs.push(message),
      },
      async () => {
        events.push('third-start');
      },
    )).rejects.toThrow(SyncBackpressureBusyError);

    expect(events).toEqual(['first-start']);
    expect(logs).toEqual([
      'Sync backpressure rejected third (global inflight=1/1, queued=1/1)',
    ]);
    releaseFirst();
    await Promise.all([first, second]);
    expect(events).toEqual(['first-start', 'second-start']);
  });

  it('publishes the resolved partitioned policy before its first admission', () => {
    resolveSyncGlobalBackpressure({ syncAdmission: {} });

    const snapshot = backpressureRegistry.capture().schedulers.find(
      (scheduler) => scheduler.scheduler === 'sync-global',
    );
    // The slow lane also carries the reserved shared-memory slot and its own
    // queue (#3251): 72 + 16 queued and 10 + 1 running in total.
    expect(snapshot).toMatchObject({
      capacityModel: 'partitioned',
      totals: { queueLimit: 88, inflightLimit: 11, inflight: 0 },
    });
    expect(snapshot!.lanes.find((lane) => lane.lane === 'fast')).toMatchObject({
      capacityModel: 'partitioned',
      queueLimit: 64,
      inflightLimit: 8,
    });
    expect(snapshot!.lanes.find((lane) => lane.lane === 'slow')).toMatchObject({
      capacityModel: 'partitioned',
      queueLimit: 24,
      inflightLimit: 3,
    });
  });

  it('preserves partitioned diagnostics when global admission is disabled', () => {
    const policy = resolveSyncGlobalBackpressure({
      syncAdmission: { globalMaxInflight: 0 },
    });

    expect(policy).toEqual({
      mode: 'partitioned',
      limit: undefined,
      queueLimit: undefined,
    });
    const snapshot = backpressureRegistry.capture().schedulers.find(
      (scheduler) => scheduler.scheduler === 'sync-global',
    );
    expect(snapshot).toMatchObject({
      capacityModel: 'partitioned',
      totals: { queueLimit: 0, inflightLimit: 0, inflight: 0 },
    });
    expect(snapshot!.lanes.find((lane) => lane.lane === 'fast')).toMatchObject({
      queueLimit: 0,
      inflightLimit: 0,
    });
    expect(snapshot!.lanes.find((lane) => lane.lane === 'slow')).toMatchObject({
      queueLimit: 0,
      inflightLimit: 0,
    });
  });

  it('publishes the shared-pool capacity model from the production sync-global queue', async () => {
    // The seam the core classifier cannot see. `sync-global` is a module
    // singleton built in `backpressure.ts`, and the capacity IT publishes is
    // what decides whether its lanes can be classified on depth at all.
    // Asserting the published model rather than a resulting state keeps this
    // witness independent of the rejection counters that earlier tests in this
    // file leave behind on the shared singleton.
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({
      syncGlobalMaxInflight: 1,
      syncGlobalQueueLimit: 2,
    });
    let releaseRunning!: () => void;
    const running = withGlobalSyncBackpressure(
      { policy, ctx, label: 'durable:urn:cg:private:pool', source: 'catchup-foreground' },
      async () => new Promise<void>((resolve) => { releaseRunning = resolve; }),
    );
    await tick();

    try {
      const snapshot = backpressureRegistry.capture().schedulers.find(
        (scheduler) => scheduler.scheduler === 'sync-global',
      );
      // The scheduler-level ceilings are what a shared lane's ceiling resolves
      // to, so dropping either one from the publish would silently take the
      // depth branches back out of service. They include the reserved
      // shared-memory slot and its queue (#3251) and the reserved
      // control-plane slot, which has no queue (#3280): 2 + 16 queued,
      // 1 + 1 + 1 running.
      expect(snapshot).toMatchObject({
        capacityModel: 'shared',
        totals: { queueLimit: 18, inflightLimit: 3 },
      });
      // Scoping this to one lane would be decorative: under `shared` every
      // field below resolves from scheduler-level capacity, so it is identical
      // on every row — and `this.lanes` is never pruned, so a `find` can match
      // a stale row an earlier test left on the module singleton. Assert the
      // property over ALL rows instead, plus the one genuinely lane-scoped
      // fact: the admission just made is active in the lane it was sent to.
      expect(snapshot!.lanes.length).toBeGreaterThan(0);
      for (const lane of snapshot!.lanes) {
        expect(lane).toMatchObject({ capacityModel: 'shared', queueLimit: 18, inflightLimit: 3 });
      }
      const durable = snapshot!.lanes.find((lane) => lane.lane === 'durable');
      expect(durable).toMatchObject({
        inflight: 1,
        activeOperations: [expect.objectContaining({ operation: 'durable:catchup-foreground' })],
      });
    } finally {
      releaseRunning();
      await running;
    }
  });
});

describe('production sync capacity claim failures', () => {
  it.each(['direct', 'queued'] as const)('releases the actual %s claim when post-acquisition instrumentation throws', async mode => {
    const policy = resolveSyncGlobalBackpressure({ syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 3 });
    const ctx = createOperationContext('sync');
    let unblock: (() => void) | undefined;
    const blocker = mode === 'queued' ? withGlobalSyncBackpressure({ policy, ctx, label: 'blocker' },
      () => new Promise<void>(resolve => { unblock = resolve; })) : Promise.resolve();
    await tick();
    const metrics = getMetrics();
    const metric = metrics.syncGlobalInflight;
    const record = metric.record.bind(metric);
    const failure = new Error('instrumentation failed after capacity acquisition');
    let injected = false;
    // No-op telemetry may share one histogram across instruments. Replace only
    // this field so the fault cannot accidentally hit queue-depth observation.
    metrics.syncGlobalInflight = { ...metric, record: (...args) => {
      if (args[0] === 1 && !injected) { injected = true; throw failure; }
      return record(...args);
    } };
    const executed: string[] = [];
    try {
      const failing = withGlobalSyncBackpressure({ policy, ctx, label: 'failing' }, async () => { executed.push('failing'); });
      const rejected = expect(failing).rejects.toBe(failure);
      const healthy = withGlobalSyncBackpressure({ policy, ctx, label: 'healthy' }, async () => { executed.push('healthy'); });
      unblock?.();
      await Promise.all([blocker, rejected, healthy]);
      expect(injected).toBe(true);
      expect(executed).toEqual(['healthy']);
      expect(getSyncBackpressureSnapshot()).toMatchObject({ inflight: 0, queued: 0 });
    } finally {
      metrics.syncGlobalInflight = metric;
      unblock?.();
    }
  });
});
