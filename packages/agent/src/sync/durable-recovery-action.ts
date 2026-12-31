// SPDX-License-Identifier: Apache-2.0
import type { DurableSyncCounters, DurableSyncResult } from '../dkg-agent-types.js';
import { DurableSyncAdmissionBoundary, type DurableSyncAdmissionOutcome } from './requester/admission-boundary.js';
export type DurableRecoveryDiagnostics = DurableSyncCounters;
export interface ExactRecoveryActionOutcome {
  readonly diagnostics: DurableRecoveryDiagnostics;
  readonly selection: 'complete' | 'incomplete';
}
/** Strip lane completion at the action boundary; graph completion belongs to the owner. */
export function recoveryActionDiagnostics(result: DurableSyncResult): DurableRecoveryDiagnostics {
  const { complete: _complete, notAttempted: _notAttempted, ...diagnostics } = result;
  return diagnostics;
}
export function exactRecoveryActionOutcome(result: DurableSyncResult, found: boolean): ExactRecoveryActionOutcome {
  return { diagnostics: recoveryActionDiagnostics(result), selection: found && result.complete ? 'complete' : 'incomplete' };
}

/**
 * The result of an action's request, and how far local admission let it go. The request takes an
 * admission boundary of its own to whatever admits its work. Only that boundary is asked, so nothing
 * depends on whether the request threw: then `failed` makes the result of its error.
 */
export async function runRecoveryRequest<T>(
  request: (admission: DurableSyncAdmissionBoundary) => Promise<T>,
  failed: (error: unknown) => T,
): Promise<{ readonly result: T; readonly admission: DurableSyncAdmissionOutcome }> {
  const admission = new DurableSyncAdmissionBoundary();
  let result: T;
  try { result = await request(admission); } catch (error) { result = failed(error); }
  return { result, admission: admission.snapshot() };
}

/** What the round does after an exact or graph action, and how the action counts for the health of its peer. */
export type RecoveryActionDecision =
  /** `boundary`: this node holds everything that the peer lists for the graph, or the peer lists nothing. */
  | { readonly next: 'terminal'; readonly accounting: 'terminal'; readonly boundary: 'complete' | 'empty' }
  /** `unchanged`: the same peer is asked again, from its own state. */
  | { readonly next: 'continue'; readonly accounting: 'success' | 'partial-progress' | 'failure' | 'unchanged' }
  | { readonly next: 'next-peer'; readonly accounting: 'failure' }
  | { readonly next: 'deferred'; readonly accounting: 'unchanged' }
  /** The store is too slow to check the whole graph, and a full download found it complete a while ago: the round ends. */
  | { readonly next: 'wait'; readonly accounting: 'unchanged' };

/** An ended action: what the round does next, and how far local admission let its request go. */
export type EndedRecoveryAction = RecoveryActionDecision & { readonly admission: DurableSyncAdmissionOutcome };
export type RecoveryActionOutcome = EndedRecoveryAction & { readonly diagnostics: DurableRecoveryDiagnostics };

/**
 * What an action showed of its graph:
 * - `no-verdict`: nothing. No peer was asked, or the same one is asked again.
 * - `answered` or `failed`: whether the peer that was asked served the graph. More is to come.
 * - `complete`: this node holds everything that the peer lists for the graph.
 * - `empty`: the peer lists nothing for the graph.
 * - `unconfirmed`: nothing that the peer lists is known to be missing here. The store is too slow to check all of it, and a
 *   full download found the graph complete a while ago. The attempt ends with this.
 */
export type RecoveryObservation = 'no-verdict' | 'answered' | 'failed' | 'complete' | 'empty' | 'unconfirmed';

/** The one place that says it. The owner loop asks once per action, when it has ended. */
export function observationOf(action: EndedRecoveryAction): RecoveryObservation {
  if (action.next === 'terminal') return action.boundary;
  if (action.next === 'wait') return 'unconfirmed';
  if (action.admission !== 'work-started' || action.accounting === 'unchanged') return 'no-verdict';
  return action.accounting === 'failure' ? 'failed' : 'answered';
}
