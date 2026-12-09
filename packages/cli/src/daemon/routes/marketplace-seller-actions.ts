// SPDX-License-Identifier: Apache-2.0
//
// The seller's actions on one of its offerings (OT-RFC-27), under
// /api/marketplace: POST /seller/offerings/:serviceId/pause, /resume,
// /withdraw, /publish and /check. They need selling on and the node-admin
// token; `packages/marketplace` takes each one (seller-actions.ts), and a
// refusal maps as on the seller's reads. Pausing and withdrawing are kept on
// disk, so a restart keeps them. An action kept though the offering cannot be
// read after it answers what it set, marked `detailUnavailable`, not an error.

import { checkBackendView, offeringActionView, type OfferingAction } from '@origintrail-official/dkg-marketplace';
import type { RequestContext } from './context.js';
import { adminOnly, answerSellerRoute, sellerOf } from './marketplace-seller-reads.js';

const PREFIX = '/api/marketplace';
const ACTION = /^\/seller\/offerings\/(0x[0-9a-fA-F]{64})\/(pause|resume|withdraw|publish|check)$/;

/** Answer the request when it is an action on an offering: `true` once answered, `false` for any other request. */
export async function handleMarketplaceSellerActions(ctx: RequestContext): Promise<boolean> {
  const action = ctx.req.method === 'POST' ? ACTION.exec(ctx.path.slice(PREFIX.length)) : null;
  if (!action) return false;
  const serviceId = action[1]!;
  const name = action[2] as OfferingAction | 'check';
  await answerSellerRoute(ctx.res, async () => {
    adminOnly(ctx, 'pause, resume, withdraw, publish or check an offering');
    const seller = sellerOf(ctx);
    return name === 'check' ? checkBackendView(seller, serviceId) : offeringActionView(seller, serviceId, name, ctx.marketplaceGateway);
  });
  return true;
}
