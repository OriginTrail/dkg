import { Interface, type JsonRpcProvider } from 'ethers';
import { expect, it, vi } from 'vitest';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { settlementReader } from '../src/marketplace-settlement-reader.js';

it.each(['hash', 'height'] as const)('rejects a fork change with a %s reader', async mode => {
  const addrs = ['11', '22', '33'].map(hex => '0x' + hex.repeat(20));
  const abis = ['Hub', 'QueryInferenceSettlement', 'QueryInferenceStorage'].map(name => new Interface(loadAbi(name)));
  const tip = { number: 100, hash: '0x' + 'ab'.repeat(32) };
  let canonical = tip;
  let forkDuringCall = false;
  const send = vi.fn(async (method, [tx, tag]) => {
    if (method === 'eth_getBlockByNumber') return canonical;
    if (mode === 'height') expect(tag).toBe('0x64');
    else if (tag.blockHash !== canonical.hash || !tag.requireCanonical) throw new Error('orphaned');
    const i = addrs.indexOf(tx.to);
    const abi = abis[i]!;
    const fn = abi.parseTransaction(tx)!.name;
    if (fn === 'getContractAddress') return abi.encodeFunctionResult(fn, [addrs[1]]);
    if (fn === 'queryInferenceStorage') return abi.encodeFunctionResult(fn, [addrs[2]]);
    if (forkDuringCall) canonical = { number: tip.number, hash: '0x' + 'cd'.repeat(32) };
    return abi.encodeFunctionResult(fn, [fn === 'budgetLeft' ? 120n : fn === 'budgetUsed' ? 30n : 7n]);
  });
  const provider = { getBlock: async () => tip, send } as unknown as JsonRpcProvider;
  const reader = await settlementReader(addrs[0]!, (_label, read) => read(provider), mode);
  const id = '0x' + '12'.repeat(32);
  expect(await reader.budgetLeft(id, 0)).toBe(120n);
  expect(await reader.budgetUsed!(id, 0)).toBe(30n);
  expect(await reader.nonceWord(id, 1n, 0n)).toBe(7n);
  forkDuringCall = mode === 'height';
  if (!forkDuringCall) canonical = { number: tip.number, hash: '0x' + 'cd'.repeat(32) };
  await expect(reader.nonceWord(id, 1n, 0n)).rejects.toThrow(/orphaned|block changed/);
  await expect(reader.verifyCanonical!()).rejects.toThrow('Settlement block changed');
});
