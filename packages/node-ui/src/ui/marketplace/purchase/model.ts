// What a purchase holds between Continue and Confirm, shared by the flow that
// sends it and the confirmation that shows it.
import type { FundingRequest, PlanRequest, PlanTopUps, Preview, ServiceRequest, Subscription } from '../api/types.js';

/**
 * What the confirmation shows and what Confirm sends, fixed when Continue is
 * pressed: a funding of the epoch the node's dry run answered for, named by
 * its number so that an epoch boundary cannot move it, with that answer and
 * the plan it saves; or the plan alone. Either way the plan starts with a
 * named epoch after the running one (`fromEpoch`), and only a plan change
 * the user chose to add now (`addNow`) pays anything for the running epoch.
 */
export type Confirming =
  | { kind: 'fund'; request: FundingRequest & { epoch: number }; preview: Preview; plan: PlanRequest; fromEpoch: number }
  | { kind: 'plan'; plan: PlanRequest; fromEpoch: number; addNow?: AddNow };

/** What a plan change also adds to the running epoch, when the user chose that: the epoch, by number, and what it adds. */
export interface AddNow { epoch: number; services: ServiceRequest[]; cost: string }

export type FundConfirming = Extract<Confirming, { kind: 'fund' }>;

/** The node's limit on automatic top-ups for a plan saved without one, and the most it takes (`topUpLimit`). */
export const DEFAULT_TOP_UP_LIMIT = 1;
export const MAX_TOP_UP_LIMIT = 10;

/**
 * The most automatic top-ups can cost in one epoch, in wei, rounded up: `limit` times the budgets' `value`, less the
 * discount (in basis points) of the source that pays them, the one that funded their epoch.
 */
export function topUpCostMost(value: bigint, limit: number, discountBps = 0): bigint {
  const paid = value * BigInt(Math.round(limit * 10_000)) * BigInt(10_000 - discountBps);
  return (paid + 99_999_999n) / 100_000_000n;
}

/**
 * The most automatic top-ups can still cost in the running epoch, `current`, once `limit` is saved, in wei, rounded up,
 * as the node caps them: each budget's own amount, as the node reports it (`topUps`), times the limit, less the
 * automatic top-ups it already had, at the discount of the account that funded the epoch, which pays for them. What a
 * plan change adds now (`added`) raises it by the limit times the addition. A budget the node reports nothing for
 * counts at its whole value with none had: never less than the node allows.
 */
export function runningTopUpCostMost(current: Subscription, topUps: PlanTopUps | null, limit: number, added: readonly ServiceRequest[] = []): bigint {
  const limitBps = BigInt(Math.round(limit * 10_000));
  const reported = topUps?.epoch === current.epoch ? topUps.services : [];
  let left = (added.reduce((sum, a) => sum + BigInt(a.value), 0n) * limitBps) / 10_000n;
  for (const b of current.budgets) {
    const t = reported.find((s) => s.serviceId.toLowerCase() === b.serviceId.toLowerCase());
    const most = (BigInt(t ? t.own : b.value) * limitBps) / 10_000n;
    const had = t ? BigInt(t.toppedUp) : 0n;
    if (most > had) left += most - had;
  }
  const discountBps = current.source.kind === 'account' ? current.source.discountBps : 0;
  return (left * BigInt(10_000 - discountBps) + 9_999n) / 10_000n;
}
