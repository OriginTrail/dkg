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

/** What the round does after an exact or graph action, with how the action counts for the health of its peer. */
export type RecoveryActionDecision =
  | { readonly next: 'terminal'; readonly accounting: 'terminal' }
  | { readonly next: 'continue'; readonly accounting: Exclude<DurableRecoveryAccounting, 'terminal'> }
  | { readonly next: 'next-peer'; readonly accounting: 'failure' }
  | { readonly next: 'deferred'; readonly accounting: 'unchanged' };

export type RecoveryActionOutcome = RecoveryActionDecision & {
  readonly diagnostics: DurableRecoveryDiagnostics;
  /** Whether local admission let the action start. */
  readonly admission: DurableSyncAdmissionOutcome;
};
