// SPDX-License-Identifier: Apache-2.0
import type { JsonRpcProvider } from 'ethers';
import { CONFIGURED_CHAIN_ID_VALIDATION_TIMEOUT_MS } from './evm-adapter-constants.js';
import { withRpcRequestTimeout } from './rpc-request-transport.js';

export class SealedEndpointMismatch extends Error {}

export async function validateSealedEndpoint(
  provider: JsonRpcProvider, configuredChainId: bigint | undefined, expectedChainId: bigint,
): Promise<void> {
  // Sealed recovery must fence dynamic-network backups too. A cached
  // configuration check cannot attest to a particular job's network.
  if (configuredChainId !== undefined && configuredChainId !== expectedChainId) {
    throw new SealedEndpointMismatch('Sealed chainId conflicts with configured chainId');
  }
  const live = await withRpcRequestTimeout(CONFIGURED_CHAIN_ID_VALIDATION_TIMEOUT_MS, 'sealed chainId validation',
    async () => BigInt(await provider.send('eth_chainId', [])));
  if (live !== expectedChainId) {
    throw new SealedEndpointMismatch(`Sealed chainId ${expectedChainId} does not match RPC chainId ${live}`);
  }
}
