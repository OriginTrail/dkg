// SPDX-License-Identifier: Apache-2.0
import type { DurableSyncResult } from '../dkg-agent-types.js';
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

/**
 * What an action showed of its graph:
 * - `no-verdict`: nothing. No peer was asked, or the same one is asked again.
 * - `answered` or `failed`: whether the peer that was asked served the graph. More is to come.
 * - `complete`: this node holds everything that the peer lists for the graph.
 * - `empty`: the peer lists nothing for the graph.
 */
export type RecoveryObservation = 'no-verdict' | 'answered' | 'failed' | 'complete' | 'empty';

/** What the round does after an exact or graph action, how the action counts for the health of its peer, and what it showed. */
export type RecoveryActionDecision =
  | { readonly next: 'terminal'; readonly accounting: 'terminal'; readonly observation: 'complete' | 'empty' }
  | { readonly next: 'continue'; readonly accounting: 'success' | 'partial-progress'; readonly observation: 'answered' | 'no-verdict' }
  | { readonly next: 'continue'; readonly accounting: 'failure'; readonly observation: 'failed' | 'no-verdict' }
  | { readonly next: 'continue'; readonly accounting: 'unchanged'; readonly observation: 'no-verdict' }
  | { readonly next: 'next-peer'; readonly accounting: 'failure'; readonly observation: 'failed' | 'no-verdict' }
  | { readonly next: 'deferred'; readonly accounting: 'unchanged'; readonly observation: 'no-verdict' };

export type RecoveryActionOutcome = RecoveryActionDecision & { readonly diagnostics: DurableRecoveryDiagnostics };
