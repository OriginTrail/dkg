// SPDX-License-Identifier: Apache-2.0
import { Contract, toQuantity, type JsonRpcProvider } from 'ethers';
import { loadAbi } from './evm-adapter-abi.js';
import { SettlementChanged, type ReceiptEvidence, type SettlementView } from './marketplace.js';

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
    budgetLeft: async (id: string, index: number) => BigInt(await call(settlement, 'budgetLeft', [id, index])),
    budgetUsed: async (id: string, index: number) => BigInt(await call(storage, 'budgetUsed', [id, index])),
    nonceWord: async (id: string, seller: bigint, word: bigint) =>
      BigInt(await call(storage, 'nonceWord', [id, seller, word])),
  };
}

export async function liveSettlementBalances(hubAddress: string, read: Read) {
  const { budgetLeft, budgetUsed } = await resolveLedger(hubAddress,
    (label, tx) => read(label, provider => provider.send('eth_call', [tx, 'latest'])));
  return { budgetLeft, budgetUsed };
}

// JSON-RPC invalid params, including the nested provider error from ethers.
// Do not turn a revert, a reorg or an unrelated transport error into a miss.
function unsupportedReference(error: unknown) {
  const info = error as { code?: unknown; error?: { code?: number }; info?: { error?: { code?: number } } };
  return info?.code === -32602 || info?.error?.code === -32602 || info?.info?.error?.code === -32602;
}

export async function settlementReader(hubAddress: string, read: Read, evidence: ReceiptEvidence = 'all'): Promise<SettlementView> {
  const tip = await read('getBlock', p => p.getBlock('latest'));
  if (!tip?.hash) throw new Error('Settlement block unavailable');
  const hash = tip.hash;
  const height = toQuantity(tip.number);
  const check = async (provider: JsonRpcProvider) => {
    const block = await provider.send('eth_getBlockByNumber', [height, false]);
    if (block?.hash !== hash) throw new SettlementChanged('Settlement block changed');
  };
  const ledger = await resolveLedger(hubAddress, async (label, tx) => {
    const result = await read<string | null>(label, async provider => {
      if (evidence === 'released') await check(provider);
      try {
        return await provider.send('eth_call', [tx, { blockHash: hash, requireCanonical: true }]);
      } catch (error) {
        if (unsupportedReference(error)) return null;
        throw error;
      }
    }, { isEmptyResult: result => result === null });
    if (result === null) throw new Error('No endpoint supports block-bound settlement reads');
    return result;
  });
  return {
    ...ledger,
    verifyCanonical: () => read('queryInferenceSettlement.verifyCanonical', check),
  };
}
