// SPDX-License-Identifier: Apache-2.0
//
// GET /api/marketplace/statements (OT-RFC-27): a statement per epoch the node
// funded, newest first, for the History page. It shows money, so it is the
// node admin's alone, as the access keys and their calls are. It reads the
// gateway's reconciliation, so it answers while the gateway runs, which is
// whenever buying runs: a buyer whose gateway cannot start is stopped with it.
// `packages/marketplace` builds the answer.

import { MarketplaceRefusal, statementsView, type Buyer } from '@origintrail-official/dkg-marketplace';
import { canAdministerNode } from '../../auth.js';
import type { RequestContext } from './context.js';

/** The answer to `GET /statements`, or `undefined` for any other route. */
export async function statementsRouteAnswer(buyer: Buyer, method: string, route: string, ctx: RequestContext): Promise<unknown> {
  if (method !== 'GET' || route !== '/statements') return undefined;
  if (!canAdministerNode(ctx.actor.authentication)) throw new MarketplaceRefusal('NodeAdminRequired');
  if (!ctx.marketplaceGateway) throw new MarketplaceRefusal('MarketplaceOff');
  return statementsView(buyer, ctx.marketplaceGateway);
}
