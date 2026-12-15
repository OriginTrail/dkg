// A plan change as the pages send it: a plan alone, or a plan with an
// addition to the running epoch and the key the node sends that addition at
// most once for. An addition without its key, or a key alone, fails the type
// check, so no caller can send an addition the node would refuse.
import type { PlanChangeRequest } from '../src/ui/marketplace/api/pending-types.js';
import type { PlanRequest } from '../src/ui/marketplace/api/types.js';

const plan: PlanRequest = { services: [], source: { kind: 'wallet' }, renew: false };
const addNow = { epoch: 664, services: [] };
const key = '3f2b9c1e-7d4a-4e8b-9c6f-1a2b3c4d5e6f';

export const planAlone: PlanChangeRequest = { plan, fromEpoch: 665 };
export const withItsKey: PlanChangeRequest = { plan, fromEpoch: 665, addNow, idempotencyKey: key };
// @ts-expect-error an addition goes with its key
export const withoutAKey: PlanChangeRequest = { plan, fromEpoch: 665, addNow };
// @ts-expect-error a key goes with an addition
export const keyAlone: PlanChangeRequest = { plan, fromEpoch: 665, idempotencyKey: key };
