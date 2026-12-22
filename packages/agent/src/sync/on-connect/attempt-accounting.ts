// SPDX-License-Identifier: Apache-2.0

import type { Rfc64SwmRecoveryTargetV1 } from '../../rfc64/swm-recovery-plan-v1.js';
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
type SelectedTargets = readonly Rfc64SwmRecoveryTargetV1[];
export interface SyncOnConnectAttemptResult {
  readonly targets?: SelectedTargets;
  readonly outcome: SyncOnConnectOutcome | 'not-started';
  readonly accounting: SyncOnConnectPeerOutcome | null;
}

// Resolve the legacy selected callback at the agent boundary. Both normal
// accounting and retryable errors retain the exact admitted plan (if known).
class SelectedAttemptFailure {
  constructor(readonly error: unknown, readonly targets: SelectedTargets) {}
}

export async function captureSelectedAttempt(
  attempt: (account: (outcome: SyncOnConnectPeerOutcome) => void, bind: (targets: SelectedTargets) => void) =>
    Promise<SyncOnConnectOutcome | 'not-started'>,
): Promise<SyncOnConnectAttemptResult> {
  let targets: SelectedTargets | undefined;
  try {
    const result = await captureSyncOnConnectAttempt(account => attempt(account, plan => { targets = plan; }));
    return { ...result, targets };
  } catch (error) {
    if (targets) throw new SelectedAttemptFailure(error, targets);
    throw error;
  }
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
    recordAccounting: (accounting: SyncOnConnectPeerOutcome, targets?: SelectedTargets) => void;
    onBackpressure: (detail?: string) => void;
  }>,
): Promise<SyncReconcilerAttemptOutcome> {
  try {
    const result = await attempt();
    if (result.accounting !== null) {
      if (result.targets) options.recordAccounting(result.accounting, result.targets);
      else options.recordAccounting(result.accounting);
    }
    if (result.outcome === 'deferred-backpressure') options.onBackpressure();
    return result.outcome;
  } catch (failure: unknown) {
    const scoped = failure instanceof SelectedAttemptFailure;
    const error = scoped ? failure.error : failure;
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
      if (scoped) options.recordAccounting(RETRY_ACCOUNTING, failure.targets);
      else options.recordAccounting(RETRY_ACCOUNTING);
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

export type SyncOnConnectPeerAccountingEntry<Probe> = {
  readonly outcome: SyncOnConnectPeerOutcome;
  readonly probe: Probe;
} & (
  | { lane: 'selected'; targets: SelectedTargets | undefined }
  | { lane: 'ordinary'; scope: import('./graph-scope.js').SyncOnConnectGraphScope }
);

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

type Claim = {
  lane: 'selected' | 'ordinary';
  keys: ReadonlySet<string> | null;
};

function coverage(entry: SyncOnConnectPeerAccountingEntry<unknown>): Claim {
  if (entry.lane === 'ordinary') return { lane: entry.lane, keys: entry.scope };
  const keys = entry.targets?.map(({ lane, contextGraphId }) => `${lane}:${contextGraphId}`);
  return { lane: entry.lane, keys: keys ? new Set(keys) : null };
}

// A whole ordinary pass covers every graph. A selected attempt whose
// targets were never resolved can only supersede another unresolved attempt.
function subtract<T extends Claim>(claims: T[], success: Claim): T[] {
  return claims.flatMap(claim => {
    if (claim.lane !== success.lane) return [claim];
    if (success.keys === null) return claim.lane === 'ordinary' || claim.keys === null ? [] : [claim];
    if (claim.keys === null) return [claim];
    const keys = new Set([...claim.keys].filter(key => !success.keys!.has(key)));
    return keys.size ? [{ ...claim, keys }] : [];
  });
}

/** One ledger lives until the last runner releases this peer. */
export class PeerQueueRetries {
  private pending: (Claim & { retry: boolean })[] = [];
  private resetDue = false;
  private fresh = false;
  private progress = false;
  private incomplete = false;
  private coverage: 'none' | 'graphs' | 'whole' = 'none';

  settle<Probe>(
    entries: readonly SyncOnConnectPeerAccountingEntry<Probe>[],
    turn: { continuing: boolean; localFailure: boolean; selectedPending: boolean },
  ): CombinedSyncOnConnectPeerAccounting<Probe> | null {
    this.incomplete ||= turn.localFailure;
    let phases: (Claim & { entry: SyncOnConnectPeerAccountingEntry<Probe> })[] = [];
    const hadRetry = this.pending.some(claim => claim.retry);
    for (const entry of entries) {
      const claim = coverage(entry);
      if (entry.lane === 'ordinary' && this.coverage !== 'whole') {
        this.coverage = entry.scope === null ? 'whole' : 'graphs';
      }
      const clear = entry.outcome.reconcilerDisposition === 'clear';
      if (!this.incomplete && clear) this.pending = subtract(this.pending, claim);
      // A later clear supersedes only the targets it actually covered.
      if (clear && !this.incomplete) {
        phases = phases.flatMap(phase => phase.entry.outcome.reconcilerDisposition === 'clear'
          ? [phase] : subtract([phase], claim));
      }
      phases.push({ ...claim, entry });
    }
    const combined = combineSyncOnConnectPeerAccounting(phases.map(phase => phase.entry), this.incomplete);
    if (!combined) return null;
    const retainedRetry = this.pending.some(claim => claim.retry);
    if (hadRetry && !retainedRetry) this.resetDue = true;
    for (const { entry, lane, keys } of phases) {
      const verdict = entry.outcome.reconcilerDisposition;
      if (verdict === 'clear') continue;
      // Repeated retries of one target across many turns take one ledger slot.
      const retry = verdict === 'retry';
      const prior = this.pending.find(item => item.lane === lane && item.retry === retry
        && (item.keys === null) === (keys === null));
      if (!prior) this.pending.push({ lane, keys, retry });
      else if (keys && prior.keys) prior.keys = new Set([...prior.keys, ...keys]);
    }
    this.fresh ||= combined.outcome.fresh;
    this.progress ||= combined.outcome.progress;
    const disposition = combined.outcome.reconcilerDisposition;
    if (turn.continuing && disposition !== 'retry') return null;
    const reconcilerDisposition = (this.pending.length || turn.selectedPending) && disposition === 'clear'
      ? 'defer' : disposition;
    const outcome: SyncOnConnectPeerOutcome = reconcilerDisposition === 'clear'
      ? { reconcilerDisposition, fresh: this.fresh, progress: this.progress }
      : { reconcilerDisposition, fresh: false, progress: this.progress };
    const resetBackoffBeforeRetry = disposition === 'retry' && !retainedRetry
      && (this.resetDue || combined.resetBackoffBeforeRetry);
    this.resetDue = false;
    return {
      probe: combined.probe, resetBackoffBeforeRetry,
      outcome: turn.continuing || this.incomplete || this.coverage === 'graphs'
        ? graphScopedSyncOnConnectPeerOutcome(outcome) : outcome,
    };
  }
}
