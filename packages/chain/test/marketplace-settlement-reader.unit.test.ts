import { RpcUsageCumulativeAccumulator, RpcUsageTracker, withRpcUsageConsumer } from '../src/rpc-usage.js';
import { Interface, type JsonRpcProvider } from 'ethers';
import { expect, it, vi } from 'vitest';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { makeClient } from './rpc-failover-test-helpers.js';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { liveSettlementBalances, settlementReader } from '../src/marketplace-settlement-reader.js';

it.each(['hash', 'number'] as const)('rejects a fork change with a %s reader', async mode => {
  const addrs = ['11', '22', '33'].map(hex => '0x' + hex.repeat(20));
  const abis = ['Hub', 'QueryInferenceSettlement', 'QueryInferenceStorage'].map(name => new Interface(loadAbi(name)));
  const tip = { number: 100, hash: '0x' + 'ab'.repeat(32) };
  let canonical = tip;
  const cumulative = new RpcUsageCumulativeAccumulator('settlement');
  const usage = new RpcUsageTracker(() => 'evm:31337', 'main_agent', cumulative);
  let routedHash = tip.hash;
  let storage = addrs[2];
  let active = addrs[1];
  const send = vi.fn(async (method, [tx, tag]) => {
    usage.record(method);
    if (method === 'eth_getBlockByNumber') return canonical;
    if (tag !== '0x64' && tag !== 'latest' &&
        (tag.blockHash !== routedHash || tag.blockHash !== canonical.hash || !tag.requireCanonical)) throw new Error('orphaned');
    const i = addrs.indexOf(tx.to);
    const abi = abis[i]!;
    const fn = abi.parseTransaction(tx)!.name;
    if (fn === 'getContractAddress') return abi.encodeFunctionResult(fn, [active]);
    if (fn === 'queryInferenceStorage') return abi.encodeFunctionResult(fn, [storage]);
    return abi.encodeFunctionResult(fn, [fn === 'budgetLeft' ? 120n : fn === 'budgetUsed' ? 30n : 7n]);
  });
  const provider = { getBlock: async () => tip, send } as unknown as JsonRpcProvider;
  const reader = await settlementReader(addrs[0]!, (label, read) =>
    withRpcUsageConsumer(label, () => read(provider)), mode);
  const id = '0x' + '12'.repeat(32);
  expect(await reader.budgetLeft(id, 0)).toBe(120n);
  expect(await reader.budgetUsed!(id, 0)).toBe(30n);
  expect(await reader.nonceWord(id, 1n, 0n)).toBe(7n);
  await reader.verifyCanonical!();
  const stats = cumulative.snapshot().cumulative.consumers;
  expect(stats.eth_call?.['queryInferenceSettlement.budgetLeft']).toBe(1);
  expect(stats.eth_getBlockByNumber?.['queryInferenceSettlement.verifyCanonical']).toBe(1);
  if (mode === 'hash') {
    routedHash = '0x' + 'dd'.repeat(32);
    await expect(reader.budgetLeft(id, 0)).rejects.toThrow('orphaned');
    routedHash = tip.hash;
  } else {
    expect(send).toHaveBeenCalledWith('eth_call', [expect.any(Object), '0x64']);
    send.mockResolvedValueOnce(tip).mockResolvedValueOnce(abis[1]!.encodeFunctionResult('budgetLeft', [120n]))
      .mockResolvedValueOnce(null);
    await expect(reader.budgetLeft(id, 0)).rejects.toThrow('Settlement block changed');
  }
  const live = await liveSettlementBalances(addrs[0]!, (_label, read) => read(provider));
  expect(await live.budgetUsed(id, 0)).toBe(30n);
  active = '0x' + '88'.repeat(20);
  await expect(live.budgetLeft(id, 0)).rejects.toThrow('Active settlement changed');
  await expect(live.budgetUsed(id, 0)).rejects.toThrow('Active settlement changed');
  active = addrs[1];
  storage = '0x' + '77'.repeat(20);
  await expect(live.budgetLeft(id, 0)).rejects.toThrow('Settlement storage changed');
  canonical = { number: tip.number, hash: '0x' + 'cd'.repeat(32) };
  await expect(reader.nonceWord(id, 1n, 0n)).rejects.toThrow(/orphaned|block changed/);
  await expect(reader.verifyCanonical!()).rejects.toThrow('Settlement block changed');
});

it.each(['hash', 'number'] as const)('uses the production adapter and fails over missing %s anchors', async mode => {
  const hubAddress = '0x' + '11'.repeat(20);
  const settlement = '0x' + '22'.repeat(20);
  const storage = '0x' + '33'.repeat(20);
  const id = '0x' + '44'.repeat(32);
  const tip = { number: 100, hash: '0x' + 'ab'.repeat(32) };
  let reorg = false;
  const primary = { getBlock: async () => tip, send: vi.fn(async (method: string) => {
    if (reorg && method === 'eth_getBlockByNumber') return { ...tip, hash: '0x' + 'ee'.repeat(32) };
    if (method === 'eth_getBlockByNumber') return null;
    throw { info: { error: { code: -32602 } } };
  }) };
  let healthy = true;
  const methods: string[] = [];
  const backup = { getBlock: primary.getBlock, send: vi.fn(async (method, [tx, tag]) => {
    if (method === 'eth_getBlockByNumber') return healthy ? tip : { ...tip, hash: '0x' + 'cd'.repeat(32) };
    if (!healthy) throw { code: -32602 };
    expect(tag).toEqual(mode === 'hash' ? { blockHash: tip.hash, requireCanonical: true } : '0x64');
    const abi = new Interface(loadAbi(tx.to === hubAddress ? 'Hub' :
      tx.to === settlement ? 'QueryInferenceSettlement' : 'QueryInferenceStorage'));
    const fn = abi.parseTransaction(tx)!.name;
    methods.push(fn);
    return abi.encodeFunctionResult(fn, [fn === 'getContractAddress' ? settlement :
      fn === 'queryInferenceStorage' ? storage : fn === 'budgetLeft' ? 120n : 7n]);
  }) };
  const adapter = new EVMChainAdapter({
    rpcUrl: 'http://127.0.0.1:1', privateKey: '0x' + '01'.repeat(32),
    hubAddress, chainId: 'evm:31337', allowNoAdminSigner: true,
  });
  try {
    Object.assign(adapter, {
      init: async () => {},
      rpcFailover: makeClient([primary, backup], ['http://primary.test', 'http://backup.test']),
    });
    const view = await adapter.settlementSnapshot(mode);
    expect(await view.budgetLeft(id, 0)).toBe(120n);
    expect(await view.nonceWord(id, 1n, 0n)).toBe(7n);
    await view.verifyCanonical();
    expect(methods).toEqual(['getContractAddress', 'queryInferenceStorage', 'budgetLeft', 'nonceWord']);
    expect(primary.send).toHaveBeenCalledWith(mode === 'hash' ? 'eth_call' : 'eth_getBlockByNumber', expect.any(Array));
    reorg = true;
    const before = backup.send.mock.calls.length;
    await expect(view.verifyCanonical()).rejects.toThrow('Settlement block changed');
    if (mode === 'number') await expect(view.budgetLeft(id, 0)).rejects.toThrow('Settlement block changed');
    expect(backup.send).toHaveBeenCalledTimes(before);
    reorg = false;
    healthy = false;
    await expect(view.budgetLeft(id, 0)).rejects.toThrow(/No endpoint|block changed/);
    await expect(view.verifyCanonical()).rejects.toThrow('Settlement block changed');
  } finally { adapter.destroy(); }
});
