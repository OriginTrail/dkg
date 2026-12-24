import { RpcUsageCumulativeAccumulator, RpcUsageTracker, withRpcUsageConsumer } from '../src/rpc-usage.js';
import { Interface, JsonRpcProvider, id as hashOf } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { makeClient } from './rpc-failover-test-helpers.js';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { ChainRpcTransportError } from '../src/chain-rpc-transport-error.js';
import { liveSettlementBalances, readAtSettlement, settlementReader } from '../src/marketplace-settlement-reader.js';
import {
  SettlementChanged, SettlementForked, SettlementUnreadable,
  type SettlementRead, type SettlementReference, type SettlementSource, type SettlementView,
} from '../src/marketplace.js';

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
    // It read by hash before: what it says now explains nothing, and it counts as having failed.
    await expect(reader.budgetLeft(id, 0)).rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED', cause: { message: 'orphaned' } });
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

  /** What a look at the budget ends with over these endpoints, and the kinds of reference it was read by. */
  async function look(...endpoints: Array<ReturnType<typeof endpoint>>) {
    const adapter = adapterOver(hubAddress, ...endpoints);
    const opened = vi.spyOn(adapter, 'settlementSnapshot');
    const ended = await readAtSettlement(adapter, async ({ evidence, reader }) => [evidence, await reader.budgetLeft(id, 0)]).catch((error: unknown) => error);
    return { ended, asked: opened.mock.calls.flat() };
  }

  it.each([
    ['all have it', [tip, tip]], ['the last has it', [null, tip]], ['the first has it', [tip, null]],
  ] as const)('has the call read live once no other can read there either, twice, as that says nothing of a change, where %s', async (_what, headers) => {
    expect(await look(...headers.map((header) => endpoint(header, lacksState)))).toEqual({ ended: ['live', 120n], asked: ['hash', 'hash'] });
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
  const invalid = callError(-32602, 'invalid argument 1');
  const odd = callError(-32000, 'Invalid input');
  /** An endpoint that refuses each kind of reference so, and reads by one that it does not refuse. */
  const refusing = (byHash: Error, byNumber?: Error) => {
    const only = endpoint(tip);
    const answers = only.send.getMockImplementation()!;
    only.send.mockImplementation(async (method, params) => {
      const refusal = method === 'eth_call' && params[1] !== 'latest' && (typeof params[1] === 'string' ? byNumber : byHash);
      if (refusal) throw refusal;
      return answers(method, params);
    });
    return only;
  };

  const down = () => endpoint(reset, () => { throw reset; });
  it.each<[string, Array<ReturnType<typeof endpoint>>, string[]]>([
    ['at once where it says that it takes no hash', [refusing(invalid)], ['hash', 'number']],
    ['at once where another one refuses a hash in words of its own', [refusing(odd), refusing(invalid)], ['hash', 'number']],
    ['at once where another one takes a hash, and is behind', [refusing(invalid), endpoint(tip, lacksState)], ['hash', 'number']],
    ['once it was asked by hash twice, where it refuses one in words of its own', [refusing(odd)], ['hash', 'hash', 'number']],
    ['once it was asked by hash twice, where it keeps no state for one', [refusing(callError(-32000, 'missing trie node'))], ['hash', 'hash', 'number']],
    ['once both were asked by hash twice, where one that may take a hash is down', [down(), refusing(invalid)], ['hash', 'hash', 'number']],
    ['once both were asked by hash twice, where one is down, and the other refuses one in words of its own', [down(), refusing(odd)], ['hash', 'hash', 'number']],
  ])('is read by number %s', async (_when, endpoints, asked) => {
    expect(await look(...endpoints)).toEqual({ ended: ['rechecked', 120n], asked });
  });

  it.each([
    ['live where it takes no number either', refusing(invalid, invalid), ['live', 120n]],
    ['live where it keeps no state for that block', refusing(invalid, callError(-32000, 'missing trie node')), ['live', 120n]],
    ['not at all where the contract reverts', refusing(invalid, callError(3, 'execution reverted')), expect.objectContaining({ code: 'CALL_EXCEPTION' })],
    ['not at all where it refuses a number in words of its own', refusing(invalid, odd), odd],
  ] as const)('is read after that by number %s', async (_what, only, ended) => {
    expect(await look(only)).toEqual({ ended, asked: ['hash', 'number'] });
    expect(only.send.mock.calls.filter(([, [, tag]]) => tag === 'latest').length > 0).toBe(Array.isArray(ended));
  });

  const exhausted = expect.objectContaining({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
  it.each<[string, Array<ReturnType<typeof endpoint>>, unknown, string[]]>([
    ['another block is at its height, though the endpoint before takes no hash', [refusing(invalid), endpoint(fork, lacksState)], expect.any(SettlementForked), ['hash']],
    ['the contract reverts, though the endpoint before takes no hash', [refusing(invalid), endpoint(tip, reverts)], expect.objectContaining({ code: 'CALL_EXCEPTION' }), ['hash']],
    ['one that says it has no such block does not answer by number either', [refusing(callError(-32000, 'header not found'), reset)], exhausted, ['hash', 'hash']],
    ['one is down, and the other refuses a number in words of its own', [down(), refusing(invalid, odd)], exhausted, ['hash', 'hash', 'number']],
  ])('has no balance read where %s', async (_when, endpoints, ended, asked) => {
    expect(await look(...endpoints)).toEqual({ ended, asked });
  });

  it('is read live where no endpoint gives its newest block', async () => {
    const only = Object.assign(endpoint(tip), { getBlock: async () => null }) as unknown as ReturnType<typeof endpoint>;
    expect(await look(only)).toEqual({ ended: ['live', 120n], asked: ['hash', 'hash', 'number'] });
  });

  const notCanonical = callError(-32000, 'hash is not currently canonical');
  it.each([
    ['has yet to take the block up', notCanonical, null, 1],
    ['does not know the block yet', callError(-32000, 'header for hash not found'), null, 1],
    ['has the block, and cannot read there yet', callError(-32000, 'header not found'), tip, 1],
    // The header is from another node at its address, then: this one has no block there by number either.
    ['says the block is not canonical, and shows it all the same', notCanonical, tip, 1],
    ['says the block is not canonical, and shows it all the same, in the words of Nethermind', callError(-32000, `${tip.hash} block is not canonical`), tip, 1],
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
    ['shows another block', notCanonical, fork],
    ['shows another block, whatever its code', callError(-32602, 'hash is not currently canonical'), fork],
    ['does not say what it has there', notCanonical, reset],
    ['does not say what it has there, in the words of Nethermind', callError(-32000, `${tip.hash} block is not canonical`), reset],
  ] as const)('ends a read by hash where it says the block is not canonical, and %s', async (_what, refusal, header) => {
    const [first, second] = [endpoint(tip), endpoint(tip)];
    const view = await adapterOver(hubAddress, first, second).settlementSnapshot('hash');
    Object.assign(first, { header, fails: () => { throw refusal; } });
    await expect(view.budgetLeft(id, 0)).rejects.toThrow(SettlementForked);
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

describe('a block that one endpoint replaced, while another still has it', () => {
  const [hubAddress, settlement, storage] = ['11', '22', '33'].map(hex => '0x' + hex.repeat(20)) as [string, string, string];
  const id = hashOf('subscription');
  const block = (number: number, left: bigint, fork = '') => ({ number, left, hash: hashOf(`block ${number}${fork}`) });
  type Block = ReturnType<typeof block>;
  // A top-up is in the block replaced, and not in the one that took its place.
  const [BEFORE, TOPPED_UP, AFTER] = [block(99, 20n), block(100, 120n), block(101, 120n)];
  const [REPLACING, NEXT] = [block(100, 20n, ' of a fork'), block(101, 20n, ' of a fork')];
  const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });

  /** Another node at an endpoint's address: the end of its chain, and what the calls that come to it ask for. */
  interface Other { chain: Block[]; calls: readonly string[] }
  /** An endpoint whose chain ends with these blocks. It refuses a call by the hash of any other. */
  function endpoint(refusal: Error, ...chain: Block[]) {
    const state: { chain: Block[]; other?: Other } = { chain };
    const at = (tag: string | { blockHash: string }, blocks = state.chain) =>
      blocks.find(({ number, hash }) => (typeof tag === 'string' ? number === Number(tag) : hash === tag.blockHash));
    const send = vi.fn(async (method: string, [what, tag]: [never, string | { blockHash: string }]) => {
      if (method === 'eth_getBlockByNumber') return at(what) ?? null;
      const { to } = what as { to: string };
      const abi = new Interface(loadAbi(to === hubAddress ? 'Hub' : to === settlement ? 'QueryInferenceSettlement' : 'QueryInferenceStorage'));
      const fn = abi.parseTransaction(what)!.name;
      const blocks = state.other?.calls.includes(fn) ? state.other.chain : state.chain;
      const found = tag === 'latest' ? blocks.at(-1) : at(tag, blocks);
      if (!found) throw refusal;
      return abi.encodeFunctionResult(fn, [fn === 'getContractAddress' ? settlement : fn === 'queryInferenceStorage' ? storage : fn === 'budgetLeft' ? found.left : 7n]);
    });
    return Object.assign(state, { getBlock: async () => state.chain.at(-1)!, send });
  }
  /** What each client says of a block that it replaced, and of one that it does not know. */
  const refusals = {
    geth: callError(-32000, 'hash is not currently canonical'),
    'geth, which does not know it': callError(-32000, 'header for hash not found'),
    Erigon: callError(-32603, `hash ${TOPPED_UP.hash.slice(2)} is not currently canonical`),
    'Erigon, which does not know it': callError(-32000, `block ${TOPPED_UP.hash.slice(2)} not found`),
    Nethermind: callError(-32000, `${TOPPED_UP.hash} block is not canonical`),
    'Nethermind, which does not know it': callError(-32000, `${TOPPED_UP.hash} could not be found`),
    Reth: callError(-32001, `block not found: canonical hash ${TOPPED_UP.hash}`),
    Besu: callError(-32000, 'Invalid input'),
    'Besu, which does not know it': callError(-32000, 'Block not found'),
  };

  /**
   * What a look finds the budget has left, as a gateway makes one: the balance counts also where which calls landed could
   * not be read. The first endpoint does not answer that once, and is as it was right after, but for what `meanwhile` does.
   */
  function look(refusal: Error, meanwhile: (first: ReturnType<typeof endpoint>) => void = () => {}, words = [0n]) {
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
      meanwhile(first);
      return left;
    });
    return { answer, seen, second };
  }

  it.each(Object.entries(refusals))('ends the look, though the other confirms it, in the words of %s', async (_client, refusal) => {
    const { answer, seen } = look(refusal);
    await expect(answer).rejects.toThrow(SettlementForked);
    expect(seen).toEqual(['anchored']);
  });

  it.each([
    ['one after it', [BEFORE, TOPPED_UP, AFTER]], ['the one in its place', [BEFORE, REPLACING]],
    ['one after that', [BEFORE, REPLACING, NEXT]], ['the one before both', [BEFORE]],
  ])('ends the look also where the endpoint that had it is at %s by then: no read tells which', async (_what, chain) => {
    const { answer, seen } = look(refusals.geth, (first) => { first.chain = chain; });
    await expect(answer).rejects.toThrow(SettlementForked);
    expect(seen).toEqual(['anchored']);
  });

  it.each<[string, (first: ReturnType<typeof endpoint>) => void]>([
    ['the first endpoint does not answer the first call', (first) => { first.send.mockRejectedValueOnce(reset); }],
    // The look is at the newer block then, and the first endpoint is the one that shows another.
    ['the newest block comes from the second', (first) => { first.getBlock = vi.fn(first.getBlock).mockRejectedValueOnce(reset); }],
    // It drops back to a block that its fork has instead of another too.
    ['the first endpoint does not answer, and is a block behind by then', (first) => {
      first.chain = [block(98, 20n), block(99, 120n, ' of the fork that goes'), TOPPED_UP];
      first.send.mockImplementationOnce(async () => {
        first.chain.pop();
        throw reset;
      });
    }],
  ])('ends the look before anything is read, where %s', async (_what, happens) => {
    const [first, second] = [endpoint(refusals.geth, BEFORE, TOPPED_UP), endpoint(refusals.geth, BEFORE, REPLACING)];
    happens(first);
    const observe = vi.fn(async ({ reader }: SettlementRead) => reader.budgetLeft(id, 0));
    await expect(readAtSettlement(adapterOver(hubAddress, first, second), observe)).rejects.toThrow(SettlementForked);
    expect(observe).not.toHaveBeenCalled();
  });

  it.each([['after', [0, 1]], ['before', [1, 2]]])('ends the look where one read shows it, %s one that only had it said', async (_when, said) => {
    const asked = look(refusals.geth, undefined, [0n, 1n]);
    const answers = asked.second.send.getMockImplementation()!;
    // Another node behind the second one's address still has it as these headers are asked for.
    let headers = 0;
    asked.second.send.mockImplementation(async (method, params) =>
      (method === 'eth_getBlockByNumber' && said.includes(headers++) ? TOPPED_UP : answers(method, params)));
    await expect(asked.answer).rejects.toThrow(SettlementForked);
    expect([asked.seen, headers]).toEqual([['anchored'], 3]);
  });

  describe('at one address, whose headers are from the first and these calls go to the other', () => {
    /** What a look finds the budget has left there, where the headers are of the block without the top-up. */
    function look(refusal: Error, chain: Block[], calls: readonly string[], ...others: Array<ReturnType<typeof endpoint>>) {
      const mixed = Object.assign(endpoint(refusal, BEFORE, REPLACING), { other: { chain, calls } });
      const seen: string[] = [];
      const ask = () => readAtSettlement(adapterOver(hubAddress, mixed, ...others), async ({ evidence, reader }) => {
        seen.push(evidence);
        return reader.budgetLeft(id, 0);
      });
      return { mixed, seen, ask };
    }
    /** What happens as the endpoint is asked whether it has any block at that height. */
    function onProbe({ send }: ReturnType<typeof endpoint>, happens: () => void) {
      const answers = send.getMockImplementation()!;
      send.mockImplementation(async (method, params) => {
        if (method === 'eth_call' && params[1] === '0x64') happens();
        return answers(method, params);
      });
    }

    it.each(Object.entries(refusals))('never has the other block count, though its own is confirmed, in the words of %s', async (client, refusal) => {
      const balance = look(refusal, [BEFORE, TOPPED_UP], ['budgetLeft']);
      await expect(balance.ask()).rejects.toThrow(client === 'Besu' ? 'No endpoint could read' : SettlementChanged);
      expect(balance.seen).toEqual(['anchored', 'anchored']);
    });

    // Besu's words for a block that it replaced may as well be those of an endpoint that takes no hash.
    it.each(Object.entries(refusals).filter(([client]) => client !== 'Besu'))('has no balance read where the ledger is not found at its own block, in the words of %s', async (_client, refusal) => {
      for (const calls of [['getContractAddress'], ['queryInferenceStorage'], ['getContractAddress', 'queryInferenceStorage', 'budgetLeft']]) {
        const { ask, seen } = look(refusal, [BEFORE, TOPPED_UP], calls);
        await expect(ask()).rejects.toThrow(SettlementChanged);
        expect(seen).toEqual([]);
      }
    });

    it('ends the look where its header, asked for again, shows another block too', async () => {
      const { mixed, ask, seen } = look(refusals.Reth, [BEFORE, TOPPED_UP], ['budgetLeft']);
      onProbe(mixed, () => { mixed.chain = [BEFORE, block(100, 20n, ' of a third')]; });
      await expect(ask()).rejects.toThrow(SettlementForked);
      expect(seen).toEqual(['anchored']);
    });

    it.each([
      ['by its number', refusals.Reth], ['by its number, where the contract reverts', refusals.Reth], ['by its number, and called it not canonical before', refusals.geth],
    ])('has the call answered at the block once the other has that %s', async (when, refusal) => {
      const { mixed, ask, seen } = look(refusal, [BEFORE], ['budgetLeft']);
      onProbe(mixed, () => {
        mixed.other.chain = [BEFORE, REPLACING];
        if (when.endsWith('reverts')) throw callError(3, 'execution reverted');
      });
      expect(await ask()).toBe(REPLACING.left);
      expect(seen).toEqual(['anchored']);
    });

    it('has the next endpoint asked where it does not answer whether it has any', async () => {
      const { mixed, ask, seen } = look(refusals.Reth, [BEFORE], ['budgetLeft'], endpoint(refusals.Reth, BEFORE, REPLACING));
      onProbe(mixed, () => { throw reset; });
      expect(await ask()).toBe(REPLACING.left);
      expect(seen).toEqual(['anchored']);
    });

    it.each([
      ['does not know the block', refusals.Reth], ['calls the block not canonical', refusals.geth],
    ])('is read live where the other stays behind and %s, once it was asked by hash twice', async (_what, refusal) => {
      const { ask, seen } = look(refusal, [BEFORE], ['budgetLeft']);
      expect(await ask()).toBe(BEFORE.left);
      expect(seen).toEqual(['anchored', 'anchored', 'live']);
    });
  });
});

/** A view that reads as it should, but for what `over` says. */
const viewOf = (over: Partial<SettlementView> = {}): SettlementView => ({
  budgetLeft: async () => 120n, budgetUsed: async () => 30n, nonceWord: async () => 7n, verifyCanonical: async () => {}, ...over,
});

/** A chain that opens these views, one for each look, and what an observer that reads a budget and a nonce word saw. */
function chainWith(looks: Array<() => Promise<SettlementView>>, balances = true) {
  const settlementSnapshot = vi.fn((_reference?: SettlementReference) => looks[settlementSnapshot.mock.calls.length - 1]!());
  const live = { budgetLeft: vi.fn(async () => 100n), budgetUsed: async () => 50n };
  const chain: SettlementSource = { settlementSnapshot, ...live, ...(balances ? { settlementBalances: async () => live } : {}) };
  const seen: string[] = [];
  const observe = async ({ evidence, reader }: SettlementRead) => {
    seen.push(evidence);
    if ('nonceWord' in reader) await reader.nonceWord('0x', 1n, 0n);
    await reader.budgetUsed('0x', 0);
    return reader.budgetLeft('0x', 0);
  };
  return { chain, seen, observe, live, asked: () => settlementSnapshot.mock.calls.flat() };
}

/** What a read may fail with. Of the endpoints: all are behind, one takes no such reference, or none can be told to take it. */
const [behind, takesNone, untold] = [true, false, undefined].map((taken) => new SettlementUnreadable('no endpoint reads there', taken));
const down = new ChainRpcTransportError('RPC_TIMEOUT', 'no answer');
const [changed, forked, reverted] = [new SettlementChanged('another block by now'), new SettlementForked('two blocks'), new Error('execution reverted')];

describe.each(['opening', 'nonceWord', 'budgetUsed', 'budgetLeft', 'verifyCanonical'] as const)('a read that fails at %s', (at) => {
  it.each<[string, Error[], SettlementReference[], 'anchored' | 'rechecked' | 'live' | Error]>([
    ['by hash, as its block changed', [changed], ['hash', 'hash'], 'anchored'],
    ['by hash, as its endpoints failed', [down], ['hash', 'hash'], 'anchored'],
    ['by hash, as all are behind', [behind], ['hash', 'hash'], 'anchored'],
    ['by hash, where none can be told to take one', [untold], ['hash', 'hash'], 'anchored'],
    ['by hash twice, as its block changed', [changed, changed], ['hash', 'hash'], changed],
    ['by hash twice, as its endpoints failed', [down, down], ['hash', 'hash'], down],
    ['by hash twice, as its block changed and then all are behind', [changed, behind], ['hash', 'hash'], changed],
    ['by hash twice, as its endpoints failed and then all are behind', [down, behind], ['hash', 'hash'], down],
    ['by hash twice, as all are behind and then its endpoints failed', [behind, down], ['hash', 'hash'], down],
    ['by hash twice, as all are behind', [behind, behind], ['hash', 'hash'], 'live'],
    ['by hash twice, where none can be told to take one and then all are behind', [untold, behind], ['hash', 'hash'], 'live'],
    ['by hash twice, as all are behind and then none can be told to take one', [behind, untold], ['hash', 'hash', 'number'], 'rechecked'],
    ['by hash, which one does not take', [takesNone], ['hash', 'number'], 'rechecked'],
    ['by hash twice, where none can be told to take one', [untold, untold], ['hash', 'hash', 'number'], 'rechecked'],
    ['by hash twice, as its block changed and then one does not take it', [changed, takesNone], ['hash', 'hash', 'number'], 'rechecked'],
    ['by number, as its block changed', [takesNone, changed], ['hash', 'number'], changed],
    ['by number, as its endpoints failed', [takesNone, down], ['hash', 'number'], down],
    ['by number, which none can', [takesNone, untold], ['hash', 'number'], 'live'],
    ['by number, which none can, as they failed before', [down, untold, untold], ['hash', 'hash', 'number'], down],
    ['by hash, as an endpoint shows a fork', [forked], ['hash'], forked],
    ['by hash twice, as an endpoint then shows a fork', [changed, forked], ['hash', 'hash'], forked],
    ['by number, as an endpoint shows a fork', [takesNone, forked], ['hash', 'number'], forked],
    ['by hash, as the contract reverts', [reverted], ['hash'], reverted],
    ['by number, as the contract reverts', [takesNone, reverted], ['hash', 'number'], reverted],
  ])('%s', async (_what, failures, references, ends) => {
    const views = failures.map((failure) => async () => {
      const fails = async () => { throw failure; };
      return at === 'opening' ? fails() : viewOf({ [at]: fails });
    });
    const { chain, seen, observe, live, asked } = chainWith([...views, async () => viewOf()]);
    const result = readAtSettlement(chain, observe);
    if (ends instanceof Error) await expect(result).rejects.toBe(ends);
    else expect(await result).toBe(ends === 'live' ? 100n : 120n);
    expect(asked()).toEqual(references);
    if (typeof ends === 'string') expect(seen.at(-1)).toBe(ends);
    expect(live.budgetLeft).toHaveBeenCalledTimes(ends === 'live' ? 1 : 0);
  });
});

it('is made live from the balances the settlement is bound to, or from the chain where it has none such, or has no views', async () => {
  const [bound, unbound, none] = [chainWith([], true), chainWith([], false), chainWith([], false)];
  for (const { chain } of [bound, unbound]) vi.mocked(chain.settlementSnapshot!).mockRejectedValue(takesNone);
  delete none.chain.settlementSnapshot;
  for (const { chain, observe, seen } of [bound, unbound, none]) {
    expect(await readAtSettlement(chain, observe)).toBe(100n);
    expect(seen).toEqual(['live']);
  }
});

/** The same answer or failure, after those that are there at once. */
const last = <T>(read: () => Promise<T>) => async () => {
  await new Promise((done) => { setTimeout(done); });
  return read();
};
const changes = async () => { throw changed; };

describe.each([
  ['one that the contract reverts', reverted],
  ['one that the endpoints fail', down],
])('a block that changed, found by one of two reads made at once, beside %s', (_what, failure) => {
  const fails = async () => { throw failure; };
  it.each([
    ['first', [changes, last(fails)]],
    ['last', [fails, last(changes)]],
  ] as const)('has both made again, though their observer went on without them, where it is found %s', async (_when, nonces) => {
    const goes = async () => viewOf({ nonceWord: (_id, _seller, word) => nonces[Number(word)]!() });
    const observe = async ({ reader }: SettlementRead) => {
      if ('nonceWord' in reader) await Promise.all([0n, 1n].map((word) => reader.nonceWord('0x', 1n, word))).catch(() => {});
      return reader.budgetLeft('0x', 0);
    };
    const [once, twice] = [chainWith([goes, async () => viewOf({ budgetLeft: async () => 110n })]), chainWith([goes, goes])];
    expect(await readAtSettlement(once.chain, observe)).toBe(110n);
    await expect(readAtSettlement(twice.chain, observe)).rejects.toBe(changed);
    for (const { asked } of [once, twice]) expect(asked()).toEqual(['hash', 'hash']);
  });

  it.each([
    ['first', { budgetLeft: changes, budgetUsed: last(fails) }],
    ['last', { budgetLeft: fails, budgetUsed: last(changes) }],
    ['last, by what is left', { budgetLeft: last(changes), budgetUsed: fails }],
  ])('is what the look ends with, not the other, where it is found %s', async (_when, over) => {
    const { chain, live } = chainWith([async () => { throw takesNone; }, async () => viewOf(over)]);
    await expect(readAtSettlement(chain, ({ reader }) => Promise.all([reader.budgetLeft('0x', 0), reader.budgetUsed('0x', 0)]))).rejects.toBe(changed);
    expect(live.budgetLeft).not.toHaveBeenCalled();
  });
});

it('waits for the reads that others led to, though their observer has failed by then, as one may find that the block changed', async () => {
  const anchor = { number: 3, hash: '0x03', storage: '0x33' };
  const follows = vi.fn<() => Promise<boolean>>(last(changes)).mockImplementationOnce(last(async () => false));
  const { chain, asked } = chainWith([async () => viewOf({ budgetLeft: async () => { throw reverted; }, ancestry: { anchor, follows } }), async () => viewOf()]);
  // As a gateway does, which looks from one earlier block to the next.
  const observe = ({ reader }: SettlementRead) => Promise.all([reader.budgetLeft('0x', 0), (async () => {
    for (const number of [2, 1]) if ('ancestry' in reader) await reader.ancestry?.follows({ ...anchor, number });
  })()]);
  expect(await readAtSettlement(chain, observe)).toEqual([120n, undefined]);
  expect(follows).toHaveBeenCalledTimes(2);
  expect(asked()).toEqual(['hash', 'hash']);
});

it("ends with an observer's own error, which selects no other read", async () => {
  const { chain, live, asked } = chainWith([async () => viewOf()]);
  const wrong = new TypeError('cannot read what the view answered');
  const observe = vi.fn(async ({ reader }: SettlementRead) => {
    await reader.budgetLeft('0x', 0);
    throw wrong;
  });
  await expect(readAtSettlement(chain, observe)).rejects.toBe(wrong);
  expect(observe).toHaveBeenCalledOnce();
  expect(asked()).toEqual(['hash']);
  expect(live.budgetLeft).not.toHaveBeenCalled();
});

it('gives its observer the block it reads at and what is behind it, where the view has them, and is made again where that cannot be told', async () => {
  const anchor = { number: 2, hash: '0x02', storage: '0x33' };
  const earlier = { number: 1, hash: '0x01', storage: '0x33' };
  const observe = async ({ evidence, reader }: SettlementRead) =>
    (evidence === 'live' ? [evidence] : [evidence, reader.ancestry?.anchor, await reader.ancestry?.follows(earlier)]);
  const follows = vi.fn(async () => true);
  const whole = async () => viewOf({ ancestry: { anchor, follows } });
  expect(await readAtSettlement(chainWith([whole]).chain, observe)).toEqual(['anchored', anchor, true]);
  expect(follows).toHaveBeenCalledWith(earlier);
  expect(await readAtSettlement(chainWith([async () => viewOf()]).chain, observe)).toEqual(['anchored', undefined, undefined]);
  for (const failure of [down, changed]) {
    const { chain } = chainWith([async () => viewOf({ ancestry: { anchor, follows: async () => { throw failure; } } }), whole]);
    expect(await readAtSettlement(chain, observe)).toEqual(['anchored', anchor, true]);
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
  /** The block that the production adapter reads at over these endpoints, and what is behind it. */
  async function open(...endpoints: Array<ReturnType<typeof endpoint>>) {
    const { ancestry } = await adapterOver(hubAddress, ...endpoints).settlementSnapshot(mode);
    expect(ancestry!.anchor).toEqual(TIP);
    return ancestry!;
  }

  it('are those of its own chain, whichever endpoint knows them', async () => {
    const whole = endpoint(at(90), TIP);
    for (const others of [[], [endpoint()], [endpoint(TIP)], [endpoint(at(90))]]) {
      const block = await open(...others, whole);
      expect(await block.follows(at(90))).toBe(true);
      expect(await block.follows(at(90, ' of a fork'))).toBe(false);
    }
  });

  it('are none that no endpoint knows beside its own', async () => {
    const block = await open(endpoint(TIP), endpoint(at(90)));
    expect(await block.follows(at(90))).toBe(false);
  });

  it('are told without a request at its own height, for a later one, and for another storage', async () => {
    const provider = endpoint(at(90), TIP, at(101));
    const block = await open(provider);
    const asked = provider.send.mock.calls.length;
    expect(await block.follows(TIP)).toBe(true);
    expect(await block.follows(at(100, ' of a fork'))).toBe(false);
    expect(await block.follows(at(101))).toBe(false);
    expect(await block.follows({ ...at(90), storage: otherStorage })).toBe(false);
    expect(provider.send).toHaveBeenCalledTimes(asked);
  });

  it('are not told once its own block was replaced, before the other was read or while it was', async () => {
    const provider = endpoint(at(90), TIP);
    const own = await open(provider);
    const replace = () => provider.blocks.set(100, at(100, ' of a fork'));
    const answer = provider.send.getMockImplementation()!;
    provider.send.mockImplementation(async (method, params) => {
      const block = await answer(method, params);
      if (Number(params[0]) === 90) replace();
      return block;
    });
    await expect(own.follows(at(90))).rejects.toThrow(SettlementChanged);
    provider.send.mockImplementation(answer);
    await expect(own.follows(at(90))).rejects.toThrow(SettlementChanged);
  });
});
