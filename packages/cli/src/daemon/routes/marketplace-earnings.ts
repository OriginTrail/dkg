// SPDX-License-Identifier: Apache-2.0
//
// GET /api/marketplace/seller/earnings (OT-RFC-27): how this node is paid as a
// seller, as the chain computes it: this epoch as an estimate, the ended
// epochs, and what selling cost this epoch. It shows money, so it is the node
// admin's alone, as the access keys are; and it answers while selling runs.
// `packages/marketplace` builds the answer; refusals and chain errors map as
// on the other marketplace routes.

import { isHubBindingNotFoundError } from '@origintrail-official/dkg-chain';
import { earningsView, refusalOf } from '@origintrail-official/dkg-marketplace';
import { canAdministerNode } from '../../auth.js';
import { jsonResponse, respondIfChainRpcTransportError, sanitizeRpcMessage } from '../http-utils.js';
import type { RequestContext } from './context.js';

const refusal = (code: string, error: string, status: number) => ({ status, body: { error, code, retryable: status === 503 } });

export async function handleSellerEarnings(ctx: RequestContext): Promise<void> {
  const { res } = ctx;
  const seller = ctx.marketplaceSeller;
  const refused = !seller
    ? refusal('MarketplaceOff', 'Selling is off on this node: it needs marketplace.seller.enabled and a chain with the marketplace contracts', 503)
    : !canAdministerNode(ctx.actor.authentication)
      ? refusal('NodeAdminRequired', "A node-admin token is required to read the seller's earnings", 403)
      : null;
  if (refused) return jsonResponse(res, refused.status, refused.body);
  try {
    return jsonResponse(res, 200, await earningsView(seller!));
  } catch (err) {
    const refusedByChain = refusalOf(err);
    if (refusedByChain) {
      return jsonResponse(res, 409, { error: `${refusedByChain.code}(${refusedByChain.args.join(', ')})`, code: refusedByChain.code, args: refusedByChain.args, retryable: false });
    }
    if (isHubBindingNotFoundError(err)) return jsonResponse(res, 503, { error: 'The chain has no marketplace contracts', code: 'MarketplaceOff', retryable: true });
    if (respondIfChainRpcTransportError(res, err, { retryable: true })) return;
    return jsonResponse(res, 500, { error: sanitizeRpcMessage(err instanceof Error ? err.message : String(err)), code: 'Error', retryable: false });
  }
}
