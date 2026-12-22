// SPDX-License-Identifier: Apache-2.0

import { graphScopedSyncOnConnectPeerOutcome } from './graph-scope.js';
import { SyncBackpressureBusyError } from '../backpressure.js';
import {
  SyncOnConnectBackpressureError,
  SyncOnConnectPostSyncError,
  type SyncOnConnectOutcome,
  type SyncOnConnectPeerOutcome,
} from './sync-on-connect.js';

export type SyncReconcilerAttemptOutcome =
  | SyncOnConnectOutcome
  | 'not-started'
  | 'deferred-backpressure';

/** One explicit terminal value for a callback-based legacy sync operation. */
export interface SyncOnConnectAttemptResult {
  readonly outcome: SyncOnConnectOutcome | 'not-started';
  readonly accounting: SyncOnConnectPeerOutcome | null;
}

const RETRY_ACCOUNTING: SyncOnConnectPeerOutcome = Object.freeze({
  reconcilerDisposition: 'retry',
  fresh: false,
  progress: false,
});

function outcomeNeedsRetryAccounting(outcome: SyncReconcilerAttemptOutcome): boolean {
  return outcome !== 'skipped-no-sync'
    && outcome !== 'already-syncing'
    && outcome !== 'not-started'
    && outcome !== 'deferred-backpressure';
}

/**
 * Adapt the legacy sync callback at one boundary. Downstream attempt policy
 * consumes only the returned terminal value; it never inspects mutable caller
 * state or waits for a second accounting channel.
 */
export async function captureSyncOnConnectAttempt(
  attempt: (
    onSyncAccounting: (outcome: SyncOnConnectPeerOutcome) => void,
  ) => Promise<SyncOnConnectOutcome | 'not-started'>,
): Promise<SyncOnConnectAttemptResult> {
  let accounting: SyncOnConnectPeerOutcome | undefined;
  const outcome = await attempt((next) => { accounting = next; });
  return Object.freeze({
    outcome,
    accounting: accounting
      ?? (outcomeNeedsRetryAccounting(outcome) ? RETRY_ACCOUNTING : null),
  });
}

/**
 * Apply the common attempt policy to either an immediate accounting sink or a
 * deferred peer-job accumulator. Callers only choose the sink; normalization,
 * local-backpressure logging, and error propagation stay centralized here.
 */
export async function executeSyncOnConnectAttempt(
  attempt: () => Promise<SyncOnConnectAttemptResult>,
  options: Readonly<{
    recordAccounting: (accounting: SyncOnConnectPeerOutcome) => void;
    onBackpressure: (detail?: string) => void;
  }>,
): Promise<SyncReconcilerAttemptOutcome> {
  try {
    const result = await attempt();
    if (result.accounting !== null) options.recordAccounting(result.accounting);
    if (result.outcome === 'deferred-backpressure') options.onBackpressure();
    return result.outcome;
  } catch (error: unknown) {
    if (error instanceof SyncOnConnectBackpressureError) {
      options.onBackpressure(error.message);
      return 'deferred-backpressure';
    }
    // Keep direct callers that already own the admission boundary compatible;
    // deliberately do not inspect `Error.cause` here.
    if (error instanceof SyncBackpressureBusyError) {
      options.onBackpressure(error.message);
      return 'deferred-backpressure';
    }
    if (!(error instanceof SyncOnConnectPostSyncError) || error.backoffEligible) {
      options.recordAccounting(RETRY_ACCOUNTING);
    }
    throw error;
  }
}

export interface CombinedSyncOnConnectPeerAccounting<Probe> {
  readonly outcome: SyncOnConnectPeerOutcome;
  /** Probe owned by the phase that determines the final disposition. */
  readonly probe: Probe;
  readonly resetBackoffBeforeRetry: boolean;
}

export interface SyncOnConnectPeerAccountingEntry<Probe> {
  readonly scope?: import('./graph-scope.js').SyncOnConnectGraphScope;
  readonly lane: 'selected' | 'ordinary';
  readonly outcome: SyncOnConnectPeerOutcome;
  readonly probe: Probe;
}

/** Pure phase-order reduction; lifecycle and late-record gating stay in the runner. */
export function combineSyncOnConnectPeerAccounting<Probe>(
  entries: readonly Readonly<SyncOnConnectPeerAccountingEntry<Probe>>[],
  localFailure = false,
): CombinedSyncOnConnectPeerAccounting<Probe> | null {
  if (entries.length === 0) return null;
  let disposition: SyncOnConnectPeerOutcome['reconcilerDisposition'] | undefined;
  let ownerProbe = entries[0]!.probe;
  let progress = false;
  let anyFresh = false;
  let effectiveClearBeforeRetry = false;
  let resetBackoffBeforeRetry = false;
  // Reduce in phase order. A retry/defer owner cannot be erased by a later
  // clear, while clear-before-retry begins a fresh backoff generation.
  for (const { outcome, probe } of entries) {
    progress ||= outcome.progress;
    anyFresh ||= outcome.fresh;
    if (outcome.reconcilerDisposition === 'retry') {
      resetBackoffBeforeRetry ||= effectiveClearBeforeRetry;
      disposition = 'retry';
      ownerProbe = probe;
      continue;
    }
    if (outcome.reconcilerDisposition === 'defer') {
      if (disposition !== 'retry') {
        disposition = 'defer';
        ownerProbe = probe;
      }
      continue;
    }
    if (disposition === undefined || disposition === 'clear') {
      disposition = 'clear';
      ownerProbe = probe;
      effectiveClearBeforeRetry = true;
    }
  }
  // A local failure can preserve a peer retry, never refresh the peer or
  // grant a backoff reset earned before the incomplete ordinary pass.
  if (localFailure) return disposition === 'retry' ? {
    outcome: { reconcilerDisposition: 'retry', fresh: false, progress: false },
    probe: ownerProbe, resetBackoffBeforeRetry: false,
  } : null;
  if (disposition === 'clear') {
    return {
      outcome: {
        reconcilerDisposition: 'clear',
        fresh: anyFresh,
        progress,
      },
      probe: ownerProbe,
      resetBackoffBeforeRetry: false,
    };
  }
  return {
    outcome: {
      reconcilerDisposition: disposition ?? 'defer',
      fresh: false,
      progress,
    },
    probe: ownerProbe,
    resetBackoffBeforeRetry,
  };
}

/** Only successful work covering a previous runner's retry can clear it.
 * A queued peer owns this history until its last runner finishes. */
export class PeerQueueRetries {
  private readonly failed: Record<'selected' | 'ordinary', Set<string> | null> = {
    selected: new Set(), ordinary: new Set(),
  };
  private fresh = false;
  private progress = false;
  private incomplete = false;
  private coverage: 'none' | 'graphs' | 'whole' = 'none';

  settle<Probe>(
    entries: readonly SyncOnConnectPeerAccountingEntry<Probe>[],
    turn: { continuing: boolean; localFailure: boolean; selectedPending: boolean;
      coverage: 'none' | 'graphs' | 'whole' },
  ): CombinedSyncOnConnectPeerAccounting<Probe> | null {
    this.incomplete ||= turn.localFailure;
    if (this.coverage !== 'whole' && turn.coverage !== 'none') this.coverage = turn.coverage;
    const combined = combineSyncOnConnectPeerAccounting(entries, this.incomplete);
    if (!combined) return null;
    // Retire covered previous retries before recording this turn's failures.
    // Local failures do not confer a reset, even if another lane succeeded.
    if (!this.incomplete) {
      for (const { lane, scope, outcome } of entries) {
        if (outcome.reconcilerDisposition !== 'clear') continue;
        if (scope == null) this.failed[lane] = new Set();
        else for (const target of scope) this.failed[lane]?.delete(target);
      }
    }
    const retained = this.failed.selected?.size !== 0 || this.failed.ordinary?.size !== 0;
    for (const { lane, scope, outcome } of entries) {
      if (outcome.reconcilerDisposition !== 'retry') continue;
      if (scope == null) this.failed[lane] = null;
      else for (const target of scope) this.failed[lane]?.add(target);
    }
    const disposition = combined.outcome.reconcilerDisposition;
    this.fresh ||= combined.outcome.fresh;
    this.progress ||= combined.outcome.progress;
    if (turn.continuing && disposition !== 'retry') return null;
    const reconcilerDisposition = (retained || turn.selectedPending) && disposition === 'clear'
      ? 'defer' : disposition;
    const outcome: SyncOnConnectPeerOutcome = reconcilerDisposition === 'clear'
      ? { reconcilerDisposition, fresh: this.fresh, progress: this.progress }
      : { reconcilerDisposition, fresh: false, progress: this.progress };
    return {
      probe: combined.probe,
      resetBackoffBeforeRetry: !retained && combined.resetBackoffBeforeRetry,
      outcome: turn.continuing || this.incomplete || this.coverage === 'graphs'
        ? graphScopedSyncOnConnectPeerOutcome(outcome) : outcome,
    };
  }
}
