// SPDX-License-Identifier: Apache-2.0

import {
  PeerQueueRetries,
  executeSyncOnConnectAttempt,
  type SyncOnConnectAttemptResult,
  type SyncOnConnectPeerAccountingEntry,
  type SyncReconcilerAttemptOutcome,
} from './attempt-accounting.js';
import {
  type SyncOnConnectGraphScope,
} from './graph-scope.js';
import type { SyncOnConnectPeerJobRunner } from './peer-scheduler.js';
import type { SyncOnConnectPeerOutcome } from './sync-on-connect.js';

type ReportTargets = (targets: ReadonlySet<string>) => void;
type SelectedAttempt = (report: ReportTargets) => Promise<SyncOnConnectAttemptResult>;
type SyncAttempt = () => Promise<SyncOnConnectAttemptResult>;

export interface ReconciledSyncOnConnectPeerJobDependencies<SelectedPlan, Probe> {
  readonly acquireProbe: () => Promise<Probe | null>;
  readonly runSelected: (
    recoveryPlan: SelectedPlan | undefined, report: ReportTargets,
  ) => Promise<SyncOnConnectAttemptResult>;
  readonly runAutomaticSelected?: SelectedAttempt;
  readonly runOrdinary: (
    contextGraphIds: SyncOnConnectGraphScope,
  ) => Promise<SyncOnConnectAttemptResult>;
  readonly selectedRetryStillRequired: () => boolean;
  readonly resetBackoffBeforeRetry: () => void;
  readonly commitAccounting: (
    outcome: SyncOnConnectPeerOutcome,
    probe: Probe,
  ) => void;
  readonly logBackpressure: (detail?: string) => void;
}

/**
 * One peer-job transaction: lazy probe acquisition, ordered phase accounting,
 * cancellation, and exactly one final reconciler commit.
 */
export class ReconciledSyncOnConnectPeerJobRunner<SelectedPlan, Probe>
implements SyncOnConnectPeerJobRunner<SelectedPlan> {
  private readonly accountingEntries: SyncOnConnectPeerAccountingEntry<Probe>[] = [];
  private selectedPhaseExecuted = false;
  private automaticSelectedPhase: SelectedAttempt | null;
  private pendingInitialProbe: Readonly<{ value: Probe }> | null;
  private ordinaryFailedWithoutAccounting = false;
  /** What this job's ordinary passes covered: nothing yet, some graphs, or the whole scope. */
  private ordinaryCoverage: 'none' | 'graphs' | 'whole' = 'none';
  private terminalState: 'active' | 'cancelled' | 'finished' = 'active';
  private readonly cancelForLifetime = () => this.cancel();

  constructor(
    private readonly dependencies: ReconciledSyncOnConnectPeerJobDependencies<
      SelectedPlan,
      Probe
    >,
    private readonly options: Readonly<{
      signal: AbortSignal;
      initialProbe?: Probe;
    }>,
  ) {
    // A job is one explicit phase plan: optional automatic selected work,
    // followed by invariant ordinary work. An explicitly queued selected lane
    // consumes/replaces the automatic item before ordinary execution.
    this.automaticSelectedPhase = this.dependencies.runAutomaticSelected ?? null;
    this.pendingInitialProbe = options.initialProbe === undefined
      ? null
      : { value: options.initialProbe };
    if (options.signal.aborted) this.cancel();
    else options.signal.addEventListener('abort', this.cancelForLifetime, { once: true });
  }

  async runSelected(recoveryPlan?: SelectedPlan): Promise<SyncReconcilerAttemptOutcome> {
    this.assertActive();
    this.automaticSelectedPhase = null;
    return this.runSelectedPhase(report => this.dependencies.runSelected(recoveryPlan, report));
  }

  async runAutomaticSelectedThenOrdinary(
    contextGraphIds: SyncOnConnectGraphScope = null,
  ): Promise<SyncReconcilerAttemptOutcome> {
    this.assertActive();
    if (contextGraphIds === null) this.ordinaryCoverage = 'whole';
    else if (this.ordinaryCoverage === 'none') this.ordinaryCoverage = 'graphs';
    const automaticSelectedPhase = this.automaticSelectedPhase;
    this.automaticSelectedPhase = null;
    let selectedPhaseFailed = false;
    let selectedError: unknown;
    if (automaticSelectedPhase !== null) {
      try {
        await this.runSelectedPhase(automaticSelectedPhase);
      } catch (error: unknown) {
        // Automatic selected work must not starve unrelated ordinary work.
        // Its retry accounting remains in the job ledger and its error is
        // reported by the owning ordinary lane after that work drains.
        selectedPhaseFailed = true;
        selectedError = error;
      }
    }
    let ordinaryOutcome: SyncReconcilerAttemptOutcome;
    try {
      ordinaryOutcome = await this.attemptPhase(
        'ordinary',
        () => this.dependencies.runOrdinary(contextGraphIds), contextGraphIds,
      );
    } catch (ordinaryError: unknown) {
      if (selectedPhaseFailed) {
        throw new AggregateError(
          [selectedError, ordinaryError],
          'Automatic selected and ordinary sync-on-connect phases both failed',
        );
      }
      throw ordinaryError;
    }
    if (selectedPhaseFailed) throw selectedError;
    return ordinaryOutcome;
  }

  cancel(): void {
    this.options.signal.removeEventListener('abort', this.cancelForLifetime);
    if (this.terminalState !== 'active') return;
    this.terminalState = 'cancelled';
    this.automaticSelectedPhase = null;
    this.pendingInitialProbe = null;
    this.accountingEntries.length = 0;
  }

  finish(retries = new PeerQueueRetries(), continuing = false): void {
    this.options.signal.removeEventListener('abort', this.cancelForLifetime);
    if (this.terminalState !== 'active') return;
    this.terminalState = 'finished';
    const combined = retries.settle(this.accountingEntries, {
      continuing, coverage: this.ordinaryCoverage, localFailure: this.ordinaryFailedWithoutAccounting,
      selectedPending: this.selectedPhaseExecuted && this.dependencies.selectedRetryStillRequired(),
    });
    this.accountingEntries.length = 0;
    if (!combined) return;
    if (combined.resetBackoffBeforeRetry) this.dependencies.resetBackoffBeforeRetry();
    this.dependencies.commitAccounting(combined.outcome, combined.probe);
  }

  private assertActive(): void {
    if (this.terminalState !== 'active') {
      throw new Error(`Sync-on-connect peer job is already ${this.terminalState}`);
    }
  }

  private async acquirePhaseProbe(): Promise<Probe | null> {
    const initial = this.pendingInitialProbe;
    if (initial !== null) {
      this.pendingInitialProbe = null;
      return initial.value;
    }
    return this.dependencies.acquireProbe();
  }

  private async runSelectedPhase(attempt: SelectedAttempt): Promise<SyncReconcilerAttemptOutcome> {
    this.selectedPhaseExecuted = true;
    return this.attemptPhase('selected', attempt);
  }

  private async attemptPhase(
    lane: SyncOnConnectPeerAccountingEntry<Probe>['lane'],
    attempt: SelectedAttempt | SyncAttempt, scope?: SyncOnConnectGraphScope,
  ): Promise<SyncReconcilerAttemptOutcome> {
    if (this.terminalState !== 'active') return 'not-started';
    const probe = await this.acquirePhaseProbe();
    if (probe === null || this.terminalState !== 'active') return 'not-started';
    const entriesBeforeAttempt = this.accountingEntries.length;
    try {
      return await executeSyncOnConnectAttempt(() => attempt(targets => { scope = targets; }), {
        recordAccounting: (outcome) => {
          if (this.terminalState === 'active') {
            // A later selected generation supersedes the earlier selected
            // disposition for the same admission. Ordinary outcomes are kept:
            // a selected clear must never erase an unrelated ordinary retry.
            if (lane === 'selected') {
              for (let i = this.accountingEntries.length - 1; i >= 0; i -= 1) {
                const previous = this.accountingEntries[i]!;
                if (previous.lane !== 'selected') continue;
                if (previous.scope && scope) {
                  const remaining = new Set([...previous.scope].filter(target => !scope!.has(target)));
                  if (remaining.size) {
                    this.accountingEntries[i] = { ...previous, scope: remaining };
                    continue;
                  }
                } else if (previous.scope !== scope) continue;
                this.accountingEntries.splice(i, 1);
              }
            }
            this.accountingEntries.push({ lane, outcome, probe, scope });
          }
        },
        onBackpressure: (detail) => {
          if (this.terminalState === 'active') this.dependencies.logBackpressure(detail);
        },
      });
    } catch (error: unknown) {
      if (
        lane === 'ordinary'
        && this.accountingEntries.length === entriesBeforeAttempt
      ) {
        this.ordinaryFailedWithoutAccounting = true;
      }
      throw error;
    }
  }
}
