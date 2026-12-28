import { describe, expect, it, vi } from 'vitest';

import { SyncOnConnectPeerScheduler } from
  '../src/sync/on-connect/peer-scheduler.js';
import { AuthorityAcceptedCatchupBatch, type SyncOnConnectGraphScope } from
  '../src/sync/on-connect/graph-scope.js';

const PEER = '12D3KooWSchedulerPeer';

function createScheduler(callbacks: Readonly<{
  runOrdinary: (contextGraphIds?: SyncOnConnectGraphScope) => Promise<void>;
  runSelected: (plan?: string) => Promise<void>;
  cancel?: () => void;
  finish?: () => void;
  onInternalError?: (
    peer: string,
    error: unknown,
    stage: 'lane-error-handler' | 'runner-finalizer' | 'scheduler-drain',
  ) => void;
}>): SyncOnConnectPeerScheduler<string> {
  return new SyncOnConnectPeerScheduler<string>({
    createJob: () => ({
      runAutomaticSelectedThenOrdinary: async contextGraphIds => {
        await callbacks.runOrdinary(contextGraphIds);
        return 'synced';
      },
      runSelected: async plan => {
        await callbacks.runSelected(plan);
        return 'synced';
      },
      cancel: callbacks.cancel ?? (() => undefined),
      finish: callbacks.finish ?? (() => undefined),
    }),
    onInternalError: callbacks.onInternalError ?? (() => undefined),
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('sync-on-connect per-peer scheduler', () => {
  it('permanently closes its queue and fences errors from active work', async () => {
    vi.useFakeTimers();
    let rejectWork!: (error: unknown) => void;
    const work = new Promise<void>((_resolve, reject) => { rejectWork = reject; });
    const runOrdinary = vi.fn(() => work);
    const cancel = vi.fn();
    const onError = vi.fn();
    const onInternalError = vi.fn();
    const scheduler = createScheduler({ runOrdinary, runSelected: vi.fn(async () => {}), cancel, onInternalError });
    try {
      scheduler.enqueueOrdinary(PEER, onError, 0);
      scheduler.enqueueOrdinary('pending-peer', onError, 30_000);
      await vi.advanceTimersByTimeAsync(0);
      scheduler.close();
      scheduler.close();
      expect(cancel).toHaveBeenCalledOnce();
      expect(scheduler.size).toBe(0);
      expect(scheduler.enqueueOrdinary(PEER, onError, 0)).toBe(false);
      expect(scheduler.enqueueSelected(PEER, onError, 0)).toBe(false);
      rejectWork(new Error('old network closed'));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(runOrdinary).toHaveBeenCalledOnce();
      expect(onError).not.toHaveBeenCalled();
      expect(onInternalError).not.toHaveBeenCalled();
    } finally { scheduler.close(); vi.useRealTimers(); }
  });

  it('upgrades pending ordinary work and drains selected first', async () => {
    const ordering: string[] = [];
    const finish = vi.fn();
    const scheduler = createScheduler({
      runSelected: async (plan) => { ordering.push(`selected:${plan}`); },
      runOrdinary: async () => { ordering.push('ordinary'); },
      finish,
    });
    const onError = () => undefined;

    expect(scheduler.enqueueOrdinary(PEER, onError, 0)).toBe(true);
    expect(scheduler.enqueueSelected(PEER, onError, 0, 'exact-plan')).toBe(true);

    await vi.waitFor(() => expect(scheduler.size).toBe(0));
    expect(ordering).toEqual([
      'selected:exact-plan',
      'ordinary',
    ]);
    expect(finish).toHaveBeenCalledOnce();
  });

  it('does not allocate a peer-job runner when cleared before the timer drains', () => {
    const finish = vi.fn();
    const createJob = vi.fn(() => ({
      runAutomaticSelectedThenOrdinary: async () => 'synced' as const,
      runSelected: async () => 'synced' as const,
      cancel: () => undefined,
      finish,
    }));
    const scheduler = new SyncOnConnectPeerScheduler<string>({
      createJob,
      onInternalError: () => undefined,
    });

    expect(scheduler.enqueueOrdinary(PEER, () => undefined, 60_000)).toBe(true);
    scheduler.clear(PEER);

    expect(scheduler.size).toBe(0);
    expect(createJob).not.toHaveBeenCalled();
    expect(finish).not.toHaveBeenCalled();
  });

  it('cleans up a construction failure, reports every accepted lane, and re-enqueues', async () => {
    const constructionFailure = new Error('runner construction failed');
    const ordinaryError = vi.fn();
    const selectedError = vi.fn();
    const runOrdinary = vi.fn(async () => 'synced' as const);
    let createAttempts = 0;
    const scheduler = new SyncOnConnectPeerScheduler<string>({
      createJob: () => {
        createAttempts += 1;
        if (createAttempts === 1) throw constructionFailure;
        return {
          runAutomaticSelectedThenOrdinary: runOrdinary,
          runSelected: async () => 'synced' as const,
          cancel: () => undefined,
          finish: () => undefined,
        };
      },
      onInternalError: () => undefined,
    });

    expect(scheduler.enqueueOrdinary(PEER, ordinaryError, 0)).toBe(true);
    expect(scheduler.enqueueSelected(PEER, selectedError, 0, 'exact-plan')).toBe(true);

    await vi.waitFor(() => expect(selectedError).toHaveBeenCalledWith(
      PEER,
      constructionFailure,
    ));
    await vi.waitFor(() => expect(scheduler.size).toBe(0));
    expect(ordinaryError).toHaveBeenCalledWith(PEER, constructionFailure);
    expect(ordinaryError).toHaveBeenCalledOnce();
    expect(selectedError).toHaveBeenCalledOnce();

    expect(scheduler.enqueueOrdinary(PEER, ordinaryError, 0)).toBe(true);
    await vi.waitFor(() => expect(scheduler.size).toBe(0));
    expect(createAttempts).toBe(2);
    expect(runOrdinary).toHaveBeenCalledOnce();
  });

  it('contains an error-handler rejection after timer ownership ends', async () => {
    const phaseFailure = new Error('ordinary phase failed');
    const consumerFailure = new Error('error consumer failed');
    const diagnosticFailure = new Error('diagnostic sink failed');
    const finish = vi.fn();
    const onInternalError = vi.fn(async () => { throw diagnosticFailure; });
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => { unhandled.push(error); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const scheduler = createScheduler({
        runSelected: async () => undefined,
        runOrdinary: async () => { throw phaseFailure; },
        finish,
        onInternalError,
      });

      expect(scheduler.enqueueOrdinary(
        PEER,
        async () => { throw consumerFailure; },
        0,
      )).toBe(true);
      await vi.waitFor(() => expect(scheduler.size).toBe(0));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(finish).toHaveBeenCalledOnce();
      expect(onInternalError).toHaveBeenCalledWith(
        PEER,
        consumerFailure,
        'lane-error-handler',
      );
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('drains accepted follow-up work after a lane error handler throws', async () => {
    const ordinary = deferred();
    const ordinaryStarted = deferred();
    const phaseFailure = new Error('ordinary phase failed');
    const consumerFailure = new Error('ordinary error handler failed');
    const selectedPlans: string[] = [];
    const selectedError = vi.fn();
    const onInternalError = vi.fn();
    const scheduler = createScheduler({
      runOrdinary: async () => {
        ordinaryStarted.resolve();
        await ordinary.promise;
        throw phaseFailure;
      },
      runSelected: async (plan) => {
        if (plan !== undefined) selectedPlans.push(plan);
      },
      onInternalError,
    });

    expect(scheduler.enqueueOrdinary(
      PEER,
      () => { throw consumerFailure; },
      0,
    )).toBe(true);
    await ordinaryStarted.promise;
    expect(scheduler.enqueueSelected(
      PEER,
      selectedError,
      0,
      'late-plan',
    )).toBe(true);
    ordinary.resolve();

    await vi.waitFor(() => expect(scheduler.size).toBe(0));
    expect(selectedPlans).toEqual(['late-plan']);
    expect(selectedError).not.toHaveBeenCalled();
    expect(onInternalError).toHaveBeenCalledWith(
      PEER,
      consumerFailure,
      'lane-error-handler',
    );
  });

  it('contains a finalizer failure after cleaning up the peer job', async () => {
    const finalizerFailure = new Error('runner finalizer failed');
    const onInternalError = vi.fn();
    const unhandled: unknown[] = [];
    const onUnhandled = (error: unknown) => { unhandled.push(error); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const scheduler = createScheduler({
        runSelected: async () => undefined,
        runOrdinary: async () => undefined,
        finish: () => { throw finalizerFailure; },
        onInternalError,
      });

      expect(scheduler.enqueueOrdinary(PEER, () => undefined, 0)).toBe(true);
      await vi.waitFor(() => expect(scheduler.size).toBe(0));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(onInternalError).toHaveBeenCalledWith(
        PEER,
        finalizerFailure,
        'runner-finalizer',
      );
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('runs replacement work enqueued synchronously inside finish after commit', async () => {
    const replacementAccepted = deferred();
    const selectedPlans: string[] = [];
    const accountingCommits: string[] = [];
    let jobCount = 0;
    let scheduler!: SyncOnConnectPeerScheduler<string>;
    scheduler = new SyncOnConnectPeerScheduler<string>({
      createJob: () => {
        jobCount += 1;
        const currentJob = jobCount;
        return {
          runAutomaticSelectedThenOrdinary: async () => 'synced',
          runSelected: async (plan) => {
            if (plan !== undefined) selectedPlans.push(plan);
            return 'synced';
          },
          cancel: () => undefined,
          finish: currentJob === 1
            ? () => {
              expect(scheduler.enqueueSelected(
                PEER,
                () => undefined,
                0,
                'reentrant-finalizer-plan',
              )).toBe(true);
              expect(selectedPlans).toEqual([]);
              accountingCommits.push('retry');
              replacementAccepted.resolve();
            }
            : () => { accountingCommits.push('clear'); },
        };
      },
      onInternalError: () => undefined,
    });

    expect(scheduler.enqueueOrdinary(PEER, () => undefined, 0)).toBe(true);
    await replacementAccepted.promise;
    expect(selectedPlans).toEqual([]);
    expect(accountingCommits).toEqual(['retry']);

    await vi.waitFor(() => expect(scheduler.size).toBe(0));
    expect(selectedPlans).toEqual(['reentrant-finalizer-plan']);
    expect(accountingCommits).toEqual(['retry', 'clear']);
    expect(jobCount).toBe(2);
  });

  it('finalizes an active peer job once when it is cleared during a phase', async () => {
    const ordinary = deferred();
    const ordinaryStarted = deferred();
    const cancel = vi.fn();
    const finish = vi.fn();
    const scheduler = createScheduler({
      runOrdinary: async () => {
        ordinaryStarted.resolve();
        await ordinary.promise;
      },
      runSelected: async () => undefined,
      cancel,
      finish,
    });

    expect(scheduler.enqueueOrdinary(PEER, () => undefined, 0)).toBe(true);
    await ordinaryStarted.promise;
    scheduler.clear(PEER);
    ordinary.resolve();

    await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce());
    expect(cancel).toHaveBeenCalledOnce();
    expect(scheduler.size).toBe(0);
  });

  it('retains an exact upgrade during ordinary work without reopening ordinary work', async () => {
    const ordinary = deferred();
    const selected = deferred();
    const ordering: string[] = [];
    const scheduler = createScheduler({
      runSelected: async () => {
        ordering.push('selected');
        await selected.promise;
      },
      runOrdinary: async () => {
        ordering.push('ordinary');
        await ordinary.promise;
      },
    });
    const onError = () => undefined;

    expect(scheduler.enqueueOrdinary(PEER, onError, 0)).toBe(true);
    await vi.waitFor(() => expect(ordering).toEqual(['ordinary']));
    expect(scheduler.enqueueSelected(PEER, onError, 0, 'late-plan')).toBe(true);
    ordinary.resolve();
    await vi.waitFor(() => expect(ordering).toEqual(['ordinary', 'selected']));
    expect(scheduler.enqueueOrdinary(PEER, onError, 0)).toBe(false);
    selected.resolve();

    await vi.waitFor(() => expect(scheduler.size).toBe(0));
  });

  it('merges graph-scoped ordinary requests into one pending pass', async () => {
    const scopes: SyncOnConnectGraphScope[] = [];
    const scheduler = createScheduler({
      runSelected: async () => undefined,
      runOrdinary: async (contextGraphIds = null) => { scopes.push(contextGraphIds); },
    });
    const onError = () => undefined;

    expect(scheduler.enqueueOrdinary(PEER, onError, 0, new Set(['cg-a']))).toBe(true);
    expect(scheduler.enqueueOrdinary(PEER, onError, 0, new Set(['cg-b']))).toBe(true);
    // Already covered by the pending pass.
    expect(scheduler.enqueueOrdinary(PEER, onError, 0, new Set(['cg-a']))).toBe(false);

    await vi.waitFor(() => expect(scheduler.size).toBe(0));
    expect(scopes.map((scope) => (scope === null ? null : [...scope].sort()))).toEqual([
      ['cg-a', 'cg-b'],
    ]);
  });

  it('widens a pending graph-scoped pass to the whole scope and hands it the whole-scope error handler', async () => {
    const scopes: SyncOnConnectGraphScope[] = [];
    const failure = new Error('whole-scope pass failed');
    const scopedError = vi.fn();
    const wholeScopeError = vi.fn();
    const scheduler = createScheduler({
      runSelected: async () => undefined,
      runOrdinary: async (contextGraphIds = null) => {
        scopes.push(contextGraphIds);
        throw failure;
      },
    });

    expect(scheduler.enqueueOrdinary(PEER, scopedError, 0, new Set(['cg-a']))).toBe(true);
    expect(scheduler.enqueueOrdinary(PEER, wholeScopeError, 0)).toBe(true);
    // Neither a second whole-scope request nor a graph request adds work now.
    expect(scheduler.enqueueOrdinary(PEER, scopedError, 0)).toBe(false);
    expect(scheduler.enqueueOrdinary(PEER, scopedError, 0, new Set(['cg-b']))).toBe(false);

    await vi.waitFor(() => expect(scheduler.size).toBe(0));
    expect(scopes).toEqual([null]);
    expect(wholeScopeError).toHaveBeenCalledWith(PEER, failure);
    expect(scopedError).not.toHaveBeenCalled();
  });

  it('runs a request a started graph-scoped pass does not cover after that pass', async () => {
    const first = deferred();
    const scopes: SyncOnConnectGraphScope[] = [];
    const finish = vi.fn();
    const scheduler = createScheduler({
      runSelected: async () => undefined,
      runOrdinary: async (contextGraphIds = null) => {
        scopes.push(contextGraphIds);
        if (scopes.length === 1) await first.promise;
      },
      finish,
    });
    const onError = () => undefined;

    expect(scheduler.enqueueOrdinary(PEER, onError, 0, new Set(['cg-a']))).toBe(true);
    await vi.waitFor(() => expect(scopes).toHaveLength(1));
    // The running pass already covers this graph.
    expect(scheduler.enqueueOrdinary(PEER, onError, 0, new Set(['cg-a']))).toBe(false);
    // It does not cover the peer's other graphs.
    expect(scheduler.enqueueOrdinary(PEER, onError, 0)).toBe(true);
    first.resolve();

    await vi.waitFor(() => expect(scheduler.size).toBe(0));
    expect(scopes).toEqual([new Set(['cg-a']), null]);
    // Both passes belong to one peer job with one final commit.
    expect(finish).toHaveBeenCalledOnce();
  });

  it('does not reopen ordinary work for a graph request after a whole-scope pass started', async () => {
    const ordinary = deferred();
    const scopes: SyncOnConnectGraphScope[] = [];
    const scheduler = createScheduler({
      runSelected: async () => undefined,
      runOrdinary: async (contextGraphIds = null) => {
        scopes.push(contextGraphIds);
        await ordinary.promise;
      },
    });
    const onError = () => undefined;

    expect(scheduler.enqueueOrdinary(PEER, onError, 0)).toBe(true);
    await vi.waitFor(() => expect(scopes).toHaveLength(1));
    expect(scheduler.enqueueOrdinary(PEER, onError, 0, new Set(['cg-a']))).toBe(false);
    ordinary.resolve();

    await vi.waitFor(() => expect(scheduler.size).toBe(0));
    expect(scopes).toEqual([null]);
  });

  it('keeps the scope of a legacy set with unrelated source metadata', async () => {
    const ids = Object.assign(new Set(['cg-a']), { source: 'annotation' });
    const runOrdinary = vi.fn(async (_ids?: SyncOnConnectGraphScope) => undefined);
    const scheduler = createScheduler({ runOrdinary, runSelected: async () => undefined });
    expect(scheduler.enqueueOrdinary(PEER, vi.fn(), 0, ids)).toBe(true);
    await vi.waitFor(() => expect(runOrdinary).toHaveBeenCalledWith(ids));
  });

  it.each([true, false])('hands accepted lanes to a fresh runner after accounting (cancel=%s)', async cancel => {
    vi.useFakeTimers();
    const events: string[] = [];
    const ids = new Set(['cg-a']);
    let next = 0;
    const scheduler: SyncOnConnectPeerScheduler<string> = new SyncOnConnectPeerScheduler<string>({
      createJob(_peer, continuation) {
        const id = ++next;
        let finished = false;
        let passes = 0;
        events.push(`start-${id}-${continuation}`);
        return {
          async runAutomaticSelectedThenOrdinary(scope) {
            events.push(`ordinary-${id}-${finished}-${[...(scope ?? [])].join(',')}`);
            if (id === 1 && ++passes <= 3) {
              scheduler.enqueueAuthority(PEER, vi.fn(), 0, ids);
              if (passes === 3) scheduler.enqueueSelected(PEER, vi.fn(), 0, 'exact');
            }
            return 'synced';
          },
          async runSelected(plan) { events.push(`selected-${id}-${finished}-${plan}`); return 'synced'; },
          cancel() { events.push(`cancel-${id}`); },
          finish() {
            events.push(`finish-${id}-${finished}`);
            finished = true;
            if (id === 1) scheduler.enqueueAuthority(PEER, vi.fn(), 0, new Set(['cg-b']));
          },
        };
      },
      onInternalError: () => { events.push('error'); },
    });
    try {
      scheduler.enqueueAuthority(PEER, vi.fn(), 0, ids);
      await vi.advanceTimersByTimeAsync(0);
      expect(events).toEqual(['start-1-false', ...Array(3).fill('ordinary-1-false-cg-a'), 'finish-1-false']);
      expect(scheduler.size).toBe(1);
      if (cancel) scheduler.clear(PEER);
      await vi.runAllTimersAsync();
      expect(events.slice(5)).toEqual(cancel ? [] : [
        'start-2-true', 'selected-2-false-exact', 'ordinary-2-false-cg-a,cg-b', 'finish-2-false',
      ]);
      expect(scheduler.size).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('counts selected and ordinary passes together and retains connection coverage while rolling over', async () => {
    vi.useFakeTimers();
    const order: string[] = [];
    let generation = 0;
    const scheduler: SyncOnConnectPeerScheduler<string> = new SyncOnConnectPeerScheduler<string>({
      createJob() {
        const turn = ++generation;
        return {
          async runAutomaticSelectedThenOrdinary(scope) {
            order.push(`${turn}:${scope ? [...scope].join(',') : 'whole'}`);
            if (turn === 1) {
              scheduler.enqueueSelected(PEER, vi.fn(), 0, 'two');
              scheduler.enqueueAuthority(PEER, vi.fn(), 0, new Set(['d']));
            }
            return 'synced';
          },
          async runSelected(plan) { order.push(`${turn}:${plan}`); return 'synced'; },
          finish: () => { order.push('finish-' + turn); },
          cancel: vi.fn(),
        };
      },
      onInternalError: vi.fn(),
    });
    try {
      scheduler.enqueueSelected(PEER, vi.fn(), 0, 'one');
      scheduler.enqueueOrdinary(PEER, vi.fn(), 0);
      await vi.advanceTimersByTimeAsync(0);
      expect(order).toEqual(['1:one', '1:whole', '1:two', 'finish-1']);
      expect(scheduler.enqueueOrdinary(PEER, vi.fn(), 0)).toBe(false);
      expect(scheduler.enqueueAuthority(PEER, vi.fn(), 0, new Set(['e']))).toBe(true);
      await vi.runAllTimersAsync();
      expect(order.slice(4)).toEqual(['2:d,e', 'finish-2']);
      expect(scheduler.size).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it('follows a running whole-peer plan with graphs accepted during that pass', async () => {
    vi.useFakeTimers();
    const first = deferred();
    const scopes: SyncOnConnectGraphScope[] = [];
    const scheduler = createScheduler({
      runSelected: async () => undefined,
      runOrdinary: async (ids = null) => {
        scopes.push(ids);
        if (ids === null) await first.promise;
      },
    });
    const onError = () => undefined;
    const batch = new AuthorityAcceptedCatchupBatch(3000, ids => {
      expect(scheduler.enqueueAuthority(PEER, onError, 0, ids)).toBe(true);
    });
    try {
      scheduler.enqueueOrdinary(PEER, onError, 0, null);
      await vi.advanceTimersByTimeAsync(0);
      for (const id of ['a', 'b', 'c']) {
        batch.add(id);
        await vi.advanceTimersByTimeAsync(2000);
      }
      batch.add('d');
      await vi.advanceTimersByTimeAsync(3000);
      expect(scheduler.enqueueOrdinary(PEER, vi.fn(), 0)).toBe(false);
      expect(scopes).toEqual([null]);
      first.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(scopes).toEqual([null, new Set(['a', 'b', 'c', 'd'])]);
      expect(scheduler.size).toBe(0);
    } finally {
      first.resolve();
      vi.useRealTimers();
    }
  });

  it('adds owed ordinary work while selected recovery is running', async () => {
    const selected = deferred();
    const ordering: string[] = [];
    const scheduler = createScheduler({
      runSelected: async () => {
        ordering.push('selected');
        await selected.promise;
      },
      runOrdinary: async () => { ordering.push('ordinary'); },
    });
    const onError = () => undefined;

    expect(scheduler.enqueueSelected(PEER, onError, 0, 'plan')).toBe(true);
    await vi.waitFor(() => expect(ordering).toEqual(['selected']));
    expect(scheduler.enqueueOrdinary(PEER, onError, 0)).toBe(true);
    selected.resolve();

    await vi.waitFor(() => expect(scheduler.size).toBe(0));
    expect(ordering).toEqual(['selected', 'ordinary']);
  });

  it('drains a selected upgrade during selected work before owed ordinary work', async () => {
    const firstSelected = deferred();
    const ordering: string[] = [];
    const scheduler = createScheduler({
      runSelected: async (plan) => {
        ordering.push(`selected:${plan}`);
        if (plan === 'plan-a') await firstSelected.promise;
      },
      runOrdinary: async () => { ordering.push('ordinary'); },
    });
    const onError = () => undefined;

    expect(scheduler.enqueueOrdinary(PEER, onError, 0)).toBe(true);
    expect(scheduler.enqueueSelected(PEER, onError, 0, 'plan-a')).toBe(true);
    await vi.waitFor(() => expect(ordering).toEqual(['selected:plan-a']));
    expect(scheduler.enqueueSelected(PEER, onError, 0, 'plan-b')).toBe(true);
    firstSelected.resolve();

    await vi.waitFor(() => expect(scheduler.size).toBe(0));
    expect(ordering).toEqual([
      'selected:plan-a',
      'selected:plan-b',
      'ordinary',
    ]);
  });

  it('routes a late rejection to the handler owned by the failing lane', async () => {
    const ordinary = deferred();
    const ordinaryStarted = deferred();
    const ordinaryFailure = new Error('ordinary lane failed');
    const firstErrors: unknown[] = [];
    const lateErrors: unknown[] = [];
    const selectedPlans: string[] = [];
    const finish = vi.fn();
    const scheduler = createScheduler({
      runSelected: async (plan) => {
        if (plan !== undefined) selectedPlans.push(plan);
      },
      runOrdinary: async () => {
        ordinaryStarted.resolve();
        await ordinary.promise;
        throw ordinaryFailure;
      },
      finish,
    });

    expect(scheduler.enqueueOrdinary(
      PEER,
      (_peer, error) => { firstErrors.push(error); },
      0,
    )).toBe(true);
    await ordinaryStarted.promise;
    expect(scheduler.enqueueSelected(
      PEER,
      (_peer, error) => { lateErrors.push(error); },
      0,
      'late-plan',
    )).toBe(true);

    ordinary.resolve();
    await vi.waitFor(() => expect(scheduler.size).toBe(0));
    expect(firstErrors).toEqual([ordinaryFailure]);
    expect(lateErrors).toEqual([]);
    expect(selectedPlans).toEqual(['late-plan']);
    expect(finish).toHaveBeenCalledOnce();
  });
});
