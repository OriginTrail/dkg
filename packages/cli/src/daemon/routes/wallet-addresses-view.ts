// SPDX-License-Identifier: Apache-2.0
//
// The node's wallet addresses are for the node operator. Any other caller gets
// the amounts, so it can check funds before it publishes, and the same fields
// without an address in them. A configured RPC URL can contain provider
// credentials: the operator gets its scheme and host, other callers nothing.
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

/** The scheme and host of an RPC URL, enough to tell which provider is in use. */
function endpointHost(rpcUrl: string | null): string | null {
  if (!rpcUrl || !URL.canParse(rpcUrl)) return null;
  const { protocol, host } = new URL(rpcUrl);
  return host ? `${protocol}//${host}` : null;
}

export function walletBalancesView(authentication: AllowedHttpAuthentication, body: WalletBalancesBody) {
  const error = body.error === undefined ? undefined : sanitizeRpcMessage(body.error);
  if (canAdministerNode(authentication)) {
    return {
      ...body,
      rpcUrl: endpointHost(body.rpcUrl),
      rpcUrls: [],
      ...(error === undefined ? {} : { error }),
      rpcEndpointsRedacted: true as const,
    };
  }
  return {
    ...body,
    wallets: [],
    balances: body.balances.map((balance) => ({ ...balance, address: null })),
    rpcUrl: null,
    rpcUrls: [],
    ...(error === undefined ? {} : { error: error.replace(EVM_ADDRESS, '[address]') }),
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
