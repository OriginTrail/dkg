import { RpcUsageCumulativeAccumulator, RpcUsageTracker, withRpcUsageConsumer } from '../src/rpc-usage.js';
import { Interface, JsonRpcProvider, id as hashOf } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { makeClient } from './rpc-failover-test-helpers.js';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { ChainRpcTransportError } from '../src/chain-rpc-transport-error.js';
import { liveSettlementBalances, readAtSettlement, settlementReader } from '../src/marketplace-settlement-reader.js';
import { SettlementChanged, type SettlementBlock, type SettlementRead, type SettlementSource, type SettlementView } from '../src/marketplace.js';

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

it.each((['budgetLeft', 'budgetUsed'] as const).flatMap(balance => [
  [balance, 'the active settlement', 'getContractAddress', 'Active settlement changed'] as const,
  [balance, "the settlement's storage", 'queryInferenceStorage', 'Settlement storage changed'] as const,
]))('throws away a live %s when %s changes while it is read', async (balance, _what, bound, message) => {
  const [hub, settlement, storage, other] = ['11', '22', '33', '44'].map(hex => '0x' + hex.repeat(20)) as [string, string, string, string];
  const binding: Record<string, string> = { getContractAddress: settlement, queryInferenceStorage: storage };
  let rotates = false;
  const provider = { send: async (_method: string, [tx]: [{ to: string; data: string }]) => {
    const abi = new Interface(loadAbi(tx.to === hub ? 'Hub' : tx.to === settlement ? 'QueryInferenceSettlement' : 'QueryInferenceStorage'));
    const fn = abi.parseTransaction(tx)!.name;
    // The balance asked for is still the old one's: by the time it is here, another is bound.
    if (rotates && fn === balance) binding[bound] = other;
    return abi.encodeFunctionResult(fn, [binding[fn] ?? 120n]);
  } } as unknown as JsonRpcProvider;
  const live = await liveSettlementBalances(hub, (_label, read) => read(provider));
  const id = '0x' + '12'.repeat(32);
  expect(await live[balance](id, 0)).toBe(120n);
  rotates = true;
  const asked = live[balance](id, 0);
  await expect(asked).rejects.toBeInstanceOf(SettlementChanged);
  await expect(asked).rejects.toThrow(message);
});

/** An endpoint's error to a call, as ethers hands it on: a call exception, with the endpoint's own words inside. */
function callError(code: number, message: string): Error {
  const provider = new JsonRpcProvider('http://127.0.0.1:1', 31337, { staticNetwork: true });
  try {
    return provider.getRpcError({ id: 1, jsonrpc: '2.0', method: 'eth_call', params: [{ to: '0x' + '22'.repeat(20), data: '0x' }, 'latest'] }, { id: 1, error: { code, message } });
  } finally {
    provider.destroy();
  }
}

const adapters: EVMChainAdapter[] = [];
afterEach(() => { for (const adapter of adapters.splice(0)) adapter.destroy(); });
/** The production adapter over these endpoints. */
function adapterOver(hubAddress: string, ...endpoints: unknown[]): EVMChainAdapter {
  const adapter = new EVMChainAdapter({
    rpcUrl: 'http://127.0.0.1:1', privateKey: '0x' + '01'.repeat(32), hubAddress, chainId: 'evm:31337', allowNoAdminSigner: true,
  });
  adapters.push(adapter);
  return Object.assign(adapter, { init: async () => {}, rpcFailover: makeClient(endpoints, endpoints.map((_, i) => `http://endpoint-${i}.test`)) });
}

it.each([
  ['hash', 'takes no hash', { info: { error: { code: -32602 } } }],
  ['hash', 'does not have the block yet', callError(-32001, `block not found: canonical hash ${'0x' + 'ab'.repeat(32)}`)],
  ['hash', 'does not have its header yet', callError(-32000, 'header not found')],
  ['number', 'does not have the block yet', new Error('not asked for')],
  ['number', 'has the block, and cannot read there yet', callError(-32000, 'header not found'), true],
] as const)('uses the production adapter and reads by %s at the next endpoint where one %s', async (mode, _what, refusal, hasBlock: boolean = false) => {
  const hubAddress = '0x' + '11'.repeat(20);
  const settlement = '0x' + '22'.repeat(20);
  const storage = '0x' + '33'.repeat(20);
  const id = '0x' + '44'.repeat(32);
  const tip = { number: 100, hash: '0x' + 'ab'.repeat(32) };
  let reorg = false;
  const primary = { getBlock: async () => tip, send: vi.fn(async (method: string) => {
    if (reorg && method === 'eth_getBlockByNumber') return { ...tip, hash: '0x' + 'ee'.repeat(32) };
    if (method === 'eth_getBlockByNumber') return hasBlock ? tip : null;
    throw refusal;
  }) };
  let healthy = true;
  const methods: string[] = [];
  const backup = { getBlock: primary.getBlock, send: vi.fn(async (method, [tx, tag]) => {
    if (method === 'eth_getBlockByNumber') return healthy ? tip : { ...tip, hash: '0x' + 'cd'.repeat(32) };
    if (!healthy) throw refusal;
    expect(tag).toEqual(mode === 'hash' ? { blockHash: tip.hash, requireCanonical: true } : '0x64');
    const abi = new Interface(loadAbi(tx.to === hubAddress ? 'Hub' :
      tx.to === settlement ? 'QueryInferenceSettlement' : 'QueryInferenceStorage'));
    const fn = abi.parseTransaction(tx)!.name;
    methods.push(fn);
    return abi.encodeFunctionResult(fn, [fn === 'getContractAddress' ? settlement :
      fn === 'queryInferenceStorage' ? storage : fn === 'budgetLeft' ? 120n : 7n]);
  }) };
  const view = await adapterOver(hubAddress, primary, backup).settlementSnapshot(mode);
  expect(await view.budgetLeft(id, 0)).toBe(120n);
  expect(await view.nonceWord(id, 1n, 0n)).toBe(7n);
  await view.verifyCanonical();
  expect(methods).toEqual(['getContractAddress', 'queryInferenceStorage', 'budgetLeft', 'nonceWord']);
  expect(primary.send).toHaveBeenCalledWith(mode === 'number' && !hasBlock ? 'eth_getBlockByNumber' : 'eth_call', expect.any(Array));
  reorg = true;
  const before = backup.send.mock.calls.length;
  await expect(view.verifyCanonical()).rejects.toThrow('Settlement block changed');
  if (mode === 'number') await expect(view.budgetLeft(id, 0)).rejects.toThrow('Settlement block changed');
  expect(backup.send).toHaveBeenCalledTimes(before);
  reorg = false;
  healthy = false;
  await expect(view.budgetLeft(id, 0)).rejects.toThrow(/No endpoint|block changed/);
  // The primary confirms the block where it has it, though it cannot read there.
  if (hasBlock) await view.verifyCanonical();
  else await expect(view.verifyCanonical()).rejects.toThrow('Settlement block changed');
});

describe('an endpoint that has the block, and fails a call there', () => {
  const [hubAddress, settlement, storage] = ['11', '22', '33'].map(hex => '0x' + hex.repeat(20)) as [string, string, string];
  const id = hashOf('subscription');
  const tip = { number: 100, hash: hashOf('block 100') };
  const lacksState = (): never => { throw callError(-32000, 'header not found'); };
  /** An endpoint that says this of the block. A call there does what `fails` does, and one at its latest block is answered. */
  function endpoint(header: { hash: string } | Error | null, fails?: () => never) {
    const state = { header, fails };
    const send = vi.fn(async (method: string, [tx, tag]: [{ to: string; data: string }, unknown]) => {
      if (method === 'eth_getBlockByNumber') {
        if (state.header instanceof Error) throw state.header;
        return state.header;
      }
      if (tag !== 'latest') state.fails?.();
      const abi = new Interface(loadAbi(tx.to === hubAddress ? 'Hub' : 'QueryInferenceSettlement'));
      const fn = abi.parseTransaction(tx)!.name;
      return abi.encodeFunctionResult(fn, [fn === 'getContractAddress' ? settlement : fn === 'queryInferenceStorage' ? storage : 120n]);
    });
    return Object.assign(state, { getBlock: async () => tip, send });
  }

  it.each([
    ['all have it', [tip, tip]], ['the last has it', [null, tip]], ['the first has it', [tip, null]],
  ] as const)('has the call read live once no other can read there either, as that says nothing of a change, where %s', async (_what, headers) => {
    const adapter = adapterOver(hubAddress, ...headers.map((header) => endpoint(header, lacksState)));
    expect(await readAtSettlement(adapter, async ({ evidence, reader }) => [evidence, await reader.budgetLeft(id, 0)]))
      .toEqual(['live', 120n]);
  });

  const fork = { hash: hashOf('a fork') };
  const reverts = (): never => { throw callError(3, 'execution reverted'); };
  it.each([
    ['replaced', fork, lacksState], ['gone', null, lacksState], ['replaced', fork, reverts], ['gone', null, reverts],
  ] as const)('has a call by number refused where the block is %s by then', async (_what, header, fails) => {
    const only = endpoint(tip);
    const view = await adapterOver(hubAddress, only).settlementSnapshot('number');
    expect(await view.budgetLeft(id, 0)).toBe(120n);
    only.fails = () => {
      only.header = header;
      return fails();
    };
    await expect(view.budgetLeft(id, 0)).rejects.toThrow(SettlementChanged);
  });

  const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  const notCanonical = callError(-32000, 'hash is not currently canonical');
  it.each([
    ['has yet to take the block up', notCanonical, null, 1],
    ['does not know the block yet', callError(-32000, 'header for hash not found'), null, 1],
    ['has the block, and cannot read there yet', callError(-32000, 'header not found'), tip, 1],
    ['did not answer', reset, fork, 0],
    ['takes no hash', callError(-32602, 'invalid argument 1'), fork, 0],
  ] as const)('has the next one read by hash where it %s', async (_what, refusal, header, asked) => {
    const [first, second] = [endpoint(tip), endpoint(tip)];
    const view = await adapterOver(hubAddress, first, second).settlementSnapshot('hash');
    first.send.mockClear();
    Object.assign(first, { header, fails: () => { throw refusal; } });
    expect(await view.budgetLeft(id, 0)).toBe(120n);
    // Its header is asked for only where it answered, and may have replaced the block.
    expect(first.send.mock.calls.filter(([method]) => method === 'eth_getBlockByNumber')).toHaveLength(asked);
    expect(second.send).toHaveBeenCalledOnce();
  });

  it.each([
    ['shows another block', notCanonical, fork, true],
    ['shows another block, whatever its code', callError(-32602, 'hash is not currently canonical'), fork, true],
    ['does not say what it has there', notCanonical, reset, true],
    ['shows the block all the same', notCanonical, tip, false],
    ['shows the block all the same, in the words of Nethermind', callError(-32000, `${tip.hash} block is not canonical`), tip, false],
  ] as const)('ends a read by hash where it says the block is not canonical, and %s', async (_what, refusal, header, replaced) => {
    const [first, second] = [endpoint(tip), endpoint(tip)];
    const view = await adapterOver(hubAddress, first, second).settlementSnapshot('hash');
    Object.assign(first, { header, fails: () => { throw refusal; } });
    const error = await view.budgetLeft(id, 0).catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(SettlementChanged);
    // Where its header shows the block, another node behind that address has it: no reason to look elsewhere for good.
    expect((error as SettlementChanged).replaced).toEqual(replaced ? tip : undefined);
    expect(second.send).not.toHaveBeenCalled();
  });

  it.each([['hash', tip], ['number', tip], ['hash', reset], ['number', reset]] as const)('has no other asked for a call by %s that reverts', async (mode, header) => {
    const [first, second] = [endpoint(tip), endpoint(tip)];
    const view = await adapterOver(hubAddress, first, second).settlementSnapshot(mode);
    const reverted = callError(3, 'execution reverted');
    first.fails = () => {
      first.header = header;
      throw reverted;
    };
    await expect(view.budgetLeft(id, 0)).rejects.toBe(reverted);
    expect(second.send).not.toHaveBeenCalled();
  });
});

describe('a block that one endpoint replaced while another still has it', () => {
  const [hubAddress, settlement, storage] = ['11', '22', '33'].map(hex => '0x' + hex.repeat(20)) as [string, string, string];
  const id = hashOf('subscription');
  const block = (number: number, left: bigint, fork = '') => ({ number, left, hash: hashOf(`block ${number}${fork}`) });
  type Block = ReturnType<typeof block>;
  // A top-up is in the block replaced, and not in the one that took its place.
  const [BEFORE, TOPPED_UP, AFTER] = [block(99, 20n), block(100, 120n), block(101, 120n)];
  const [REPLACING, NEXT] = [block(100, 20n, ' of a fork'), block(101, 20n, ' of a fork')];
  const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });

  /** An endpoint whose chain ends with these blocks. It refuses a call by the hash of any other. */
  function endpoint(refusal: Error, ...chain: Block[]) {
    const state = { chain, unreadable: false };
    const at = (tag: string | { blockHash: string }) =>
      state.chain.find(({ number, hash }) => (typeof tag === 'string' ? number === Number(tag) : hash === tag.blockHash));
    const send = vi.fn(async (method: string, [what, tag]: [never, string | { blockHash: string }]) => {
      if (method === 'eth_getBlockByNumber') return at(what) ?? null;
      const found = tag === 'latest' ? state.chain.at(-1) : at(tag);
      if (!found) throw refusal;
      if (state.unreadable && tag !== 'latest') throw callError(-32000, 'header not found');
      const { to } = what as { to: string };
      const abi = new Interface(loadAbi(to === hubAddress ? 'Hub' : to === settlement ? 'QueryInferenceSettlement' : 'QueryInferenceStorage'));
      const fn = abi.parseTransaction(what)!.name;
      return abi.encodeFunctionResult(fn, [fn === 'getContractAddress' ? settlement : fn === 'queryInferenceStorage' ? storage : fn === 'budgetLeft' ? found.left : 7n]);
    });
    return Object.assign(state, { getBlock: async () => state.chain.at(-1)!, send });
  }
  const refusals = {
    geth: callError(-32000, 'hash is not currently canonical'),
    Erigon: callError(-32603, `hash ${TOPPED_UP.hash.slice(2)} is not currently canonical`),
    Nethermind: callError(-32000, `${TOPPED_UP.hash} block is not canonical`),
    Reth: callError(-32001, `block not found: canonical hash ${TOPPED_UP.hash}`),
    Besu: callError(-32000, 'Invalid input'),
  };

  /**
   * What a look finds the budget has left, as a gateway makes one: the balance counts also where which calls landed could
   * not be read. The first endpoint does not answer that once, and is as it was right after, but for what `meanwhile` does.
   */
  function look(refusal: Error, meanwhile: (...endpoints: Array<ReturnType<typeof endpoint>>) => void = () => {}, words = [0n]) {
    const [first, second] = [endpoint(refusals.geth, BEFORE, TOPPED_UP), endpoint(refusal, BEFORE, REPLACING)];
    const seen: string[] = [];
    const answer = readAtSettlement(adapterOver(hubAddress, first, second), async ({ evidence, reader }) => {
      seen.push(evidence);
      const left = await reader.budgetLeft(id, 0);
      if (evidence !== 'anchored' || !('nonceWord' in reader)) return left;
      for (const word of words) {
        first.send.mockRejectedValueOnce(reset);
        await reader.nonceWord(id, 1n, word).catch(() => {});
      }
      meanwhile(first, second);
      return left;
    });
    return { answer, seen, second };
  }

  it.each(Object.entries(refusals))('counts for nothing, though the other confirms it, in the words of %s', async (_client, refusal) => {
    const { answer, seen } = look(refusal);
    await expect(answer).rejects.toThrow(SettlementChanged);
    expect(seen).toEqual(['anchored']);
  });

  it.each([
    ['nor does one after it', [BEFORE, TOPPED_UP, AFTER]],
    ['nor does one that cannot be told from one after it', [BEFORE, AFTER]],
  ])('counts for nothing, %s', async (_what, chain) => {
    const { answer, seen } = look(refusals.geth, (first) => { first!.chain = chain; });
    await expect(answer).rejects.toThrow(SettlementChanged);
    expect(seen).toEqual(['anchored']);
  });

  it.each([
    ['in its place', [BEFORE, REPLACING]], ['after that', [BEFORE, REPLACING, NEXT]], ['before both', [BEFORE]],
  ])('leaves the balance to be read by number once all are at a block %s', async (_what, chain) => {
    const { answer, seen } = look(refusals.geth, (...endpoints) => { for (const each of endpoints) each.chain = chain; });
    expect(await answer).toBe(20n);
    expect(seen).toEqual(['anchored', 'rechecked']);
  });

  it('counts for nothing where that shows as the look begins', async () => {
    const [first, second] = [endpoint(refusals.geth, BEFORE, TOPPED_UP), endpoint(refusals.geth, BEFORE, REPLACING)];
    first.send.mockRejectedValueOnce(reset);
    const observe = vi.fn();
    await expect(readAtSettlement(adapterOver(hubAddress, first, second), observe)).rejects.toThrow(SettlementChanged);
    expect(observe).not.toHaveBeenCalled();
  });

  it('counts for nothing in a later read either, for a caller that keeps what the earlier one found', async () => {
    const [first, second] = [endpoint(refusals.geth, BEFORE, TOPPED_UP), endpoint(refusals.geth, BEFORE, REPLACING)];
    const adapter = adapterOver(hubAddress, first, second);
    const read = (replaced?: SettlementBlock[]) => readAtSettlement(adapter, async ({ evidence, reader }) => [evidence, await reader.budgetLeft(id, 0)], replaced);
    const replaced: SettlementBlock[] = [];
    // The second endpoint shows it. By then the first is a block behind, which leaves one that both have.
    first.send.mockImplementationOnce(async () => {
      first.chain = [BEFORE];
      throw reset;
    });
    expect(await read(replaced)).toEqual(['rechecked', 20n]);
    expect(replaced).toEqual([{ number: 100, hash: TOPPED_UP.hash }]);
    // The first has it again, and answers all that is asked.
    for (const chain of [[BEFORE, TOPPED_UP], [BEFORE, TOPPED_UP, AFTER]]) {
      first.chain = chain;
      await expect(read(replaced)).rejects.toThrow(SettlementChanged);
      expect(await read()).toEqual(['anchored', 120n]);
    }
    first.chain = [BEFORE, REPLACING];
    expect(await read(replaced)).toEqual(['anchored', 20n]);
    // No endpoint can read there: a live read does not say whether it is of that block.
    for (const each of [first, second]) each.unreadable = true;
    await expect(read(replaced)).rejects.toThrow(SettlementChanged);
    expect(await read()).toEqual(['live', 20n]);
  });

  it.each(['hash', 'number'] as const)('leaves no view by %s at a block that is one of several, or after one', async (mode) => {
    const only = endpoint(refusals.geth, BEFORE, TOPPED_UP, AFTER);
    const open = async (...replaced: Block[]) => (await adapterOver(hubAddress, only).settlementSnapshot(mode, replaced)).budgetLeft(id, 0);
    for (const own of [BEFORE, TOPPED_UP, AFTER]) {
      await expect(open(own, REPLACING)).rejects.toThrow(SettlementChanged);
      await expect(open(REPLACING, own)).rejects.toThrow(SettlementChanged);
    }
    expect(await open(REPLACING, NEXT, block(102, 0n))).toBe(120n);
  });

  it.each([['after', 0], ['before', 1]])('counts for nothing where one read shows it, %s one that only had it said', async (_when, said) => {
    const asked = look(refusals.geth, undefined, [0n, 1n]);
    const answers = asked.second.send.getMockImplementation()!;
    // Another node behind the second one's address still has it as that header is asked for.
    let headers = 0;
    asked.second.send.mockImplementation(async (method, params) =>
      (method === 'eth_getBlockByNumber' && headers++ === said ? TOPPED_UP : answers(method, params)));
    await expect(asked.answer).rejects.toThrow(SettlementChanged);
    expect([asked.seen, headers]).toEqual([['anchored'], 2]);
  });
});

/** A view that reads as it should, but for what `over` says. */
const viewOf = (over: Partial<SettlementView> = {}): SettlementView => ({
  budgetLeft: async () => 120n, budgetUsed: async () => 30n, nonceWord: async () => 7n, verifyCanonical: async () => {}, ...over,
});

/** A chain that opens these views, by hash and then by number, and what an observer that reads a budget and a nonce word saw. */
function chainWith(byHash: () => Promise<SettlementView>, byNumber = async () => viewOf({ budgetLeft: async () => 110n }), balances = true) {
  const settlementSnapshot = vi.fn((reference?: 'hash' | 'number') => (reference === 'number' ? byNumber() : byHash()));
  const live = { budgetLeft: vi.fn(async () => 100n), budgetUsed: async () => 50n };
  const chain: SettlementSource = { settlementSnapshot, ...live, ...(balances ? { settlementBalances: async () => live } : {}) };
  const seen: string[] = [];
  const observe = async ({ evidence, reader }: SettlementRead) => {
    seen.push(evidence);
    if ('nonceWord' in reader) await reader.nonceWord('0x', 1n, 0n);
    await reader.budgetUsed('0x', 0);
    return reader.budgetLeft('0x', 0);
  };
  return { chain, settlementSnapshot, live, seen, observe };
}

const unsupported = async () => { throw new Error('unknown block'); };
const down = new ChainRpcTransportError('RPC_TIMEOUT', 'no answer');

it.each([
  ['it cannot be opened', unsupported, ['rechecked']],
  ['the balance cannot be read', async () => viewOf({ budgetLeft: unsupported }), ['anchored', 'rechecked']],
  ['what was used cannot be read', async () => viewOf({ budgetUsed: unsupported }), ['anchored', 'rechecked']],
  ['a nonce word cannot be read', async () => viewOf({ nonceWord: unsupported }), ['anchored', 'rechecked']],
  ['its block changed', async () => viewOf({ budgetLeft: async () => { throw new SettlementChanged('fork'); } }), ['anchored', 'rechecked']],
  ['its block cannot be confirmed', async () => viewOf({ verifyCanonical: unsupported }), ['anchored', 'rechecked']],
  ['the endpoints fail', async () => viewOf({ verifyCanonical: async () => { throw down; } }), ['anchored', 'rechecked']],
])('reads by number once a read by hash fails, as %s', async (_what, byHash, evidence) => {
  const { chain, observe, seen, live } = chainWith(byHash);
  expect(await readAtSettlement(chain, observe)).toBe(110n);
  expect(seen).toEqual(evidence);
  expect(live.budgetLeft).not.toHaveBeenCalled();
});

it.each([true, false])('reads live only where neither kind of reference can be read, from the balances the settlement is bound to (given=%s)', async (balances) => {
  const { chain, observe, seen } = chainWith(unsupported, async () => viewOf({ budgetUsed: unsupported }), balances);
  expect(await readAtSettlement(chain, observe)).toBe(100n);
  expect(seen).toEqual(['rechecked', 'live']);
});

it.each([
  ['a changed block', async () => { throw new SettlementChanged('fork'); }, 'fork'],
  ['endpoints that fail', async () => { throw down; }, 'no answer'],
])('is refused after %s, not read live', async (_what, fails, message) => {
  // Whether the read by number fails the same way, or cannot be read at all.
  for (const byNumber of [fails, unsupported]) {
    const { chain, observe, live } = chainWith(async () => viewOf({ budgetLeft: fails }), async () => viewOf({ budgetLeft: byNumber }));
    await expect(readAtSettlement(chain, observe)).rejects.toThrow(message);
    expect(live.budgetLeft).not.toHaveBeenCalled();
  }
});

/** The same answer or failure, after those that are there at once. */
const last = <T>(read: () => Promise<T>) => async () => {
  await new Promise((done) => { setTimeout(done); });
  return read();
};
const fork = async () => { throw new SettlementChanged('fork'); };

describe.each([
  ['an ordinary failure', unsupported],
  ['endpoints that fail', async () => { throw down; }],
])('a block that changed, found by one of two reads made at once, beside %s', (_what, fails) => {
  it.each([
    ['first', [fork, last(fails)]],
    ['last', [fails, last(fork)]],
  ] as const)('has the read made another way, though its observer went on without them, where it is found %s', async (_when, nonces) => {
    const changed = async () => viewOf({ nonceWord: (_id, _seller, word) => nonces[Number(word)]!() });
    const observe = async ({ reader }: SettlementRead) => {
      if ('nonceWord' in reader) await Promise.all([0n, 1n].map((word) => reader.nonceWord('0x', 1n, word))).catch(() => {});
      return reader.budgetLeft('0x', 0);
    };
    const [once, twice] = [chainWith(changed), chainWith(changed, changed)];
    expect(await readAtSettlement(once.chain, observe)).toBe(110n);
    await expect(readAtSettlement(twice.chain, observe)).rejects.toThrow('fork');
    for (const { live } of [once, twice]) expect(live.budgetLeft).not.toHaveBeenCalled();
  });

  it.each([
    ['first', { budgetLeft: fork, budgetUsed: last(fails) }],
    ['last', { budgetLeft: fails, budgetUsed: last(fork) }],
    ['last, by what is left', { budgetLeft: last(fork), budgetUsed: fails }],
  ])('is no reason to read live, where it is found %s', async (_when, over) => {
    const { chain, live } = chainWith(unsupported, async () => viewOf(over));
    await expect(readAtSettlement(chain, ({ reader }) => Promise.all([reader.budgetLeft('0x', 0), reader.budgetUsed('0x', 0)]))).rejects.toThrow('fork');
    expect(live.budgetLeft).not.toHaveBeenCalled();
  });
});

it('waits for the reads that others led to, though their observer has failed by then, as one may find that the block changed', async () => {
  const anchor = { number: 3, hash: '0x03', storage: '0x33' };
  const follows = vi.fn<() => Promise<boolean>>(last(fork)).mockImplementationOnce(last(async () => false));
  const { chain, live } = chainWith(unsupported, async () => viewOf({ budgetLeft: unsupported, anchor, follows }));
  // As a gateway does, which looks from one earlier block to the next.
  const observe = ({ reader }: SettlementRead) => Promise.all([reader.budgetLeft('0x', 0), (async () => {
    for (const number of [2, 1]) if ('follows' in reader) await reader.follows?.({ ...anchor, number });
  })()]);
  await expect(readAtSettlement(chain, observe)).rejects.toThrow('fork');
  expect(follows).toHaveBeenCalledTimes(2);
  expect(live.budgetLeft).not.toHaveBeenCalled();
});

it("ends with an observer's own error, which selects no other read", async () => {
  const { chain, settlementSnapshot, live } = chainWith(async () => viewOf());
  const wrong = new TypeError('cannot read what the view answered');
  const observe = vi.fn(async ({ reader }: SettlementRead) => {
    await reader.budgetLeft('0x', 0);
    throw wrong;
  });
  await expect(readAtSettlement(chain, observe)).rejects.toBe(wrong);
  expect(observe).toHaveBeenCalledOnce();
  expect(settlementSnapshot.mock.calls).toEqual([['hash', []]]);
  expect(live.budgetLeft).not.toHaveBeenCalled();
});

it('gives its observer the block it reads at and what is behind it, where the view has them, and a failure to tell selects another read', async () => {
  const anchor = { number: 2, hash: '0x02', storage: '0x33' };
  const earlier = { number: 1, hash: '0x01', storage: '0x33' };
  const observe = async ({ evidence, reader }: SettlementRead) =>
    (evidence === 'live' ? [evidence] : [evidence, reader.anchor, await reader.follows?.(earlier)]);
  const follows = vi.fn(async () => true);
  expect(await readAtSettlement(chainWith(async () => viewOf({ anchor, follows })).chain, observe)).toEqual(['anchored', anchor, true]);
  expect(follows).toHaveBeenCalledWith(earlier);
  expect(await readAtSettlement(chainWith(async () => viewOf()).chain, observe)).toEqual(['anchored', undefined, undefined]);
  for (const fails of [unsupported, async () => { throw down; }, async () => { throw new SettlementChanged('fork'); }]) {
    const { chain } = chainWith(async () => viewOf({ anchor, follows: fails }));
    expect(await readAtSettlement(chain, observe)).toEqual(['rechecked', undefined, undefined]);
  }
});

describe.each(['hash', 'number'] as const)('the blocks behind that of a read by %s', mode => {
  const [hubAddress, settlement, storage, otherStorage] = ['11', '22', '33', '44'].map(hex => '0x' + hex.repeat(20)) as [string, string, string, string];
  const at = (number: number, fork = '') => ({ number, hash: hashOf(`block ${number}${fork}`), storage });
  const TIP = at(100);
  /** An endpoint that knows these blocks. It reads for a view only where it knows the view's. */
  function endpoint(...known: Array<{ number: number; hash: string }>) {
    const blocks = new Map(known.map(({ number, hash }) => [number, { hash }]));
    const send = vi.fn(async (method: string, [what]: [never, unknown]) => {
      if (method === 'eth_getBlockByNumber') return blocks.get(Number(what)) ?? null;
      if (!blocks.has(TIP.number)) throw { info: { error: { code: -32602 } } };
      const { to } = what as { to: string };
      const abi = new Interface(loadAbi(to === hubAddress ? 'Hub' : 'QueryInferenceSettlement'));
      const fn = abi.parseTransaction(what)!.name;
      return abi.encodeFunctionResult(fn, [fn === 'getContractAddress' ? settlement : storage]);
    });
    return { getBlock: async () => TIP, send, blocks };
  }
  /** The view the production adapter opens over these endpoints. */
  async function open(...endpoints: Array<ReturnType<typeof endpoint>>) {
    const view = await adapterOver(hubAddress, ...endpoints).settlementSnapshot(mode);
    expect(view.anchor).toEqual(TIP);
    return view;
  }

  it('are those of its own chain, whichever endpoint knows them', async () => {
    const whole = endpoint(at(90), TIP);
    for (const others of [[], [endpoint()], [endpoint(TIP)], [endpoint(at(90))]]) {
      const view = await open(...others, whole);
      expect(await view.follows(at(90))).toBe(true);
      expect(await view.follows(at(90, ' of a fork'))).toBe(false);
    }
  });

  it('are none that no endpoint knows beside its own', async () => {
    const view = await open(endpoint(TIP), endpoint(at(90)));
    expect(await view.follows(at(90))).toBe(false);
  });

  it('are told without a request at its own height, for a later one, and for another storage', async () => {
    const provider = endpoint(at(90), TIP, at(101));
    const view = await open(provider);
    const asked = provider.send.mock.calls.length;
    expect(await view.follows(TIP)).toBe(true);
    expect(await view.follows(at(100, ' of a fork'))).toBe(false);
    expect(await view.follows(at(101))).toBe(false);
    expect(await view.follows({ ...at(90), storage: otherStorage })).toBe(false);
    expect(provider.send).toHaveBeenCalledTimes(asked);
  });

  it('are not told once its own block was replaced, before the other was read or while it was', async () => {
    const provider = endpoint(at(90), TIP);
    const view = await open(provider);
    const replace = () => provider.blocks.set(100, at(100, ' of a fork'));
    const answer = provider.send.getMockImplementation()!;
    provider.send.mockImplementation(async (method, params) => {
      const block = await answer(method, params);
      if (Number(params[0]) === 90) replace();
      return block;
    });
    await expect(view.follows(at(90))).rejects.toThrow(SettlementChanged);
    provider.send.mockImplementation(answer);
    await expect(view.follows(at(90))).rejects.toThrow(SettlementChanged);
  });
});
