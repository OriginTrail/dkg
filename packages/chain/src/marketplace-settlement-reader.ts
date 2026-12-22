// SPDX-License-Identifier: Apache-2.0
import { Contract, toQuantity, type JsonRpcProvider } from 'ethers';
import { loadAbi } from './evm-adapter-abi.js';
import { SettlementChanged, type SettlementView } from './marketplace.js';

type Read = <T>(label: string, work: (provider: JsonRpcProvider) => Promise<T>) => Promise<T>;

/** Resolve both contracts at the same block as the balance. A cached Hub
 * binding or a newly installed, unbound storage can refer to another ledger. */
export async function settlementReader(hubAddress: string, read: Read, mode: 'hash' | 'height' = 'hash'): Promise<SettlementView> {
  const tip = await read('marketplace settlement tip', p => p.getBlock('latest'));
  if (!tip?.hash) throw new Error('Settlement block unavailable');
  const hash = tip.hash;
  const height = toQuantity(tip.number);
  const call = async (contract: Contract, method: string, args: unknown[]) => {
    const tx = { to: await contract.getAddress(), data: contract.interface.encodeFunctionData(method, args) };
    const result = await read('marketplace settlement ' + method, async p => {
      if (mode === 'hash') return p.send('eth_call', [tx, { blockHash: hash, requireCanonical: true }]);
      // Bypass the provider block cache. Both checks use the endpoint doing
      // this call, including on a failover retry.
      const verify = async () => {
        const block = await p.send('eth_getBlockByNumber', [height, false]);
        if (block?.hash !== hash) throw new SettlementChanged('Settlement block changed');
      };
      await verify();
      const value = await p.send('eth_call', [tx, height]);
      await verify();
      return value;
    });
    return contract.interface.decodeFunctionResult(method, result)[0];
  };
  const hub = new Contract(hubAddress, loadAbi('Hub'));
  const address = await call(hub, 'getContractAddress', ['QueryInferenceSettlement']);
  const settlement = new Contract(address, loadAbi('QueryInferenceSettlement'));
  const bound = await call(settlement, 'queryInferenceStorage', []);
  const storage = new Contract(bound, loadAbi('QueryInferenceStorage'));
  return {
    async verifyCanonical() {
      const block = await read('verify settlement tip', p => p.send('eth_getBlockByNumber', [height, false]));
      if (block?.hash !== hash) throw new SettlementChanged('Settlement block changed');
    },
    budgetLeft: async (...args) => BigInt(await call(settlement, 'budgetLeft', args)),
    budgetUsed: async (...args) => BigInt(await call(storage, 'budgetUsed', args)),
    nonceWord: async (...args) => BigInt(await call(storage, 'nonceWord', args)),
  };
}
