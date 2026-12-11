// What a purchase holds between Continue and Confirm, shared by the flow that
// sends it and the confirmation that shows it.
import type { FundingRequest, PlanRequest, Preview, ServiceRequest } from '../api/types.js';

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
