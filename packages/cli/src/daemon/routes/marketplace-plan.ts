// SPDX-License-Identifier: Apache-2.0
//
// The plan's schedule and its changes, under /api/marketplace (OT-RFC-27):
// GET /plan/schedule, every payment the renewal job will make, and POST
// /plan/changes, a plan saved from an epoch after the running one, which adds
// to the running epoch only what the request names. `packages/marketplace`
// builds each answer; the marketplace routes check the caller and map refusals
// as for every other route: a change needs the node-admin token, the schedule
// any valid token.

import { changePlan, scheduleView, type Buyer } from '@origintrail-official/dkg-marketplace';

/** The answer to a plan route, or `undefined` when none matches; `body` reads the request's JSON body. */
export async function planRouteAnswer(buyer: Buyer, method: string, route: string, body: () => Promise<unknown>): Promise<unknown> {
  if (method === 'GET' && route === '/plan/schedule') return scheduleView(buyer, await buyer.store.readPlan());
  if (method === 'POST' && route === '/plan/changes') return changePlan(buyer, await body());
  return undefined;
}
