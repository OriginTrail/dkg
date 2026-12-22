// SPDX-License-Identifier: Apache-2.0
import { Contract, toQuantity, type JsonRpcProvider } from 'ethers';
import { loadAbi } from './evm-adapter-abi.js';
import { SettlementChanged, type SettlementReference, type SettlementView } from './marketplace.js';

type Read = <T>(label: string, work: (provider: JsonRpcProvider) => Promise<T>, opts?: import('./rpc-failover-client.js').ReadOpts) => Promise<T>;

type Send = (label: string, tx: { to: string; data: string }) => Promise<string>;

/** Resolve storage through the active settlement, even during a Hub rotation. */
async function resolveLedger(hubAddress: string, send: Send) {
  const call = async (contract: Contract, method: string, args: unknown[]) => {
    const tx = { to: await contract.getAddress(), data: contract.interface.encodeFunctionData(method, args) };
    const label = method === 'getContractAddress' ? 'Hub.getContractAddress(QueryInferenceSettlement)'
      : method === 'budgetLeft' || method === 'queryInferenceStorage'
        ? 'queryInferenceSettlement.' + method : 'queryInferenceStorage.' + method;
    const result = await send(label, tx);
    return contract.interface.decodeFunctionResult(method, result)[0];
  };
  const hub = new Contract(hubAddress, loadAbi('Hub'));
  const address = await call(hub, 'getContractAddress', ['QueryInferenceSettlement']);
  const settlement = new Contract(address, loadAbi('QueryInferenceSettlement'));
  const bound = await call(settlement, 'queryInferenceStorage', []);
  const storage = new Contract(bound, loadAbi('QueryInferenceStorage'));
  return {
    checkBinding: async () => {
      if (await call(settlement, 'queryInferenceStorage', []) !== bound) {
        throw new SettlementChanged('Settlement storage changed');
      }
    },
    budgetLeft: async (id: string, index: number) => BigInt(await call(settlement, 'budgetLeft', [id, index])),
    budgetUsed: async (id: string, index: number) => BigInt(await call(storage, 'budgetUsed', [id, index])),
    nonceWord: async (id: string, seller: bigint, word: bigint) =>
      BigInt(await call(storage, 'nonceWord', [id, seller, word])),
  };
}

export async function liveSettlementBalances(hubAddress: string, read: Read) {
  const { budgetLeft, budgetUsed, checkBinding } = await resolveLedger(hubAddress,
    (label, tx) => read(label, provider => provider.send('eth_call', [tx, 'latest'])));
  const guarded = (method: typeof budgetLeft) => async (id: string, index: number) => {
    await checkBinding();
    const value = await method(id, index);
    await checkBinding();
    return value;
  };
  return { budgetLeft: guarded(budgetLeft), budgetUsed: guarded(budgetUsed) };
}

// JSON-RPC invalid params, including the nested provider error from ethers.
// Do not turn a revert, a reorg or an unrelated transport error into a miss.
function unsupportedReference(error: unknown) {
  const info = error as { code?: unknown; error?: { code?: number }; info?: { error?: { code?: number } } };
  return info?.code === -32602 || info?.error?.code === -32602 || info?.info?.error?.code === -32602;
}

export async function settlementReader(hubAddress: string, read: Read, reference: SettlementReference = 'hash'): Promise<SettlementView> {
  const tip = await read('getBlock', p => p.getBlock('latest'), { isEmptyResult: block => !block });
  if (!tip?.hash) throw new Error('Settlement block unavailable');
  const hash = tip.hash;
  const height = toQuantity(tip.number);
  const canonical = async (provider: JsonRpcProvider) =>
    (await provider.send('eth_getBlockByNumber', [height, false]))?.hash === hash;
  const skipMissing = { isEmptyResult: (value: unknown) => value == null };
  const changed = () => new SettlementChanged('Settlement block changed');
  const ledger = await resolveLedger(hubAddress, async (label, tx) => {
    const result = await read<string | null>(label, async provider => {
      // A miss is local to this endpoint. Let the RPC client try every provider
      // before abandoning this anchor. Numbered calls require matching headers
      // on the serving endpoint both before and after the call.
      if (reference === 'number') {
        if (!await canonical(provider)) return null;
        const value = await provider.send('eth_call', [tx, height]);
        return await canonical(provider) ? value : null;
      }
      try {
        return await provider.send('eth_call', [tx, { blockHash: hash, requireCanonical: true }]);
      } catch (error) {
        if (unsupportedReference(error)) return null;
        throw error;
      }
    }, skipMissing);
    if (result === null) {
      if (reference === 'number') throw changed();
      throw new Error('No endpoint supports block-bound settlement reads');
    }
    return result;
  });
  return {
    ...ledger,
    async verifyCanonical() {
      const confirmed = await read('queryInferenceSettlement.verifyCanonical',
        async provider => await canonical(provider) ? true : null, skipMissing);
      if (!confirmed) throw changed();
    },
  };
}
