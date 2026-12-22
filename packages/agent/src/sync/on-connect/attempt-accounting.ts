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

export interface SelectedWork {
  readonly targets: SelectedTargets;
  execute(): Promise<SyncOnConnectOutcome>;
}

export type SelectedAdmission = (targets: SelectedTargets) => void;

function terminal(outcome: SyncOnConnectAttemptResult['outcome'], recorded?: SyncOnConnectPeerOutcome) {
  return { outcome, accounting: recorded ?? (outcomeNeedsRetryAccounting(outcome) ? RETRY_ACCOUNTING : null) };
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
  return Object.freeze(terminal(outcome, accounting));
}

/**
 * Apply the common attempt policy to either an immediate accounting sink or a
 * deferred peer-job accumulator. Callers only choose the sink; normalization,
 * local-backpressure logging, and error propagation stay centralized here.
 */
export async function executeSyncOnConnectAttempt(
  attempt: (admitted: SelectedAdmission) => Promise<SyncOnConnectAttemptResult>,
  options: Readonly<{
    recordAccounting: (accounting: SyncOnConnectPeerOutcome, targets?: SelectedTargets) => void;
    onBackpressure: (detail?: string) => void;
  }>,
): Promise<SyncReconcilerAttemptOutcome> {
  let targets: SelectedTargets | undefined;
  try {
    const result = await attempt(scope => { targets = scope; });
    targets = result.targets ?? targets;
    if (result.accounting !== null) {
      if (targets) options.recordAccounting(result.accounting, targets);
      else options.recordAccounting(result.accounting);
    }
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
      if (targets) options.recordAccounting(RETRY_ACCOUNTING, targets);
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

type Recorded<Probe> = {
  readonly outcome: SyncOnConnectPeerOutcome;
  readonly probe: Probe;
} & (
  | { lane: 'selected'; targets: SelectedTargets | undefined }
  | { lane: 'ordinary'; scope: import('./graph-scope.js').SyncOnConnectGraphScope }
);

export type SyncOnConnectPeerAccountingEntry<Probe> = Recorded<Probe> |
  { lane: 'ordinary'; scope: import('./graph-scope.js').SyncOnConnectGraphScope; refused: true };

type Claim = {
  lane: 'selected' | 'ordinary';
  keys: ReadonlySet<string> | null;
};

function coverage(entry: Recorded<unknown>): Claim {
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

type Obligation = Claim & { disposition: 'retry' | 'defer' };

function compact(claims: Obligation[]): Obligation[] {
  const result: Obligation[] = [];
  for (const { lane, keys, disposition } of claims) {
    const existing = result.find(item => item.lane === lane && item.disposition === disposition
      && (item.keys === null) === (keys === null));
    if (!existing) result.push({ lane, keys, disposition });
    else if (keys && existing.keys) existing.keys = new Set([...existing.keys, ...keys]);
  }
  return result;
}

/** One ledger lives until the last runner releases this peer. Pending work
 * never retains the probes that were used to report an earlier turn. */
export class PeerQueueRetries {
  private pending: Obligation[] = [];
  private resetDue = false;
  private fresh = false;
  private progress = false;
  private incomplete = false;
  private coverage: 'none' | 'graphs' | 'whole' = 'none';

  private observe(scope: import('./graph-scope.js').SyncOnConnectGraphScope): void {
    if (this.coverage !== 'whole') this.coverage = scope === null ? 'whole' : 'graphs';
  }

  settle<Probe>(
    entries: readonly SyncOnConnectPeerAccountingEntry<Probe>[],
    turn: { continuing: boolean; localFailure: boolean; selectedPending: boolean },
  ): CombinedSyncOnConnectPeerAccounting<Probe> | null {
    this.incomplete ||= turn.localFailure;
    let clear: Recorded<Probe> | undefined;
    let last: Recorded<Probe> | undefined;
    let current: (Obligation & { owner: Recorded<Probe> })[] = [];
    for (const entry of entries) {
      if (entry.lane === 'ordinary') this.observe(entry.scope);
      if ('refused' in entry) {
        this.pending.push({ lane: entry.lane, keys: entry.scope, disposition: 'defer' });
        continue;
      }
      last = entry;
      const claim = coverage(entry);
      const outcome = entry.outcome;
      this.progress ||= outcome.progress;
      if (outcome.reconcilerDisposition !== 'clear') {
        current.push({ ...claim, disposition: outcome.reconcilerDisposition, owner: entry });
        continue;
      }
      if (this.incomplete || outcome.partial) continue;
      clear = entry;
      this.fresh ||= outcome.fresh;
      this.pending = subtract(this.pending, claim);
      current = subtract(current, claim);
      if (!this.pending.length && !current.length) this.resetDue = true;
    }
    const retry = current.slice().reverse().find(item => item.disposition === 'retry');
    const owner = retry?.owner ?? current.at(-1)?.owner ?? clear ?? last;
    const earned = this.resetDue && !this.incomplete && !this.pending.some(item => item.disposition === 'retry');
    this.pending = compact([...this.pending, ...current]);
    if (!owner || (!retry && (turn.continuing || this.incomplete))) return null;
    const unresolved = this.pending.length > 0 || turn.selectedPending || !clear;
    const outcome: SyncOnConnectPeerOutcome = unresolved
      ? { reconcilerDisposition: retry !== undefined ? 'retry' : 'defer', fresh: false, progress: this.progress }
      : { reconcilerDisposition: 'clear', fresh: this.fresh, progress: this.progress };
    this.resetDue = false;
    return {
      probe: owner.probe, resetBackoffBeforeRetry: retry !== undefined && earned,
      outcome: turn.continuing || this.incomplete || this.coverage === 'graphs'
        ? graphScopedSyncOnConnectPeerOutcome(outcome) : outcome,
    };
  }
}
