// SPDX-License-Identifier: Apache-2.0
import { JsonRpcProvider, Network } from 'ethers';

/** The error that ethers makes of an endpoint's refusal of a signed transaction. */
export function rpcRefusal(message: string, signedTx: string): Error {
  const provider = new JsonRpcProvider('http://127.0.0.1:59999', 100, { staticNetwork: Network.from(100) });
  try {
    const payload = { id: 7, jsonrpc: '2.0' as const, method: 'eth_sendRawTransaction', params: [signedTx] };
    return provider.getRpcError(payload, { id: 7, error: { code: -32_010, message } });
  } finally {
    provider.destroy();
  }
}
