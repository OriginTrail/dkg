// SPDX-License-Identifier: Apache-2.0

import {
  PeerQueueRetries,
  executeSyncOnConnectAttempt,
  type SyncOnConnectAttemptResult, type PreparedSelectedAttempt,
  type SyncOnConnectPeerAccountingEntry,
  type SyncReconcilerAttemptOutcome,
} from './attempt-accounting.js';
import {
  type SyncOnConnectGraphScope,
} from './graph-scope.js';
import type { SyncOnConnectPeerJobRunner } from './peer-scheduler.js';
import type { SyncOnConnectPeerOutcome } from './sync-on-connect.js';

type SyncAttempt = () => PreparedSelectedAttempt | Promise<SyncOnConnectAttemptResult>;

export interface ReconciledSyncOnConnectPeerJobDependencies<SelectedPlan, Probe> {
  readonly acquireProbe: () => Promise<Probe | null>;
  readonly runSelected: (recoveryPlan: SelectedPlan | undefined) => ReturnType<SyncAttempt>;
  readonly runAutomaticSelected?: SyncAttempt;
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
  private readonly retries: PeerQueueRetries;
  private readonly accountingEntries: SyncOnConnectPeerAccountingEntry<Probe>[] = [];
  private automaticSelectedPhase: SyncAttempt | null;
  private pendingInitialProbe: Readonly<{ value: Probe }> | null;
  private ordinaryFailedWithoutAccounting = false;
  private terminalState: 'active' | 'cancelled' | 'finished' = 'active';
  private readonly cancelForLifetime = () => this.cancel();

  constructor(
    private readonly dependencies: ReconciledSyncOnConnectPeerJobDependencies<
      SelectedPlan,
      Probe
    >,
    private readonly options: Readonly<{
      signal: AbortSignal;
      initialProbe?: Probe; retries?: PeerQueueRetries;
    }>,
  ) {
    // A job is one explicit phase plan: optional automatic selected work,
    // followed by invariant ordinary work. An explicitly queued selected lane
    // consumes/replaces the automatic item before ordinary execution.
    this.retries = options.retries ?? new PeerQueueRetries();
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
    return this.runSelectedPhase(() => this.dependencies.runSelected(recoveryPlan));
  }

  async runAutomaticSelectedThenOrdinary(
    contextGraphIds: SyncOnConnectGraphScope = null,
  ): Promise<SyncReconcilerAttemptOutcome> {
    this.assertActive();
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

  finish(continuing = false): void {
    this.options.signal.removeEventListener('abort', this.cancelForLifetime);
    if (this.terminalState !== 'active') return;
    this.terminalState = 'finished';
    const combined = this.retries.settle(this.accountingEntries, {
      continuing, localFailure: this.ordinaryFailedWithoutAccounting,
      selectedPending: this.retries.selectedAttempted && this.dependencies.selectedRetryStillRequired(),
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

  private async runSelectedPhase(attempt: SyncAttempt): Promise<SyncReconcilerAttemptOutcome> {
    this.retries.selectedAttempted = true;
    return this.attemptPhase('selected', attempt);
  }

  private async attemptPhase(
    lane: SyncOnConnectPeerAccountingEntry<Probe>['lane'],
    attempt: SyncAttempt, scope: SyncOnConnectGraphScope = null,
  ): Promise<SyncReconcilerAttemptOutcome> {
    if (this.terminalState !== 'active') return 'not-started';
    const probe = await this.acquirePhaseProbe();
    if (probe === null || this.terminalState !== 'active') return 'not-started';
    const entriesBeforeAttempt = this.accountingEntries.length;
    // The scope was never reached: an earlier pass cannot vouch for it, and the
    // peer is not to blame for it either.
    const recordRefused = () => {
      if (lane === 'ordinary' && this.terminalState === 'active' && this.accountingEntries.length === entriesBeforeAttempt) {
        this.accountingEntries.push({ lane, scope, refused: true });
      }
    };
    try {
      const outcome = await executeSyncOnConnectAttempt(attempt, {
        recordAccounting: (outcome, targets) => {
          if (this.terminalState !== 'active') return;
          this.accountingEntries.push(lane === 'selected'
            ? { lane, outcome, probe, targets }
            : { lane, outcome, probe, scope });
        },
        onBackpressure: (detail) => {
          recordRefused();
          if (this.terminalState === 'active') this.dependencies.logBackpressure(detail);
        },
      });
      if (outcome === 'already-syncing') recordRefused();
      return outcome;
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
