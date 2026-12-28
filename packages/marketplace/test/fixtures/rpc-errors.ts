// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';

/**
 * What ethers makes of a JSON-RPC error answering a `version()` call: a
 * `CALL_EXCEPTION` whose `data` is set only when the provider's message says it
 * reverted and carries hex data, with the provider's own error kept at
 * `info.error`. Built by ethers' own provider, so the tests hold the shape a
 * node meets.
 */
export function versionCallError(error: { code: number; message: string; data?: string }): Error {
  const provider = new ethers.JsonRpcProvider('http://127.0.0.1:1', 1, { staticNetwork: true });
  try {
    const call = {
      to: `0x${'5e'.repeat(20)}`,
      data: new ethers.Interface(['function version() view returns (string)']).encodeFunctionData('version'),
    };
    return provider.getRpcError({ method: 'eth_call', params: [call, 'latest'], id: 1, jsonrpc: '2.0' }, { id: 1, error });
  } finally {
    provider.destroy();
  }
}
