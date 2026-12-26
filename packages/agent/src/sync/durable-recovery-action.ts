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

/**
 * What an action showed of its graph, for the figures of the `sync_progress` line:
 * - `no-verdict`: nothing. No peer was asked, or the same one is asked again.
 * - `answered` or `failed`: whether the peer that was asked served the graph. More is to come.
 * - `complete`: this node holds everything that the peer lists for the graph.
 * - `empty`: the peer lists nothing for the graph.
 */
export type RecoveryObservation = 'no-verdict' | 'answered' | 'failed' | 'complete' | 'empty';

export type RecoveryActionOutcome = RecoveryActionDecision & {
  readonly diagnostics: DurableRecoveryDiagnostics;
  /** Whether local admission let the action start. */
  readonly admission: DurableSyncAdmissionOutcome;
  readonly observation: RecoveryObservation;
};

export function recoveryActionOutcome(
  decision: RecoveryActionDecision, admission: DurableSyncAdmissionOutcome, diagnostics: DurableRecoveryDiagnostics,
): RecoveryActionOutcome {
  return { ...decision, admission, diagnostics, observation: observationOf(decision, admission, diagnostics) };
}

function observationOf(
  { next, accounting }: RecoveryActionDecision, admission: DurableSyncAdmissionOutcome, diagnostics: DurableRecoveryDiagnostics,
): RecoveryObservation {
  if (next === 'terminal') return (diagnostics.emptyResponses ?? 0) > 0 ? 'empty' : 'complete';
  // A slice that threw reports no admission, but says that its peer failed.
  const asked = admission === 'work-started' || (diagnostics.failedPeers ?? 0) > 0;
  // Unchanged: the same peer is asked again, or none was.
  if (!asked || accounting === 'unchanged') return 'no-verdict';
  return accounting === 'failure' ? 'failed' : 'answered';
}
