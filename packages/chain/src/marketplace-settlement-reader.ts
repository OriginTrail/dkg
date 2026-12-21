// SPDX-License-Identifier: Apache-2.0
import type { Contract, JsonRpcProvider } from 'ethers';
import type { MarketplaceChain } from './marketplace.js';

type Read = <T>(label: string, work: (provider: JsonRpcProvider) => Promise<T>) => Promise<T>;

/** EIP-1898 keeps failover endpoints on the same fork. An unsupported or
 * orphaned hash rejects the scan, so the buyer falls back to all holds. */
export async function settlementReader(settlement: Contract, storage: Contract, read: Read):
Promise<Pick<MarketplaceChain, 'budgetLeft' | 'nonceWord'>> {
  const hash = await read('marketplace settlement tip', async (p) => (await p.getBlock('latest'))?.hash);
  if (!hash) throw new Error('Settlement block unavailable');
  const call = async (contract: Contract, method: string, args: unknown[]) => {
    const tx = { to: await contract.getAddress(), data: contract.interface.encodeFunctionData(method, args) };
    const result = await read('marketplace settlement ' + method,
      (p) => p.send('eth_call', [tx, { blockHash: hash, requireCanonical: true }]));
    return BigInt(contract.interface.decodeFunctionResult(method, result)[0]);
  };
  return {
    budgetLeft: (...args) => call(settlement, 'budgetLeft', args),
    nonceWord: (...args) => call(storage, 'nonceWord', args),
  };
}
