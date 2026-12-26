// SPDX-License-Identifier: Apache-2.0
import type { DurableSyncResult } from '../dkg-agent-types.js';
import type { DurableRecoveryAccounting } from './durable-recovery-peer-health.js';
import type { DurableSyncAdmissionOutcome } from './requester/admission-boundary.js';
export type DurableRecoveryDiagnostics = Omit<DurableSyncResult, 'complete'>;
export interface ExactRecoveryActionOutcome {
  readonly diagnostics: DurableRecoveryDiagnostics;
  readonly selection: 'complete' | 'incomplete';
  /** Whether local admission let the request start. */
  readonly admission: DurableSyncAdmissionOutcome;
}
/** Strip lane completion at the action boundary; graph completion belongs to the owner. */
export function recoveryActionDiagnostics(result: DurableSyncResult): DurableRecoveryDiagnostics {
  const { complete: _complete, ...diagnostics } = result;
  return diagnostics;
}
export function exactRecoveryActionOutcome(
  result: DurableSyncResult, found: boolean, admission: DurableSyncAdmissionOutcome,
): ExactRecoveryActionOutcome {
  return { diagnostics: recoveryActionDiagnostics(result), selection: found && result.complete ? 'complete' : 'incomplete', admission };
}

/** What the round does after an action, with how the action counts for the health of its peer. */
export type RecoveryActionDecision =
  | { readonly next: 'terminal'; readonly accounting: 'terminal' }
  | { readonly next: 'continue'; readonly accounting: Exclude<DurableRecoveryAccounting, 'terminal'> }
  | { readonly next: 'next-peer'; readonly accounting: 'failure' }
  | { readonly next: 'deferred'; readonly accounting: 'unchanged' };

export type RecoveryActionOutcome = RecoveryActionDecision & {
  readonly diagnostics: DurableRecoveryDiagnostics;
  /** What came of asking the peer. Undefined when this action says nothing about it. */
  readonly peerVerdict: 'answered' | 'failed' | undefined;
};

/** The outcome of one exact or graph action. The only place that judges the peer. */
export function recoveryActionOutcome(
  admission: DurableSyncAdmissionOutcome, diagnostics: DurableRecoveryDiagnostics, decision: RecoveryActionDecision,
): RecoveryActionOutcome {
  // A slice that threw reports no admission, but says that its peer failed.
  const peerAsked = admission === 'work-started' || (diagnostics.failedPeers ?? 0) > 0;
  // Unchanged is no verdict: the same peer is asked again, or was not asked.
  const peerVerdict = !peerAsked || decision.accounting === 'unchanged' ? undefined
    : decision.accounting === 'failure' ? 'failed' : 'answered';
  return { ...decision, diagnostics, peerVerdict };
}
