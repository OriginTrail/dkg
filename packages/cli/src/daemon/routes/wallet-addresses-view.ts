// SPDX-License-Identifier: Apache-2.0
//
// The node's wallet addresses and RPC endpoints are for the node operator. Any
// other caller gets the amounts, so it can check funds before it publishes, and
// the same fields without an address or an endpoint in them.
import { canAdministerNode, type AllowedHttpAuthentication } from '../../auth.js';
import { sanitizeRpcMessage } from '../http-utils.js';

interface WalletBalance { address: string; eth: string; trac: string; symbol: string }

export interface WalletBalancesBody {
  wallets: string[];
  balances: WalletBalance[];
  chainId: string | null;
  rpcUrl: string | null;
  rpcUrls: string[];
  symbol?: string;
  error?: string;
}

const EVM_ADDRESS = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;

export function walletBalancesView(authentication: AllowedHttpAuthentication, body: WalletBalancesBody) {
  if (canAdministerNode(authentication)) return body;
  return {
    ...body,
    wallets: [],
    balances: body.balances.map((balance) => ({ ...balance, address: null })),
    rpcUrl: null,
    rpcUrls: [],
    ...(body.error === undefined ? {} : { error: sanitizeRpcMessage(body.error).replace(EVM_ADDRESS, '[address]') }),
    addressesRedacted: true as const,
    rpcEndpointsRedacted: true as const,
  };
}

export function walletListView(
  authentication: AllowedHttpAuthentication,
  body: { wallets: string[]; chainId: string | undefined },
) {
  return canAdministerNode(authentication) ? body : { ...body, wallets: [], addressesRedacted: true as const };
}
