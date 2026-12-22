// SPDX-License-Identifier: Apache-2.0
import type { Contract, JsonRpcProvider } from 'ethers';

/** Read the observed registration and inventory on one provider. A failover
 * must repeat the entire operation, including both ancestry checks. */
export async function registrationCountOnFork(provider: JsonRpcProvider, storage: Contract,
  id: bigint, blockTag: number, registration: { height: number; hash: string }): Promise<bigint> {
  const { height, hash } = registration;
  const verify = async () => {
    // Bypass the provider's short getBlock cache across the contract call.
    const block = await provider.send('eth_getBlockByNumber', ['0x' + height.toString(16), false]);
    if (blockTag < height || !hash || block?.hash?.toLowerCase() !== hash.toLowerCase()) {
      throw new Error('VM inventory provider has not confirmed the registration block');
    }
  };
  await verify();
  const count = await (storage.connect(provider) as Contract).getContextGraphKaCount(id, { blockTag });
  await verify();
  return BigInt(count);
}
