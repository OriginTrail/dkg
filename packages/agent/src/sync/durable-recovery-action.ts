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

/** How the request of an action ended: as far as local admission let it go, or with an error. */
export type RecoveryRequestEnd = DurableSyncAdmissionOutcome | 'threw';

/** Runs the request of an action. `failed` makes the outcome of one that throws, which is never taken for one that did not start. */
export async function runRecoveryRequest<T extends { readonly admission: DurableSyncAdmissionOutcome }>(
  request: () => Promise<T>, failed: (error: unknown) => Omit<T, 'admission'>,
): Promise<{ readonly outcome: Omit<T, 'admission'>; readonly requestEnd: RecoveryRequestEnd }> {
  try {
    const outcome = await request();
    return { outcome, requestEnd: outcome.admission };
  } catch (error) { return { outcome: failed(error), requestEnd: 'threw' }; }
}

/** What the round does after an exact or graph action, and how the action counts for the health of its peer. */
export type RecoveryActionDecision =
  /** `boundary`: this node holds everything that the peer lists for the graph, or the peer lists nothing. */
  | { readonly next: 'terminal'; readonly accounting: 'terminal'; readonly boundary: 'complete' | 'empty' }
  /** `unchanged`: the same peer is asked again, from its own state. */
  | { readonly next: 'continue'; readonly accounting: 'success' | 'partial-progress' | 'failure' | 'unchanged' }
  | { readonly next: 'next-peer'; readonly accounting: 'failure' }
  | { readonly next: 'deferred'; readonly accounting: 'unchanged' };

export type RecoveryActionOutcome = RecoveryActionDecision & {
  readonly requestEnd: RecoveryRequestEnd;
  readonly diagnostics: DurableRecoveryDiagnostics;
};

/**
 * What an action showed of its graph:
 * - `no-verdict`: nothing. No peer was asked, or the same one is asked again.
 * - `answered` or `failed`: whether the peer that was asked served the graph. More is to come.
 * - `complete`: this node holds everything that the peer lists for the graph.
 * - `empty`: the peer lists nothing for the graph.
 */
export type RecoveryObservation = 'no-verdict' | 'answered' | 'failed' | 'complete' | 'empty';

/** The one place that says it, from how the request ended and what the round does next. */
export function observationOf(outcome: RecoveryActionDecision & { readonly requestEnd: RecoveryRequestEnd }): RecoveryObservation {
  if (outcome.next === 'terminal') return outcome.boundary;
  const asked = outcome.requestEnd === 'work-started' || outcome.requestEnd === 'threw';
  if (!asked || outcome.accounting === 'unchanged') return 'no-verdict';
  return outcome.accounting === 'failure' ? 'failed' : 'answered';
}
