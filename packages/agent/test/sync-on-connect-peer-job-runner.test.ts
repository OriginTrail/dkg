import { describe, expect, it, vi } from 'vitest';

import { PROTOCOL_SYNC } from '@origintrail-official/dkg-core';
import { PeerCapabilityRegistry } from '../src/p2p/peer-capability.js';
import { emptyDetailedSync } from './_helpers/sync-on-connect-test-fixture.js';
import { PeerQueueRetries, captureSyncOnConnectAttempt, type SyncOnConnectAttemptResult, type PreparedSelectedAttempt } from
  '../src/sync/on-connect/attempt-accounting.js';
import type { SyncOnConnectGraphScope } from
  '../src/sync/on-connect/graph-scope.js';
import { ReconciledSyncOnConnectPeerJobRunner } from
  '../src/sync/on-connect/peer-job-runner.js';
import {
  SyncOnConnectPostSyncError, runSyncOnConnect, InMemoryPeerSyncLease,
  type SyncOnConnectPeerOutcome,
} from '../src/sync/on-connect/sync-on-connect.js';

const PROBE = Object.freeze({ id: 'peer-probe' });
const ACTIVE_SYNC_LIFETIME = new AbortController().signal;

function completed(accounting: SyncOnConnectPeerOutcome): SyncOnConnectAttemptResult {
  return { outcome: 'synced', accounting };
}

function createRunner(input: Readonly<{
  retries?: PeerQueueRetries;
  acquireProbe?: () => Promise<typeof PROBE>;
  runSelected?: () => Promise<SyncOnConnectAttemptResult> | PreparedSelectedAttempt;
  runAutomaticSelected?: () => Promise<SyncOnConnectAttemptResult>;
  runOrdinary: (contextGraphIds: SyncOnConnectGraphScope) => Promise<SyncOnConnectAttemptResult>;
  selectedRetryStillRequired?: () => boolean;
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
    selectedRetryStillRequired: input.selectedRetryStillRequired ?? (() => false),
    resetBackoffBeforeRetry,
    commitAccounting,
    logBackpressure: () => undefined,
  }, { signal: ACTIVE_SYNC_LIFETIME, retries: input.retries });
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
        runSelected: () => ({
          execute: async () => completed({ reconcilerDisposition: 'retry', progress: false, fresh: false }),
          targets: [{ lane: 'ordinary-private', contextGraphId: 'A' }],
        }),
        runAutomaticSelected: () => ({
          execute: async () => completed({ reconcilerDisposition: 'clear', progress: true, fresh: true }),
          targets: [{ lane, contextGraphId }],
        }),
        runOrdinary: async () => completed({ reconcilerDisposition: 'clear', progress: false, fresh: false }),
      }, { signal: ACTIVE_SYNC_LIFETIME, retries: history });
      const first = make();
      await first.runSelected();
      first.finish(true);
      const second = make();
      await second.runAutomaticSelectedThenOrdinary(new Set(['C']));
      second.finish();
      expect(commitAccounting.mock.calls.map(([result]) => result.reconcilerDisposition))
        .toEqual(['retry', lane === 'ordinary-private' && contextGraphId === 'A' ? 'clear' : 'defer']);
    });

  it('requires a full clear for a partial authority scope after a whole-peer success', async () => {
    const retries = new PeerQueueRetries();
    const make = (partial = false) => createRunner({ retries, runOrdinary: async () =>
      completed({ reconcilerDisposition: 'clear', fresh: true, progress: true, ...(partial ? { partial: true as const } : {}) }) });
    const first = make();
    await first.runner.runAutomaticSelectedThenOrdinary();
    first.runner.finish(true);
    const prefix = make(true);
    await prefix.runner.runAutomaticSelectedThenOrdinary(new Set(['A']));
    prefix.runner.finish(true);
    const other = make();
    await other.runner.runAutomaticSelectedThenOrdinary(new Set(['B']));
    other.runner.finish();
    expect(other.commitAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: 'defer', fresh: false, progress: true,
    }, PROBE);
    const complete = make();
    await complete.runner.runAutomaticSelectedThenOrdinary(new Set(['A']));
    complete.runner.finish();
    expect(complete.commitAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: 'clear', fresh: true, progress: true,
    }, PROBE);
  });

  it('keeps the unvisited member of an exact multi-target retry pending', async () => {
    const retries = new PeerQueueRetries();
    const dispositions: string[] = [];
    for (const targets of [['A', 'B'], ['A'], ['B']]) {
      const { runner, commitAccounting } = createRunner({
        retries, runSelected: () => ({
          execute: async () => completed({ reconcilerDisposition: targets.length === 2 ? 'retry' : 'clear', fresh: false, progress: false }),
          targets: targets.map(contextGraphId => ({ contextGraphId, lane: 'ordinary-private' as const })),
        }),
        runOrdinary: async () => { throw new Error('unexpected ordinary work'); },
      });
      await runner.runSelected();
      runner.finish(targets.length === 2);
      dispositions.push(commitAccounting.mock.calls[0]![0].reconcilerDisposition);
    }
    expect(dispositions).toEqual(['retry', 'defer', 'clear']);
  });

  it('keeps a callback-free graph deferral after a whole-peer clear', async () => {
    const { runner, commitAccounting } = createRunner({ runOrdinary: async scope => scope
      ? { outcome: 'deferred-backpressure', accounting: null }
      : completed({ reconcilerDisposition: 'clear', fresh: true, progress: true }) });
    await runner.runAutomaticSelectedThenOrdinary();
    await runner.runAutomaticSelectedThenOrdinary(new Set(['B']));
    runner.finish();
    expect(commitAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: 'defer', fresh: false, progress: true,
    }, PROBE);
  });

  it.each(['already-syncing', 'deferred-backpressure'] as const)(
    'does not count one graph as the whole peer after a skipped full pass (%s)', async outcome => {
    const { runner, commitAccounting } = createRunner({ runOrdinary: async scope => scope
      ? completed({ reconcilerDisposition: 'clear', fresh: true, progress: true })
      : { outcome, accounting: null } });
    await runner.runAutomaticSelectedThenOrdinary();
    await runner.runAutomaticSelectedThenOrdinary(new Set(['A']));
    runner.finish();
    expect(commitAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: 'defer', fresh: false, progress: false,
    }, PROBE);
  });

  it.each([false, true])('keeps a graph whose catch-up met a busy peer, rollover=%s', async split => {
    const retries = new PeerQueueRetries();
    let busy = true;
    const make = () => createRunner({ retries, runOrdinary: async scope => scope && busy
      ? { outcome: 'already-syncing', accounting: null }
      : completed({ reconcilerDisposition: 'clear', fresh: true, progress: true }) });
    const first = make();
    await first.runner.runAutomaticSelectedThenOrdinary();
    if (split) first.runner.finish(true);
    const last = split ? make() : first;
    await last.runner.runAutomaticSelectedThenOrdinary(new Set(['A']));
    last.runner.finish();
    for (const [outcome] of last.commitAccounting.mock.calls) expect(outcome).toEqual({
      reconcilerDisposition: 'defer', fresh: false, progress: true,
    });
    busy = false;
    const later = make();
    await later.runner.runAutomaticSelectedThenOrdinary(new Set(['A']));
    later.runner.finish();
    expect(later.commitAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: 'clear', fresh: true, progress: true,
    }, PROBE);
  });

  it.each([true, false])('checks selected work of an earlier turn before it calls the peer fresh (open=%s)', async open => {
    const retries = new PeerQueueRetries();
    const make = () => createRunner({ retries, selectedRetryStillRequired: () => open,
      runSelected: async () => ({ outcome: 'deferred-backpressure', accounting: null }),
      runOrdinary: async () => completed({ reconcilerDisposition: 'clear', fresh: true, progress: true }) });
    const first = make();
    await first.runner.runSelected();
    await first.runner.runAutomaticSelectedThenOrdinary();
    first.runner.finish(true);
    const last = make();
    await last.runner.runAutomaticSelectedThenOrdinary(new Set(['A']));
    last.runner.finish();
    expect(last.commitAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: open ? 'defer' : 'clear', fresh: !open, progress: true,
    }, PROBE);
  });

  it('retires a zero-progress deferral when the same scope later clears in this turn', async () => {
    let first = true;
    const { runner, commitAccounting } = createRunner({ runOrdinary: async () => {
      if (first) {
        first = false;
        return { outcome: 'deferred-backpressure', accounting: null };
      }
      return completed({ reconcilerDisposition: 'clear', fresh: true, progress: true });
    } });
    await runner.runAutomaticSelectedThenOrdinary(new Set(['A']));
    await runner.runAutomaticSelectedThenOrdinary();
    runner.finish();
    expect(commitAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: 'clear', fresh: true, progress: true,
    }, PROBE);
  });

  it.each([false, true])('retains deferred work over an unrelated clear, rollover=%s', async split => {
    const history = new PeerQueueRetries();
    const make = () => createRunner({
      retries: history,
      runOrdinary: async ids => completed(ids?.has('B')
        ? { reconcilerDisposition: 'defer', fresh: false, progress: true }
        : { reconcilerDisposition: 'clear', fresh: true, progress: true }),
    });
    const first = make();
    await first.runner.runAutomaticSelectedThenOrdinary();
    await first.runner.runAutomaticSelectedThenOrdinary(new Set(['B']));
    if (split) first.runner.finish(true);
    const last = split ? make() : first;
    await last.runner.runAutomaticSelectedThenOrdinary(new Set(['C']));
    last.runner.finish();
    expect(last.commitAccounting).toHaveBeenCalledWith({
      reconcilerDisposition: 'defer', fresh: false, progress: true,
    }, PROBE);
  });

  it.each([[false, 1], [true, 1], [true, 0], [false, 0]] as const)(
    'keeps A pending through partial progress (split %s, failed phases %i)', async (split, failures) => {
    const retries = new PeerQueueRetries();
    let round = 0;
    const make = () => createRunner({ retries, runOrdinary: async ids => {
      round++;
      const graphs = [...ids!];
      return captureSyncOnConnectAttempt(account => runSyncOnConnect({
        signal: ACTIVE_SYNC_LIFETIME, remotePeer: 'peer', syncingPeers: new InMemoryPeerSyncLease(),
        getPeerProtocols: async () => [PROTOCOL_SYNC], peerCapabilities: new PeerCapabilityRegistry(),
        getSyncContextGraphs: () => graphs, getDurableSyncContextGraphs: () => graphs,
        syncFromPeer: async () => emptyDetailedSync({ complete: round >= 3, failedPhases: round === 1 ? 1 : round === 2 ? failures : 0,
          completedPhases: round > 1 ? 1 : 0, insertedTriples: round > 1 ? 1 : 0, insertedDataTriples: round > 1 ? 1 : 0 }),
        refreshMetaSyncedFlags: async () => {}, discoverContextGraphsFromStore: async () => 0,
        logInfo: () => {}, onSyncAccounting: (_, outcome) => account(outcome),
      }));
    } });
    const first = make();
    await first.runner.runAutomaticSelectedThenOrdinary(new Set(['A']));
    if (split) first.runner.finish(true);
    const mixed = split ? make() : first;
    await mixed.runner.runAutomaticSelectedThenOrdinary(new Set(failures ? ['A', 'B'] : ['A']));
    mixed.runner.finish();
    expect(mixed.commitAccounting.mock.calls.at(-1)?.[0]?.reconcilerDisposition).toBe(split ? 'defer' : 'retry');
    const restored = make();
    await restored.runner.runAutomaticSelectedThenOrdinary(new Set(['A']));
    restored.runner.finish();
    expect(restored.commitAccounting.mock.calls.at(-1)?.[0]?.reconcilerDisposition).toBe(failures ? 'defer' : 'clear');
    if (failures) {
      const remaining = make();
      await remaining.runner.runAutomaticSelectedThenOrdinary(new Set(['B']));
      remaining.runner.finish();
      expect(remaining.commitAccounting.mock.calls.at(-1)?.[0]?.reconcilerDisposition).toBe('clear');
    }
  });

  it.each(['A', 'B'])('carries only an earned backoff reset over a clean turn for %s', async graph => {
    const history = new PeerQueueRetries();
    let failures = 0;
    for (const [id, verdict] of [['A', 'retry'], [graph, 'clear'], ['D', 'retry']] as const) {
      const turn = createRunner({
        retries: history,
        runOrdinary: async () => completed({ reconcilerDisposition: verdict, fresh: false, progress: false }),
      });
      turn.resetBackoffBeforeRetry.mockImplementation(() => { failures = 0; });
      turn.commitAccounting.mockImplementation(({ reconcilerDisposition }) => {
        if (reconcilerDisposition === 'retry') failures++;
      });
      await turn.runner.runAutomaticSelectedThenOrdinary(new Set([id]));
      turn.runner.finish(id !== 'D');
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
