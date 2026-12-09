// SPDX-License-Identifier: Apache-2.0
//
// Access to Conviction Accounts from a browser wallet, under /api/marketplace
// (OT-RFC-27): GET /accounts/of/:owner, the accounts any wallet owns as this
// node reads them on chain, and POST /accounts/:accountId/wallet-grant, what
// the owner's wallet sends to add this node's buyer wallet, with the node's
// consent. The node sends nothing and never holds the owner's key; the page
// reads the result from GET /accounts/of/:owner. `packages/marketplace`
// builds each answer; the marketplace routes check the caller and map
// refusals: preparing a grant signs a consent, so it needs the node-admin
// token, as every write does.

import { ethers } from 'ethers';
import { PlanError, parseWei, prepareWalletGrant, walletAccountsView, type Buyer } from '@origintrail-official/dkg-marketplace';

function ownerOf(raw: unknown): string {
  if (typeof raw !== 'string' || !ethers.isAddress(raw)) throw new PlanError('owner must be an EVM address');
  return ethers.getAddress(raw);
}

/** The answer to an account-access route, or `undefined` when none matches; `body` reads the request's JSON body. */
export async function accountAccessRouteAnswer(
  buyer: Buyer,
  method: string,
  route: string,
  body: () => Promise<Record<string, unknown>>,
): Promise<unknown> {
  const of = /^\/accounts\/of\/([^/]+)$/.exec(route);
  if (method === 'GET' && of) return walletAccountsView(buyer, ownerOf(of[1]));
  const grant = /^\/accounts\/([^/]+)\/wallet-grant$/.exec(route);
  if (method !== 'POST' || !grant) return undefined;
  if (!/^[1-9]\d*$/.test(grant[1]!)) throw new PlanError('the account id must be a positive integer');
  const request = await body();
  const expiresAt = request.expiresAt;
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
    throw new PlanError('expiresAt must be a time in chain seconds');
  }
  return prepareWalletGrant(buyer, BigInt(grant[1]!), {
    owner: ownerOf(request.owner),
    maxCostPerEpoch: parseWei(request.maxCostPerEpoch, 'maxCostPerEpoch'),
    expiresAt,
  });
}
