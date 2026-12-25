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
  readonly outcome: SyncOnConnectOutcome | 'not-started';
  readonly accounting: SyncOnConnectPeerOutcome | null;
}

export interface SelectedWork {
  readonly targets: SelectedTargets;
  execute(): Promise<SyncOnConnectOutcome>;
}

export interface PreparedSelectedAttempt {
  readonly targets: SelectedTargets;
  execute(): Promise<SyncOnConnectAttemptResult>;
}

export function prepareSelectedAttempt(
  prepare: (account: (outcome: SyncOnConnectPeerOutcome) => void) => SelectedWork | undefined,
): PreparedSelectedAttempt | Promise<SyncOnConnectAttemptResult> {
  let recorded: SyncOnConnectPeerOutcome | undefined;
  const work = prepare(next => { recorded = next; });
  if (!work) return Promise.resolve(terminal('not-started'));
  return {
    targets: work.targets,
    execute: async () => terminal(await work.execute(), recorded),
  };
}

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
  attempt: () => PreparedSelectedAttempt | Promise<SyncOnConnectAttemptResult>,
  options: Readonly<{
    recordAccounting: (accounting: SyncOnConnectPeerOutcome, targets?: SelectedTargets) => void;
    onBackpressure: (detail?: string) => void;
  }>,
): Promise<SyncReconcilerAttemptOutcome> {
  let targets: SelectedTargets | undefined;
  try {
    const operation = attempt();
    if ('execute' in operation) targets = operation.targets;
    const result = await ('execute' in operation ? operation.execute() : operation);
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

type Claim =
  | { lane: 'ordinary'; scope: 'whole' }
  | { lane: 'selected'; scope: 'unknown' }
  | { lane: 'ordinary' | 'selected'; scope: 'targets'; keys: ReadonlySet<string> };

function coverage(entry: SyncOnConnectPeerAccountingEntry<unknown>): Claim {
  if (entry.lane === 'ordinary') return entry.scope === null
    ? { lane: 'ordinary', scope: 'whole' } : { lane: 'ordinary', scope: 'targets', keys: entry.scope };
  if (!entry.targets) return { lane: 'selected', scope: 'unknown' };
  const keys = entry.targets.map(({ lane, contextGraphId }) => `${lane}:${contextGraphId}`);
  return { lane: 'selected', scope: 'targets', keys: new Set(keys) };
}

// Exact success can discharge only the targets it actually covered.
function subtract<T extends Claim>(claims: T[], success: Claim): T[] {
  return claims.flatMap(claim => {
    if (claim.lane !== success.lane) return [claim];
    if (success.scope === 'whole') return [];
    if (success.scope === 'unknown') return claim.scope === 'unknown' ? [] : [claim];
    if (claim.scope !== 'targets') return [claim];
    const keys = new Set([...claim.keys].filter(key => !success.keys.has(key)));
    return keys.size ? [{ ...claim, keys }] : [];
  });
}

type Obligation = Claim & { disposition: 'retry' | 'defer' };

type Owned<Probe> = Obligation & { readonly owner: Recorded<Probe> };

function compact(claims: Obligation[]): Obligation[] {
  const result: Obligation[] = [];
  for (const item of claims) {
    const { lane, disposition, scope } = item;
    const existing = result.find(other => other.lane === lane && other.disposition === disposition && other.scope === scope);
    if (item.scope === 'targets' && existing?.scope === 'targets') {
      existing.keys = new Set([...existing.keys, ...item.keys]);
    } else if (!existing) {
      // Project only durable obligations. Never retain a previous turn's probe.
      if (item.scope === 'targets') result.push({ lane, scope: item.scope, keys: item.keys, disposition });
      else if (item.scope === 'whole') result.push({ lane: 'ordinary', scope: 'whole', disposition });
      else result.push({ lane: 'selected', scope: 'unknown', disposition });
    }
  }
  return result;
}

/** One ledger lives until the last runner releases this peer. Pending work
 * never retains the probes that were used to report an earlier turn. */
export class PeerQueueRetries {
  /** Any runner of this queue tried selected work, so a later one checks what is still open. */
  selectedAttempted = false;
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
    let current: Owned<Probe>[] = [];
    for (const entry of entries) {
      // A skipped whole pass covered nothing: one graph's progress after it is not the peer's.
      if (entry.lane === 'ordinary' && !('refused' in entry && entry.scope === null)) this.observe(entry.scope);
      if ('refused' in entry) {
        this.pending.push({ ...coverage(entry), disposition: 'defer' });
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
      if (this.incomplete) continue;
      if (outcome.partial) {
        current.push({ ...claim, disposition: 'defer', owner: entry });
        continue;
      }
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
