import { describe, expect, it, vi } from 'vitest';

import { PeerQueueRetries, type SyncOnConnectAttemptResult } from
  '../src/sync/on-connect/attempt-accounting.js';
import type { SyncOnConnectGraphScope } from
  '../src/sync/on-connect/graph-scope.js';
import { ReconciledSyncOnConnectPeerJobRunner } from
  '../src/sync/on-connect/peer-job-runner.js';
import {
  SyncOnConnectPostSyncError,
  type SyncOnConnectPeerOutcome,
} from '../src/sync/on-connect/sync-on-connect.js';

const PROBE = Object.freeze({ id: 'peer-probe' });
const ACTIVE_SYNC_LIFETIME = new AbortController().signal;

function completed(accounting: SyncOnConnectPeerOutcome): SyncOnConnectAttemptResult {
  return { outcome: 'synced', accounting };
}

function createRunner(input: Readonly<{
  acquireProbe?: () => Promise<typeof PROBE>;
  runSelected?: () => Promise<SyncOnConnectAttemptResult>;
  runAutomaticSelected?: () => Promise<SyncOnConnectAttemptResult>;
  runOrdinary: (contextGraphIds: SyncOnConnectGraphScope) => Promise<SyncOnConnectAttemptResult>;
}>) {
  const commitAccounting = vi.fn();
  const resetBackoffBeforeRetry = vi.fn();
  const runner = new ReconciledSyncOnConnectPeerJobRunner<undefined, typeof PROBE>({
    acquireProbe: input.acquireProbe ?? (async () => PROBE),
    runSelected: input.runSelected ?? (async () => ({
      outcome: 'not-started',
      accounting: null,
    })),
    ...(input.runAutomaticSelected === undefined
      ? {}
      : { runAutomaticSelected: input.runAutomaticSelected }),
    runOrdinary: input.runOrdinary,
    selectedRetryStillRequired: () => false,
    resetBackoffBeforeRetry,
    commitAccounting,
    logBackpressure: () => undefined,
  }, { signal: ACTIVE_SYNC_LIFETIME });
  return { runner, commitAccounting, resetBackoffBeforeRetry };
}

function nonBackoffOrdinaryFailure(): SyncOnConnectPostSyncError {
  return new SyncOnConnectPostSyncError(
    '12D3KooWPeerJobRunner',
    new Error('ordinary discovery failed'),
    { backoffEligible: false },
  );
}

describe('sync-on-connect peer-job phase accounting', () => {
  it.each([
    ['selected-public', 'A'], ['selected-public', 'B'], ['ordinary-private', 'A'],
  ] as const)('respects lane and graph across selected turns for %s:%s', async (lane, contextGraphId) => {
      const history = new PeerQueueRetries();
      const commitAccounting = vi.fn();
      const make = () => new ReconciledSyncOnConnectPeerJobRunner({
        acquireProbe: async () => PROBE, selectedRetryStillRequired: () => false, commitAccounting,
        resetBackoffBeforeRetry: vi.fn(), logBackpressure: vi.fn(),
        runSelected: async () => ({
          ...completed({ reconcilerDisposition: 'retry', progress: false, fresh: false }),
          targets: [{ lane: 'ordinary-private', contextGraphId: 'A' }],
        }),
        runAutomaticSelected: async () => ({
          ...completed({ reconcilerDisposition: 'clear', progress: true, fresh: true }),
          targets: [{ lane, contextGraphId }],
        }),
        runOrdinary: async () => completed({ reconcilerDisposition: 'clear', progress: false, fresh: false }),
      }, { signal: ACTIVE_SYNC_LIFETIME });
      const first = make();
      await first.runSelected();
      first.finish(history, true);
      const second = make();
      await second.runAutomaticSelectedThenOrdinary(new Set(['C']));
      second.finish(history);
      expect(commitAccounting.mock.calls.map(([result]) => result.reconcilerDisposition))
        .toEqual(['retry', lane === 'ordinary-private' && contextGraphId === 'A' ? 'clear' : 'defer']);
    });

  it.each([false, true])('retains deferred work over an unrelated clear, rollover=%s', async split => {
    const history = new PeerQueueRetries();
    const make = () => createRunner({
      runOrdinary: async ids => completed(ids?.has('B')
        ? { reconcilerDisposition: 'defer', fresh: false, progress: true }
        : { reconcilerDisposition: 'clear', fresh: true, progress: true }),
    });
    const first = make();
    await first.runner.runAutomaticSelectedThenOrdinary();
    await first.runner.runAutomaticSelectedThenOrdinary(new Set(['B']));
    if (split) first.runner.finish(history, true);
    const last = split ? make() : first;
    await last.runner.runAutomaticSelectedThenOrdinary(new Set(['C']));
    last.runner.finish(history);
    expect(last.commitAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: 'defer', fresh: false, progress: true,
    }, PROBE);
  });

  it.each(['A', 'B'])('carries only an earned backoff reset over a clean turn for %s', async graph => {
    const history = new PeerQueueRetries();
    let failures = 0;
    for (const [id, verdict] of [['A', 'retry'], [graph, 'clear'], ['D', 'retry']] as const) {
      const turn = createRunner({
        runOrdinary: async () => completed({ reconcilerDisposition: verdict, fresh: false, progress: false }),
      });
      turn.resetBackoffBeforeRetry.mockImplementation(() => { failures = 0; });
      turn.commitAccounting.mockImplementation(({ reconcilerDisposition }) => {
        if (reconcilerDisposition === 'retry') failures++;
      });
      await turn.runner.runAutomaticSelectedThenOrdinary(new Set([id]));
      turn.runner.finish(history, id !== 'D');
    }
    expect(failures).toBe(graph === 'A' ? 1 : 2);
  });

  it('cancels an active selected phase without launching ordinary probes or committing late accounting', async () => {
    const lifecycle = new AbortController();
    let resolveSelected!: (result: SyncOnConnectAttemptResult) => void;
    const selected = new Promise<SyncOnConnectAttemptResult>((resolve) => { resolveSelected = resolve; });
    const acquireProbe = vi.fn(async () => PROBE);
    const runSelected = vi.fn(() => selected);
    const runOrdinary = vi.fn(async () => completed({ reconcilerDisposition: 'clear', fresh: true, progress: true }));
    const commitAccounting = vi.fn();
    const resetBackoffBeforeRetry = vi.fn();
    const runner = new ReconciledSyncOnConnectPeerJobRunner({
      acquireProbe, runSelected, runAutomaticSelected: runSelected, runOrdinary,
      selectedRetryStillRequired: () => false, commitAccounting, resetBackoffBeforeRetry, logBackpressure: vi.fn(),
    }, { signal: lifecycle.signal });
    const running = runner.runAutomaticSelectedThenOrdinary();
    await vi.waitFor(() => expect(runSelected).toHaveBeenCalledOnce());
    lifecycle.abort();
    resolveSelected(completed({ reconcilerDisposition: 'retry', fresh: false, progress: true }));
    await running;
    runner.finish();
    expect(acquireProbe).toHaveBeenCalledOnce();
    expect(runOrdinary).not.toHaveBeenCalled();
    expect(commitAccounting).not.toHaveBeenCalled();
    expect(resetBackoffBeforeRetry).not.toHaveBeenCalled();
  });

  it('continues ordinary after automatic selected rejection and commits retry', async () => {
    const selectedFailure = new Error('automatic selected failed');
    const { runner, commitAccounting } = createRunner({
      runAutomaticSelected: async () => { throw selectedFailure; },
      runOrdinary: async () => completed({
        reconcilerDisposition: 'clear',
        fresh: true,
        progress: true,
      }),
    });

    await expect(runner.runAutomaticSelectedThenOrdinary())
      .rejects.toBe(selectedFailure);
    runner.finish();

    expect(commitAccounting).toHaveBeenCalledOnce();
    expect(commitAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: 'retry',
      fresh: false,
      progress: true,
    }, PROBE);
  });

  it('preserves an undefined automatic selected rejection', async () => {
    const { runner, commitAccounting } = createRunner({
      runAutomaticSelected: () => Promise.reject(undefined),
      runOrdinary: async () => completed({
        reconcilerDisposition: 'clear',
        fresh: true,
        progress: true,
      }),
    });

    await expect(runner.runAutomaticSelectedThenOrdinary())
      .rejects.toBeUndefined();
    runner.finish();

    expect(commitAccounting).toHaveBeenCalledOnce();
    expect(commitAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: 'retry',
      fresh: false,
      progress: true,
    }, PROBE);
  });

  it('retains both automatic selected and ordinary failures and commits once', async () => {
    const selectedFailure = new Error('automatic selected failed');
    const ordinaryFailure = new Error('ordinary failed');
    const { runner, commitAccounting } = createRunner({
      runAutomaticSelected: async () => { throw selectedFailure; },
      runOrdinary: async () => { throw ordinaryFailure; },
    });

    let rejection: unknown;
    try {
      await runner.runAutomaticSelectedThenOrdinary();
    } catch (error: unknown) {
      rejection = error;
    }
    expect(rejection).toBeInstanceOf(AggregateError);
    expect((rejection as AggregateError).errors).toEqual([
      selectedFailure,
      ordinaryFailure,
    ]);
    runner.finish();

    expect(commitAccounting).toHaveBeenCalledOnce();
    expect(commitAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: 'retry',
      fresh: false,
      progress: false,
    }, PROBE);
  });

  it('suppresses selected clear when ordinary fails without accounting', async () => {
    const ordinaryFailure = nonBackoffOrdinaryFailure();
    const { runner, commitAccounting } = createRunner({
      runSelected: async () => completed({
        reconcilerDisposition: 'clear',
        fresh: false,
        progress: true,
      }),
      runOrdinary: async () => { throw ordinaryFailure; },
    });

    await runner.runSelected();
    await expect(runner.runAutomaticSelectedThenOrdinary())
      .rejects.toBe(ordinaryFailure);
    runner.finish();

    expect(commitAccounting).not.toHaveBeenCalled();
  });

  it.each(['ordinary', 'selected', 'none', 'clear-then-ordinary'] as const)('commits the %s retry after scoped local failure', async owner => {
    const failure = nonBackoffOrdinaryFailure();
    const selected = { ...PROBE };
    const ordinary = { ...PROBE };
    const acquireProbe = vi.fn(async () => PROBE).mockResolvedValueOnce(selected).mockResolvedValueOnce(ordinary);
    const { runner, commitAccounting, resetBackoffBeforeRetry } = createRunner({
      acquireProbe,
      runAutomaticSelected: async () => completed({
        reconcilerDisposition: owner === 'none' || owner === 'clear-then-ordinary' ? 'clear' : 'retry', fresh: false, progress: true,
      }),
      runOrdinary: async ids => {
        if (ids !== null) throw failure;
        return completed(owner === 'ordinary' || owner === 'clear-then-ordinary'
          ? { reconcilerDisposition: 'retry', fresh: false, progress: true }
          : { reconcilerDisposition: 'clear', fresh: true, progress: true });
      },
    });
    await runner.runAutomaticSelectedThenOrdinary();
    await expect(runner.runAutomaticSelectedThenOrdinary(new Set(['a']))).rejects.toBe(failure);
    runner.finish();
    expect(resetBackoffBeforeRetry).not.toHaveBeenCalled();
    if (owner === 'none') expect(commitAccounting).not.toHaveBeenCalled();
    else {
      expect(commitAccounting).toHaveBeenCalledOnce();
      expect(commitAccounting.mock.calls[0]![0]).toEqual({
        reconcilerDisposition: 'retry', fresh: false, progress: false,
      });
      expect(commitAccounting.mock.calls[0]![1]).toBe(owner === 'selected' ? selected : ordinary);
    }
  });

  it('preserves selected retry when ordinary fails without accounting', async () => {
    const ordinaryFailure = nonBackoffOrdinaryFailure();
    const { runner, commitAccounting, resetBackoffBeforeRetry } = createRunner({
      runSelected: async () => completed({
        reconcilerDisposition: 'retry',
        fresh: false,
        progress: true,
      }),
      runOrdinary: async () => { throw ordinaryFailure; },
    });

    await runner.runSelected();
    await expect(runner.runAutomaticSelectedThenOrdinary())
      .rejects.toBe(ordinaryFailure);
    runner.finish();

    expect(commitAccounting).toHaveBeenCalledOnce();
    expect(commitAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: 'retry',
      fresh: false,
      progress: false,
    }, PROBE);
    expect(resetBackoffBeforeRetry).not.toHaveBeenCalled();
  });

  it('hands each ordinary pass its graph scope, the whole scope by default', async () => {
    const scopes: SyncOnConnectGraphScope[] = [];
    const { runner, commitAccounting } = createRunner({
      runOrdinary: async (contextGraphIds) => {
        scopes.push(contextGraphIds);
        return completed({ reconcilerDisposition: 'clear', fresh: false, progress: false });
      },
    });
    const scope = new Set(['cg-changed']);

    await runner.runAutomaticSelectedThenOrdinary(scope);
    await runner.runAutomaticSelectedThenOrdinary();
    runner.finish();

    expect(scopes).toEqual([scope, null]);
    expect(commitAccounting).toHaveBeenCalledOnce();
  });

  it('keeps a job whose ordinary passes were all graph-scoped from recording peer progress', async () => {
    const { runner, commitAccounting } = createRunner({
      runAutomaticSelected: async () => completed({
        reconcilerDisposition: 'clear',
        fresh: false,
        progress: true,
      }),
      runOrdinary: async () => completed({ reconcilerDisposition: 'clear', fresh: false, progress: false }),
    });

    await runner.runAutomaticSelectedThenOrdinary(new Set(['cg-changed']));
    runner.finish();

    expect(commitAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: 'clear',
      fresh: false,
      progress: false,
    }, PROBE);
  });

  it('keeps the selected retry verdict of a graph-scoped job', async () => {
    const { runner, commitAccounting } = createRunner({
      runAutomaticSelected: async () => completed({
        reconcilerDisposition: 'retry',
        fresh: false,
        progress: true,
      }),
      runOrdinary: async () => completed({ reconcilerDisposition: 'clear', fresh: false, progress: false }),
    });

    await runner.runAutomaticSelectedThenOrdinary(new Set(['cg-changed']));
    runner.finish();

    expect(commitAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: 'retry',
      fresh: false,
      progress: false,
    }, PROBE);
  });

  it('records selected progress once the job also ran a whole-scope pass', async () => {
    const { runner, commitAccounting } = createRunner({
      runAutomaticSelected: async () => completed({
        reconcilerDisposition: 'clear',
        fresh: false,
        progress: true,
      }),
      runOrdinary: async (contextGraphIds) => completed({
        reconcilerDisposition: 'clear',
        fresh: contextGraphIds === null,
        progress: false,
      }),
    });

    await runner.runAutomaticSelectedThenOrdinary(new Set(['cg-changed']));
    await runner.runAutomaticSelectedThenOrdinary(null);
    runner.finish();

    expect(commitAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: 'clear',
      fresh: true,
      progress: true,
    }, PROBE);
  });
});
