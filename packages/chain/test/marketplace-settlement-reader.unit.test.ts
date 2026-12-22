import { RpcUsageCumulativeAccumulator, RpcUsageTracker, withRpcUsageConsumer } from '../src/rpc-usage.js';
import { Interface, type JsonRpcProvider } from 'ethers';
import { expect, it, vi } from 'vitest';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { makeClient } from './rpc-failover-test-helpers.js';
import { rpcReadDescriptor } from '../src/rpc-read-descriptor.js';
import { settlementReader } from '../src/marketplace-settlement-reader.js';

it.each(['all', 'released'] as const)('rejects a fork change with a %s reader', async mode => {
  const addrs = ['11', '22', '33'].map(hex => '0x' + hex.repeat(20));
  const abis = ['Hub', 'QueryInferenceSettlement', 'QueryInferenceStorage'].map(name => new Interface(loadAbi(name)));
  const tip = { number: 100, hash: '0x' + 'ab'.repeat(32) };
  let canonical = tip;
  const cumulative = new RpcUsageCumulativeAccumulator('settlement');
  const usage = new RpcUsageTracker(() => 'evm:31337', 'main_agent', cumulative);
  let routedHash = tip.hash;
  let failover = false;
  const send = vi.fn(async (method, [tx, tag]) => {
    usage.record(method);
    if (method === 'eth_getBlockByNumber') return canonical;
    if (tag.blockHash !== routedHash || tag.blockHash !== canonical.hash || !tag.requireCanonical) throw new Error('orphaned');
    const i = addrs.indexOf(tx.to);
    const abi = abis[i]!;
    const fn = abi.parseTransaction(tx)!.name;
    if (fn === 'getContractAddress') return abi.encodeFunctionResult(fn, [addrs[1]]);
    if (fn === 'queryInferenceStorage') return abi.encodeFunctionResult(fn, [addrs[2]]);
    return abi.encodeFunctionResult(fn, [fn === 'budgetLeft' ? 120n : fn === 'budgetUsed' ? 30n : 7n]);
  });
  const provider = { getBlock: async () => tip, send } as unknown as JsonRpcProvider;
  const backup = { send: vi.fn(async (method: string) => method === 'eth_getBlockByNumber'
    ? { ...tip, hash: '0x' + 'cd'.repeat(32) } : abis[1]!.encodeFunctionResult('budgetLeft', [9999n])) };
  const incompatible = { getBlock: provider.getBlock, send: vi.fn(async (method: string) => {
    if (method === 'eth_getBlockByNumber') return tip;
    throw { info: { error: { code: -32602 } } };
  }) };
  const reader = await settlementReader(addrs[0]!, (label, read) => withRpcUsageConsumer(label, async () => {
    try { return await read(provider); }
    catch (error) {
      if (!failover) throw error;
      return read(backup as unknown as JsonRpcProvider);
    }
  }), mode);
  const id = '0x' + '12'.repeat(32);
  expect(await reader.budgetLeft(id, 0)).toBe(120n);
  expect(await reader.budgetUsed!(id, 0)).toBe(30n);
  expect(await reader.nonceWord(id, 1n, 0n)).toBe(7n);
  await reader.verifyCanonical!();
  const stats = cumulative.snapshot().cumulative.consumers;
  expect(stats.eth_call?.['queryInferenceSettlement.budgetLeft']).toBe(1);
  expect(stats.eth_getBlockByNumber?.['queryInferenceSettlement.verifyCanonical']).toBe(1);
  const client = makeClient([incompatible, provider], ['http://primary.test', 'http://backup.test']);
  const failoverReader = await settlementReader(addrs[0]!, (label, work, opts) =>
    client.read(rpcReadDescriptor(label, opts), work, { ...opts, skipPreferred: true }), mode);
  expect(await failoverReader.budgetLeft(id, 0)).toBe(120n);
  expect(await failoverReader.nonceWord(id, 1n, 0n)).toBe(7n);
  expect(incompatible.send).toHaveBeenCalledWith('eth_call', expect.any(Array));
  const only = makeClient([incompatible], ['http://primary.test']);
  await expect(settlementReader(addrs[0]!, (label, work, opts) =>
    only.read(rpcReadDescriptor(label, opts), work, opts), mode)).rejects.toThrow('No endpoint');
  // Headers still describe A while the load balancer routes the call to B.
  routedHash = '0x' + 'dd'.repeat(32);
  await expect(reader.budgetLeft(id, 0)).rejects.toThrow('orphaned');
  routedHash = tip.hash;
  if (mode === 'released') {
    failover = true;
    send.mockClear();
    send.mockResolvedValueOnce(tip).mockRejectedValueOnce(new Error('primary unavailable'));
    await expect(reader.budgetLeft(id, 0)).rejects.toThrow('Settlement block changed');
    expect(send.mock.calls.map(([method]) => method)).toEqual(['eth_getBlockByNumber', 'eth_call']);
    expect(backup.send.mock.calls.map(([method]) => method)).toEqual(['eth_getBlockByNumber']);
    failover = false;
  }
  canonical = { number: tip.number, hash: '0x' + 'cd'.repeat(32) };
  await expect(reader.nonceWord(id, 1n, 0n)).rejects.toThrow(/orphaned|block changed/);
  await expect(reader.verifyCanonical!()).rejects.toThrow('Settlement block changed');
});
