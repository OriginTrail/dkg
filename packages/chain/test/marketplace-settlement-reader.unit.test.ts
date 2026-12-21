import { Contract, type JsonRpcProvider } from 'ethers';
import { expect, it, vi } from 'vitest';
import { settlementReader } from '../src/marketplace-settlement-reader.js';

it('requires the selected block hash when the canonical block at that height changes', async () => {
  const contract = new Contract('0x' + '11'.repeat(20), [
    'function budgetLeft(string,uint256) view returns(uint256)',
    'function nonceWord(string,uint256,uint256) view returns(uint256)',
  ]);
  const height = 100;
  let canonical = { number: height, hash: '0x' + 'ab'.repeat(32) };
  const send = vi.fn(async (_method, [, tag]) => {
    if (tag.blockHash !== canonical.hash || !tag.requireCanonical) throw new Error('orphaned');
    return contract.interface.encodeFunctionResult('budgetLeft', [120n]);
  });
  const provider = { getBlock: async () => canonical, send } as unknown as JsonRpcProvider;
  const reader = await settlementReader(contract, contract, (_label, read) => read(provider));
  expect(await reader.budgetLeft('sub', 0)).toBe(120n);
  canonical = { number: height, hash: '0x' + 'cd'.repeat(32) };
  await expect(reader.nonceWord('sub', 1n, 0n)).rejects.toThrow('orphaned');
});
