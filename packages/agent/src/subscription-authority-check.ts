// SPDX-License-Identifier: Apache-2.0
import { BoundedOperationTimeoutError, createAbortError, isBoundedOperationTimeoutError, runBoundedOperation } from './bounded-operation.js';
import { contextGraphReadAuthorityDependencyOf, unavailableContextGraphReadAuthorityDecision,
  type ContextGraphReadAuthorityDecision } from './context-graph-read-authority.js';
import type { SubscriptionRetryLease, SubscriptionRetryRow } from './subscription-retry-executor.js';

/** How long the authority checks of one attempt may take. */
export interface SubscriptionAuthorityCheckLimits {
  readonly row: Readonly<Pick<SubscriptionRetryRow<unknown>, 'expiresAt'>>;
  readonly lease: SubscriptionRetryLease;
  /** For one check, which also ends with the row. */
  readonly timeoutMs: number;
  /** The clock of the row. */
  now(): number;
  readonly signal: AbortSignal;
}

function runWithin<T>(
  { row, lease, timeoutMs, now, signal }: SubscriptionAuthorityCheckLimits, work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const label = 'Subscription retry';
  const leftMs = Math.min(timeoutMs, row.expiresAt - now());
  if (!lease.isCurrent()) throw createAbortError(`${label} retired`);
  if (leftMs <= 0) throw new BoundedOperationTimeoutError(label, 0);
  return runBoundedOperation(work, { timeoutMs: leftMs, signal, label });
}

/** Authority policy converts bounded transport failures to the canonical decision. */
export async function checkSubscriptionAuthority(
  limits: SubscriptionAuthorityCheckLimits,
  work: (signal: AbortSignal) => Promise<ContextGraphReadAuthorityDecision>,
): Promise<ContextGraphReadAuthorityDecision> {
  try { return await runWithin(limits, work); }
  catch (error) {
    return unavailableContextGraphReadAuthorityDecision('legacy-local',
      isBoundedOperationTimeoutError(error) ? 'authority-check-timeout' : 'unexpected-authority-error',
      contextGraphReadAuthorityDependencyOf(error));
  }
}
