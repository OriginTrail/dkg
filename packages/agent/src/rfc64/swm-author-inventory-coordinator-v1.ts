import type { TimestampMsV1 } from '@origintrail-official/dkg-core';

import { inventoryPersistenceFailure } from './inventory-persistence-failure.js';
import { Rfc64SwmAuthorInventoryProducerErrorV1 } from './swm-author-inventory-input-v1.js';

/** One attempt's plan: a result that needs no new head, or a successor to sign and commit. */
export type SwmInventoryAttemptPlanV1<TPlan, TResult> =
  | Readonly<{ kind: 'return'; result: TResult }>
  | Readonly<{
      kind: 'commit';
      plan: TPlan;
      /** The successor is issued no earlier than these: its predecessor's issuance and its rows' sharing. */
      notBefore: readonly (TimestampMsV1 | undefined)[];
    }>;

/**
 * What one inventory representation, flat or paged, does in a mutation. Its
 * store plans and commits; the coordinator owns issuance time, the order of
 * signing and committing, and the retry bound.
 */
export interface SwmInventoryRepresentationStepsV1<TPlan, TSigned, TResult> {
  /** Reads the current head and plans from it. 'moved' spends the attempt without signing. */
  plan(attempt: number): Promise<SwmInventoryAttemptPlanV1<TPlan, TResult> | 'moved'>;
  /** Signs the planned successor, chained to the head it was planned from. */
  sign(plan: TPlan, issuedAt: TimestampMsV1): Promise<TSigned>;
  /** Commits only over the planned head: 'moved' when another write got there first. */
  commit(plan: TPlan, signed: TSigned, attempt: number): TResult | 'moved';
}

/**
 * The one mutation lifecycle of every SWM author inventory writer: plan from
 * the current signed head, sign a successor, and commit it over that head, at
 * most `maxCasAttempts` times. A write that keeps losing to others fails as a
 * retryable persistence failure.
 */
export async function coordinateSwmInventoryMutationV1<TPlan, TSigned, TResult>(
  prepared: Readonly<{ issuedAt: TimestampMsV1; maxCasAttempts: number }>,
  operation: string,
  steps: SwmInventoryRepresentationStepsV1<TPlan, TSigned, TResult>,
): Promise<TResult> {
  for (let attempt = 1; attempt <= prepared.maxCasAttempts; attempt += 1) {
    const next = await steps.plan(attempt);
    if (next === 'moved') continue;
    if (next.kind === 'return') return next.result;
    const signed = await steps.sign(next.plan, successorIssuedAtV1(prepared.issuedAt, next.notBefore));
    const committed = steps.commit(next.plan, signed, attempt);
    if (committed !== 'moved') return committed;
  }
  throw inventoryPersistenceFailure(new Rfc64SwmAuthorInventoryProducerErrorV1(
    'swm-inventory-producer-conflict',
    `SWM inventory ${operation} did not converge after ${prepared.maxCasAttempts} CAS attempts`,
  ));
}

/** A successor is issued no earlier than requested, than its predecessor, or than any row it holds was shared. */
export function successorIssuedAtV1(
  requested: TimestampMsV1,
  notBefore: readonly (TimestampMsV1 | undefined)[],
): TimestampMsV1 {
  let issuedAt = BigInt(requested);
  for (const time of notBefore) {
    if (time !== undefined && BigInt(time) > issuedAt) issuedAt = BigInt(time);
  }
  return issuedAt.toString() as TimestampMsV1;
}
