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

/** The ended request of an action: its result, as far as local admission let it go, or its error. One that threw is never taken for one that did not start. */
export type EndedRecoveryRequest<T> =
  | { readonly status: DurableSyncAdmissionOutcome; readonly result: T }
  | { readonly status: 'threw'; readonly error: unknown };
export type RecoveryRequestStatus = EndedRecoveryRequest<unknown>['status'];

export async function runRecoveryRequest<T extends { readonly admission: DurableSyncAdmissionOutcome }>(
  request: () => Promise<T>,
): Promise<EndedRecoveryRequest<T>> {
  try {
    const result = await request();
    return { status: result.admission, result };
  } catch (error) { return { status: 'threw', error }; }
}

/** What the round does after an exact or graph action, and how the action counts for the health of its peer. */
export type RecoveryActionDecision =
  /** `boundary`: this node holds everything that the peer lists for the graph, or the peer lists nothing. */
  | { readonly next: 'terminal'; readonly accounting: 'terminal'; readonly boundary: 'complete' | 'empty' }
  /** `unchanged`: the same peer is asked again, from its own state. */
  | { readonly next: 'continue'; readonly accounting: 'success' | 'partial-progress' | 'failure' | 'unchanged' }
  | { readonly next: 'next-peer'; readonly accounting: 'failure' }
  | { readonly next: 'deferred'; readonly accounting: 'unchanged' };

/** An ended action: how its request ended, and what the round does next. */
export type EndedRecoveryAction = RecoveryActionDecision & { readonly status: RecoveryRequestStatus };
export type RecoveryActionOutcome = EndedRecoveryAction & { readonly diagnostics: DurableRecoveryDiagnostics };

/**
 * What an action showed of its graph:
 * - `no-verdict`: nothing. No peer was asked, or the same one is asked again.
 * - `answered` or `failed`: whether the peer that was asked served the graph. More is to come.
 * - `complete`: this node holds everything that the peer lists for the graph.
 * - `empty`: the peer lists nothing for the graph.
 */
export type RecoveryObservation = 'no-verdict' | 'answered' | 'failed' | 'complete' | 'empty';

/** The one place that says it. The owner loop asks once per action, when it has ended. */
export function observationOf(action: EndedRecoveryAction): RecoveryObservation {
  if (action.next === 'terminal') return action.boundary;
  const asked = action.status === 'work-started' || action.status === 'threw';
  if (!asked || action.accounting === 'unchanged') return 'no-verdict';
  return action.accounting === 'failure' ? 'failed' : 'answered';
}
