import { RpcUsageCumulativeAccumulator, RpcUsageTracker, withRpcUsageConsumer } from '../src/rpc-usage.js';
import { Interface, JsonRpcProvider, id as hashOf } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { makeClient } from './rpc-failover-test-helpers.js';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { ChainRpcTransportError } from '../src/chain-rpc-transport-error.js';
import { readAtSettlement, settlementReader } from '../src/marketplace-settlement-reader.js';
import {
  SettlementChanged, SettlementForked, SettlementUnreadable,
  type SettlementLook, type SettlementRead, type SettlementSource, type SettlementView, type UnreadableReason,
} from '../src/marketplace.js';

/** How far before the newest block the looks after the first are. */
const BLOCKS_BACK = 16;
/** An endpoint's blocks, where this one is what a look is at. */
const lookingAt = (look: SettlementLook, block: { number: number; hash: string }) => async (which: string | number) => {
  if (which === block.number || (look === 'newest' && which === 'latest')) return block;
  return which === 'latest' ? { number: block.number + BLOCKS_BACK, hash: hashOf('the newest block') } : null;
};

it.each(['newest', 'older', 'numbered'] as const)('rejects a fork change in the %s look', async look => {
  const addrs = ['11', '22', '33'].map(hex => '0x' + hex.repeat(20));
  const abis = ['Hub', 'QueryInferenceSettlement', 'QueryInferenceStorage'].map(name => new Interface(loadAbi(name)));
  const tip = { number: 100, hash: '0x' + 'ab'.repeat(32) };
  let canonical = tip;
  const cumulative = new RpcUsageCumulativeAccumulator('settlement');
  const usage = new RpcUsageTracker(() => 'evm:31337', 'main_agent', cumulative);
  let routedHash = tip.hash;
  const send = vi.fn(async (method, [tx, tag]) => {
    usage.record(method);
    if (method === 'eth_getBlockByNumber') return canonical;
    if (look === 'numbered') expect(tag).toBe('0x64');
    else if (tag.blockHash !== routedHash || tag.blockHash !== canonical.hash || !tag.requireCanonical) throw new Error('orphaned');
    const i = addrs.indexOf(tx.to);
    const abi = abis[i]!;
    const fn = abi.parseTransaction(tx)!.name;
    if (fn === 'getContractAddress') return abi.encodeFunctionResult(fn, [addrs[1]]);
    if (fn === 'queryInferenceStorage') return abi.encodeFunctionResult(fn, [addrs[2]]);
    return abi.encodeFunctionResult(fn, [fn === 'budgetLeft' ? 120n : fn === 'budgetUsed' ? 30n : 7n]);
  });
  const provider = { getBlock: lookingAt(look, tip), send } as unknown as JsonRpcProvider;
  const reader = await settlementReader(addrs[0]!, (label, read) =>
    withRpcUsageConsumer(label, () => read(provider)), look);
  expect(reader.ancestry!.anchor).toEqual({ ...tip, storage: addrs[2] });
  const id = '0x' + '12'.repeat(32);
  expect(await reader.budgetLeft(id, 0)).toBe(120n);
  expect(await reader.budgetUsed(id, 0)).toBe(30n);
  expect(await reader.nonceWord(id, 1n, 0n)).toBe(7n);
  await reader.verifyCanonical();
  const stats = cumulative.snapshot().cumulative.consumers;
  expect(stats.eth_call?.['queryInferenceSettlement.budgetLeft']).toBe(1);
  expect(stats.eth_getBlockByNumber?.['queryInferenceSettlement.verifyCanonical']).toBe(1);
  if (look === 'numbered') {
    send.mockResolvedValueOnce(tip).mockResolvedValueOnce(abis[1]!.encodeFunctionResult('budgetLeft', [120n]))
      .mockResolvedValueOnce(null);
    await expect(reader.budgetLeft(id, 0)).rejects.toThrow('Settlement block changed');
  } else {
    routedHash = '0x' + 'dd'.repeat(32);
    // It read by hash before: what it says now explains nothing, and it counts as having failed.
    await expect(reader.budgetLeft(id, 0)).rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED', cause: { message: 'orphaned' } });
    routedHash = tip.hash;
  }
  canonical = { number: tip.number, hash: '0x' + 'cd'.repeat(32) };
  // The read itself says so, whatever the endpoint's own words were.
  await expect(reader.nonceWord(id, 1n, 0n)).rejects.toBeInstanceOf(SettlementForked);
  await expect(reader.verifyCanonical()).rejects.toThrow('Settlement block changed');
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
  ['newest', 'takes no hash', { info: { error: { code: -32602 } } }],
  ['newest', 'does not have the block yet', callError(-32001, `block not found: canonical hash ${'0x' + 'ab'.repeat(32)}`)],
  ['newest', 'does not have its header yet', callError(-32000, 'header not found')],
  ['older', 'does not have its header yet', callError(-32000, 'header not found')],
  ['numbered', 'does not have the block yet', new Error('not asked for')],
  ['numbered', 'has the block, and cannot read there yet', callError(-32000, 'header not found'), true],
] as const)('uses the production adapter and has the %s look read at the next endpoint where one %s', async (look, _what, refusal, hasBlock: boolean = false) => {
  const hubAddress = '0x' + '11'.repeat(20);
  const settlement = '0x' + '22'.repeat(20);
  const storage = '0x' + '33'.repeat(20);
  const id = '0x' + '44'.repeat(32);
  const tip = { number: 100, hash: '0x' + 'ab'.repeat(32) };
  let reorg = false;
  const primary = { getBlock: lookingAt(look, tip), send: vi.fn(async (method: string) => {
    if (reorg && method === 'eth_getBlockByNumber') return { ...tip, hash: '0x' + 'ee'.repeat(32) };
    if (method === 'eth_getBlockByNumber') return hasBlock ? tip : null;
    throw refusal;
  }) };
  let healthy = true;
  const methods: string[] = [];
  const backup = { getBlock: primary.getBlock, send: vi.fn(async (method, [tx, tag]) => {
    if (method === 'eth_getBlockByNumber') return healthy ? tip : { ...tip, hash: '0x' + 'cd'.repeat(32) };
    if (!healthy) throw refusal;
    expect(tag).toEqual(look === 'numbered' ? '0x64' : { blockHash: tip.hash, requireCanonical: true });
    const abi = new Interface(loadAbi(tx.to === hubAddress ? 'Hub' :
      tx.to === settlement ? 'QueryInferenceSettlement' : 'QueryInferenceStorage'));
    const fn = abi.parseTransaction(tx)!.name;
    methods.push(fn);
    return abi.encodeFunctionResult(fn, [fn === 'getContractAddress' ? settlement :
      fn === 'queryInferenceStorage' ? storage : fn === 'budgetLeft' ? 120n : 7n]);
  }) };
  const view = await adapterOver(hubAddress, primary, backup).settlementSnapshot(look);
  expect(await view.budgetLeft(id, 0)).toBe(120n);
  expect(await view.nonceWord(id, 1n, 0n)).toBe(7n);
  await view.verifyCanonical();
  expect(methods).toEqual(['getContractAddress', 'queryInferenceStorage', 'budgetLeft', 'nonceWord']);
  expect(primary.send).toHaveBeenCalledWith(look === 'numbered' && !hasBlock ? 'eth_getBlockByNumber' : 'eth_call', expect.any(Array));
  reorg = true;
  const before = backup.send.mock.calls.length;
  await expect(view.verifyCanonical()).rejects.toThrow('Settlement block changed');
  if (look === 'numbered') await expect(view.budgetLeft(id, 0)).rejects.toThrow('Settlement block changed');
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
  const [NEWEST, OLDER] = [100, 100 - BLOCKS_BACK];
  const hashes = Array.from({ length: NEWEST + 1 }, (_, height) => hashOf(`block ${height}`));
  /** What an endpoint shows at the height of a block: that block, another one, or none. */
  type Shows = 'it' | 'another' | 'none' | Error;
  const lacksState = (): never => { throw callError(-32000, 'header not found'); };
  const reverts = (): never => { throw callError(3, 'execution reverted'); };
  /** An endpoint that shows this. A call at a block does what `fails` does there, or is answered. A budget has the block's height left. */
  function endpoint(shows: Shows, fails?: (height: number) => string | void) {
    const state = { shows, fails };
    const send = vi.fn(async (method: string, [what, tag]: [unknown, string | { blockHash: string }]) => {
      if (method === 'eth_getBlockByNumber') {
        if (state.shows instanceof Error) throw state.shows;
        return { it: { hash: hashes[Number(what)] }, another: { hash: hashOf('a fork') }, none: null }[state.shows];
      }
      const height = typeof tag === 'string' ? Number(tag) : hashes.indexOf(tag.blockHash);
      const answer = state.fails?.(height);
      if (answer) return answer;
      const tx = what as { to: string; data: string };
      const abi = new Interface(loadAbi(tx.to === hubAddress ? 'Hub' : 'QueryInferenceSettlement'));
      const fn = abi.parseTransaction(tx)!.name;
      return abi.encodeFunctionResult(fn, [fn === 'getContractAddress' ? settlement : fn === 'queryInferenceStorage' ? storage : BigInt(height)]);
    });
    const getBlock = async (which: string | number) => ({ number: which === 'latest' ? NEWEST : Number(which), hash: hashes[which === 'latest' ? NEWEST : Number(which)]! });
    return Object.assign(state, { getBlock, send });
  }
  /** It fails a call at the newest block only. */
  const atNewest = (fails: () => never) => (height: number) => { if (height === NEWEST) fails(); };

  /** What a read of the budget ends with over these endpoints, and the looks it took. */
  async function look(...endpoints: Array<ReturnType<typeof endpoint>>) {
    const adapter = adapterOver(hubAddress, ...endpoints);
    const opened = vi.spyOn(adapter, 'settlementSnapshot');
    const ended = await readAtSettlement(adapter, async ({ evidence, reader }) => [evidence, await reader.budgetLeft(id, 0)]).catch((error: unknown) => error);
    // Each call names its block. At whatever block an endpoint is at, nothing would tell which calls the balance has.
    const calls = endpoints.flatMap(({ send }) => send.mock.calls).filter(([method]) => method === 'eth_call');
    for (const [, [, tag]] of calls) expect(typeof tag === 'string' ? tag : tag.blockHash).toMatch(/^0x[0-9a-f]+$/);
    return { ended, looks: opened.mock.calls.flat() };
  }
  /** What a read ends with where no endpoint could make it: a client tries that again. */
  const exhausted = expect.objectContaining({ code: 'RPC_ENDPOINTS_EXHAUSTED' });

  it.each([
    ['all have it', ['it', 'it']], ['the last has it', ['none', 'it']], ['the first has it', ['it', 'none']],
  ] as const)('has the call read further back once no other can read there either, as that says nothing of a change, where %s', async (_what, all) => {
    expect(await look(...all.map((shows) => endpoint(shows, atNewest(lacksState))))).toEqual({ ended: ['anchored', BigInt(OLDER)], looks: ['newest', 'older'] });
    expect(await look(...all.map((shows) => endpoint(shows, lacksState)))).toEqual({ ended: exhausted, looks: ['newest', 'older'] });
  });

  it('has the call read at the first block where the chain is not as long', async () => {
    const [longer, shorter] = [BLOCKS_BACK + 1, BLOCKS_BACK - 1].map((newest) => {
      const only = endpoint('it', (height) => { if (height === newest) lacksState(); });
      const blocks = only.getBlock;
      return Object.assign(only, { getBlock: (which: string | number) => blocks(which === 'latest' ? newest : which) });
    });
    expect((await look(longer!)).ended).toEqual(['anchored', 1n]);
    expect((await look(shorter!)).ended).toEqual(['anchored', 0n]);
  });

  it.each([
    ['replaced', 'another', lacksState], ['gone', 'none', lacksState], ['replaced', 'another', reverts], ['gone', 'none', reverts],
  ] as const)('has a call by number refused where the block is %s by then', async (_what, shows, fails) => {
    const only = endpoint('it');
    const view = await adapterOver(hubAddress, only).settlementSnapshot('numbered');
    expect(await view.budgetLeft(id, 0)).toBe(BigInt(OLDER));
    only.fails = () => {
      only.shows = shows;
      return fails();
    };
    await expect(view.budgetLeft(id, 0)).rejects.toThrow(SettlementChanged);
  });

  const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  const invalid = callError(-32602, 'invalid argument 1');
  const odd = callError(-32000, 'Invalid input');
  const noState = callError(-32000, 'missing trie node');
  /** An endpoint that refuses each kind of reference so, and reads by one that it does not refuse. */
  const refusing = (byHash: Error, byNumber?: Error) => {
    const only = endpoint('it');
    const answers = only.send.getMockImplementation()!;
    only.send.mockImplementation(async (method, params) => {
      const refusal = method === 'eth_call' && (typeof params[1] === 'string' ? byNumber : byHash);
      if (refusal) throw refusal;
      return answers(method, params);
    });
    return only;
  };

  const [newest, noBlock] = [hashes[NEWEST]!, callError(-32000, 'header not found')];
  it.each<[string, Error, UnreadableReason]>([
    ['geth, for one it does not know', callError(-32000, 'header for hash not found'), 'behind'],
    ['geth, for one it has yet to take up', callError(-32000, 'hash is not currently canonical'), 'behind'],
    ['Erigon', callError(-32000, `block ${newest.slice(2)} not found`), 'behind'],
    ['Nethermind', callError(-32000, `${newest} could not be found`), 'behind'],
    ['Reth', callError(-32001, `block not found: canonical hash ${newest}`), 'behind'],
    ['Besu', callError(-32000, 'Block not found'), 'behind'],
    ['one that keeps no state for the block', noState, 'unknown'],
    ['one that says nothing of it', odd, 'unknown'],
    ['one that takes no hash', invalid, 'unsupported'],
  ])('tells why it has no answer there, in the words of %s', async (_whose, refusal, reason) => {
    // Its header is there: that is from another node at its address, which has the block.
    for (const at of ['newest', 'older'] as const) {
      await expect(adapterOver(hubAddress, refusing(refusal, noBlock)).settlementSnapshot(at)).rejects.toMatchObject({ reason });
    }
  });

  const down = () => endpoint(reset, () => { throw reset; });
  it.each<[string, Array<ReturnType<typeof endpoint>>, SettlementLook[]]>([
    ['at once where it says that it takes no hash', [refusing(invalid)], ['newest', 'numbered']],
    ['at once where another one refuses a hash in words of its own', [refusing(odd), refusing(invalid)], ['newest', 'numbered']],
    ['at once where another one takes a hash, and is behind', [refusing(invalid), endpoint('it', lacksState)], ['newest', 'numbered']],
    ['once it was asked by hash twice, where it refuses one in words of its own', [refusing(odd)], ['newest', 'older', 'numbered']],
    ['once it was asked by hash twice, where it keeps no state for one', [refusing(noState)], ['newest', 'older', 'numbered']],
    ['once both were asked by hash twice, where one that may take a hash is down', [down(), refusing(invalid)], ['newest', 'older', 'numbered']],
    ['once both were asked by hash twice, where one is down, and the other refuses one in words of its own', [down(), refusing(odd)], ['newest', 'older', 'numbered']],
    ['once both were asked by hash twice, where one does not answer whether it is behind', [refusing(invalid), refusing(noBlock, reset)], ['newest', 'older', 'numbered']],
  ])('is read by number, as far back, %s', async (_when, endpoints, looks) => {
    expect(await look(...endpoints)).toEqual({ ended: ['rechecked', BigInt(OLDER)], looks });
  });

  it.each<[string, Array<ReturnType<typeof endpoint>>, unknown, SettlementLook[]]>([
    ['another block is at its height, though the endpoint before takes no hash', [refusing(invalid), endpoint('another', lacksState)], expect.any(SettlementForked), ['newest']],
    ['the contract reverts, though the endpoint before takes no hash', [refusing(invalid), endpoint('it', reverts)], expect.objectContaining({ code: 'CALL_EXCEPTION' }), ['newest']],
    // It may not have been there yet, or not have had what it is asked for.
    ['the contract reverts further back only', [endpoint('it', (height) => (height === NEWEST ? lacksState() : reverts()))], exhausted, ['newest', 'older']],
    ['the contract is not there further back', [endpoint('it', (height) => (height === NEWEST ? lacksState() : '0x'))], exhausted, ['newest', 'older']],
    ['the contract reverts further back, by number', [refusing(invalid, callError(3, 'execution reverted'))], exhausted, ['newest', 'numbered']],
    ['the endpoint takes neither a hash nor a number', [refusing(invalid, invalid)], exhausted, ['newest', 'numbered']],
    ['the endpoint takes no hash, and keeps no state for the number', [refusing(invalid, noState)], exhausted, ['newest', 'numbered']],
    ['the endpoint takes no hash, and refuses a number in words of its own', [refusing(invalid, odd)], exhausted, ['newest', 'numbered']],
    ['one that says it has no such block does not answer by number either', [refusing(noBlock, reset)], exhausted, ['newest', 'older']],
    ['one that says it has no such block has another by its number, whatever its header', [refusing(noBlock)], expect.any(SettlementChanged), ['newest', 'older']],
    ['one is down, and the other refuses a number in words of its own', [down(), refusing(invalid, odd)], exhausted, ['newest', 'older', 'numbered']],
    ['no endpoint gives a block', [Object.assign(endpoint('it'), { getBlock: async () => null as never })], exhausted, ['newest', 'older', 'numbered']],
  ])('has no balance read where %s', async (_when, endpoints, ended, looks) => {
    expect(await look(...endpoints)).toEqual({ ended, looks });
  });

  const notCanonical = callError(-32000, 'hash is not currently canonical');
  const inTheWordsOfNethermind = callError(-32000, `${hashes[NEWEST]} block is not canonical`);
  it.each([
    ['has yet to take the block up', notCanonical, 'none', 1],
    ['does not know the block yet', callError(-32000, 'header for hash not found'), 'none', 1],
    ['has the block, and cannot read there yet', callError(-32000, 'header not found'), 'it', 1],
    // The header is from another node at its address, then: this one has no block there by number either.
    ['says the block is not canonical, and shows it all the same', notCanonical, 'it', 1],
    ['says the block is not canonical, and shows it all the same, in the words of Nethermind', inTheWordsOfNethermind, 'it', 1],
    ['did not answer', reset, 'another', 0],
    ['takes no hash', invalid, 'another', 0],
  ] as const)('has the next one read by hash where it %s', async (_what, refusal, shows, asked) => {
    const [first, second] = [endpoint('it'), endpoint('it')];
    const view = await adapterOver(hubAddress, first, second).settlementSnapshot('newest');
    first.send.mockClear();
    Object.assign(first, { shows, fails: () => { throw refusal; } });
    expect(await view.budgetLeft(id, 0)).toBe(BigInt(NEWEST));
    // Its header is asked for only where it answered, and may have replaced the block.
    expect(first.send.mock.calls.filter(([method]) => method === 'eth_getBlockByNumber')).toHaveLength(asked);
    expect(second.send).toHaveBeenCalledOnce();
  });

  it.each([
    ['shows another block', notCanonical, 'another'],
    ['shows another block, whatever its code', callError(-32602, 'hash is not currently canonical'), 'another'],
    ['does not say what it has there', notCanonical, reset],
    ['does not say what it has there, in the words of Nethermind', inTheWordsOfNethermind, reset],
  ] as const)('ends a read by hash where it says the block is not canonical, and %s', async (_what, refusal, shows) => {
    const [first, second] = [endpoint('it'), endpoint('it')];
    const view = await adapterOver(hubAddress, first, second).settlementSnapshot('newest');
    Object.assign(first, { shows, fails: () => { throw refusal; } });
    await expect(view.budgetLeft(id, 0)).rejects.toThrow(SettlementForked);
    expect(second.send).not.toHaveBeenCalled();
  });

  it.each((['newest', 'older', 'numbered'] as const).flatMap((at) => [[at, 'it'] as const, [at, reset] as const]))('has no other asked for a call that reverts in the %s look', async (at, shows) => {
    const [first, second] = [endpoint('it'), endpoint('it')];
    const view = await adapterOver(hubAddress, first, second).settlementSnapshot(at);
    const reverted = callError(3, 'execution reverted');
    first.fails = () => {
      first.shows = shows;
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
  // Where the look after the first is at. Both have these.
  const SHARED = [82, 83, 84, 85].map((number) => block(number, 10n));
  // A top-up is in the block replaced, and not in the one that took its place.
  const [BEFORE, TOPPED_UP, AFTER] = [block(99, 20n), block(100, 120n), block(101, 120n)];
  const [REPLACING, NEXT] = [block(100, 20n, ' of a fork'), block(101, 20n, ' of a fork')];
  const reset = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });

  /** Another node at an endpoint's address: the end of its chain, and what the calls that come to it ask for. */
  interface Other { chain: Block[]; calls: readonly string[] }
  /** An endpoint whose chain ends with these blocks. It refuses a call at any other. */
  function endpoint(refusal: Error, ...chain: Block[]) {
    const state: { chain: Block[]; other?: Other } = { chain };
    const at = (tag: string | { blockHash: string }, blocks = state.chain) =>
      [...SHARED, ...blocks].find(({ number, hash }) => (typeof tag === 'string' ? number === Number(tag) : hash === tag.blockHash));
    const send = vi.fn(async (method: string, [what, tag]: [never, string | { blockHash: string }]) => {
      if (method === 'eth_getBlockByNumber') return at(what) ?? null;
      const { to } = what as { to: string };
      const abi = new Interface(loadAbi(to === hubAddress ? 'Hub' : to === settlement ? 'QueryInferenceSettlement' : 'QueryInferenceStorage'));
      const fn = abi.parseTransaction(what)!.name;
      const found = at(tag, state.other?.calls.includes(fn) ? state.other.chain : state.chain);
      if (!found) throw refusal;
      return abi.encodeFunctionResult(fn, [fn === 'getContractAddress' ? settlement : fn === 'queryInferenceStorage' ? storage : fn === 'budgetLeft' ? found.left : 7n]);
    });
    return Object.assign(state, { getBlock: async (which: string | number) => (which === 'latest' ? state.chain.at(-1)! : at(String(which))!), send });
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

    it.each(Object.entries(refusals))('never has the other block count, though its own is confirmed, but one that both have, in the words of %s', async (_client, refusal) => {
      const balance = look(refusal, [BEFORE, TOPPED_UP], ['budgetLeft']);
      expect(await balance.ask()).toBe(10n);
      expect(balance.seen).toEqual(['anchored', 'anchored']);
    });

    it.each(Object.entries(refusals))('has the balance read at a block that both have, where the ledger is not found at its own, in the words of %s', async (_client, refusal) => {
      for (const calls of [['getContractAddress'], ['queryInferenceStorage'], ['getContractAddress', 'queryInferenceStorage', 'budgetLeft']]) {
        const { ask, seen } = look(refusal, [BEFORE, TOPPED_UP], calls);
        expect(await ask()).toBe(10n);
        expect(seen).toEqual(['anchored']);
      }
    });

    it('has the balance read by number at a block that both have, where they take no hash', async () => {
      const { mixed, ask, seen } = look(refusals.geth, [BEFORE, TOPPED_UP], ['budgetLeft']);
      const answers = mixed.send.getMockImplementation()!;
      mixed.send.mockImplementation(async (method, params) => {
        if (method === 'eth_call' && typeof params[1] !== 'string') throw callError(-32602, 'invalid argument 1');
        return answers(method, params);
      });
      expect(await ask()).toBe(10n);
      expect(seen).toEqual(['rechecked']);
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
    ])('is read further back where the other stays behind and %s', async (_what, refusal) => {
      const { ask, seen } = look(refusal, [BEFORE], ['budgetLeft']);
      expect(await ask()).toBe(10n);
      expect(seen).toEqual(['anchored', 'anchored']);
    });
  });
});

/** A view that reads as it should, but for what `over` says. */
const viewOf = (over: Partial<SettlementView> = {}): SettlementView => ({
  budgetLeft: async () => 120n, budgetUsed: async () => 30n, nonceWord: async () => 7n, verifyCanonical: async () => {}, ...over,
});

/** A chain that opens these views, one for each look, and what an observer that reads a budget and a nonce word saw. */
function chainWith(looks: Array<() => Promise<SettlementView>>) {
  const settlementSnapshot = vi.fn((_look?: SettlementLook) => looks[settlementSnapshot.mock.calls.length - 1]!());
  const chain: SettlementSource = { settlementSnapshot };
  const seen: string[] = [];
  const observe = async ({ evidence, reader }: SettlementRead) => {
    seen.push(evidence);
    await reader.nonceWord('0x', 1n, 0n);
    await reader.budgetUsed('0x', 0);
    return reader.budgetLeft('0x', 0);
  };
  return { chain, seen, observe, looks: () => settlementSnapshot.mock.calls.flat() };
}

/** Why no endpoint reads at a block: all are behind, one takes no such reference, or neither can be told. */
const [behind, takesNone, untold] = (['behind', 'unsupported', 'unknown'] as const).map((reason) => new SettlementUnreadable('no endpoint reads there', reason));
const [down, downAgain] = [1, 2].map(() => new ChainRpcTransportError('RPC_TIMEOUT', 'no answer'));
const [changed, changedAgain] = [1, 2].map(() => new SettlementChanged('another block by now'));
const [forked, reverted, own] = [new SettlementForked('two blocks'), callError(3, 'execution reverted'), new Error("the observer's own")];

describe.each(['opening', 'nonceWord', 'budgetUsed', 'budgetLeft', 'verifyCanonical'] as const)('a read that fails at %s', (at) => {
  /** What the look fails with that is made as each of these, what is thrown at the end, or which evidence the read has. */
  it.each<[string, [SettlementLook, Error][], 'anchored' | 'rechecked' | 'exhausted' | Error]>([
    ['the block changed', [['newest', changed]], 'anchored'],
    ['the endpoints failed', [['newest', down]], 'anchored'],
    ['all are behind', [['newest', behind]], 'anchored'],
    ['none can be told to take a hash', [['newest', untold]], 'anchored'],
    ['one takes no hash', [['newest', takesNone]], 'rechecked'],
    ['all are behind, and then none can be told to take a hash', [['newest', behind], ['older', untold]], 'rechecked'],
    ['all are behind, and then one takes no hash', [['newest', behind], ['older', takesNone]], 'rechecked'],
    ['none can be told to take a hash, twice', [['newest', untold], ['older', untold]], 'rechecked'],
    ['the block changed, and then one takes no hash', [['newest', changed], ['older', takesNone]], 'rechecked'],
    ['an endpoint shows a fork', [['newest', forked]], forked],
    ['the contract reverts', [['newest', reverted]], reverted],
    ['the observer fails', [['newest', own]], own],
    ['the block changed, twice', [['newest', changed], ['older', changedAgain]], changedAgain],
    ['the endpoints failed, twice', [['newest', down], ['older', downAgain]], downAgain],
    ['the block changed, and then the endpoints failed', [['newest', changed], ['older', down]], down],
    // What failed, a later read may do: that is what is told, not that none reads there.
    ['the block changed, and then all are behind', [['newest', changed], ['older', behind]], changed],
    ['the endpoints failed, and then all are behind', [['newest', down], ['older', behind]], down],
    ['all are behind, and then the endpoints failed', [['newest', behind], ['older', down]], down],
    ['all are behind, twice', [['newest', behind], ['older', behind]], 'exhausted'],
    ['none can be told to take a hash, and then all are behind', [['newest', untold], ['older', behind]], 'exhausted'],
    ['all are behind, and then the contract reverts', [['newest', behind], ['older', reverted]], 'exhausted'],
    ['the endpoints failed, and then the contract reverts', [['newest', down], ['older', reverted]], down],
    ['the block changed, and then an endpoint shows a fork', [['newest', changed], ['older', forked]], forked],
    ['all are behind, and then the observer fails', [['newest', behind], ['older', own]], own],
    ['one takes no hash, and then the block changed', [['newest', takesNone], ['numbered', changed]], changed],
    ['one takes no hash, and then the endpoints failed', [['newest', takesNone], ['numbered', down]], down],
    ['one takes no hash, and then none can be told to take a number', [['newest', takesNone], ['numbered', untold]], 'exhausted'],
    ['one takes neither a hash nor a number', [['newest', takesNone], ['numbered', takesNone]], 'exhausted'],
    ['one takes no hash, and then all are behind', [['newest', takesNone], ['numbered', behind]], 'exhausted'],
    ['one takes no hash, and then the contract reverts', [['newest', takesNone], ['numbered', reverted]], 'exhausted'],
    ['one takes no hash, and then an endpoint shows a fork', [['newest', takesNone], ['numbered', forked]], forked],
    ['one takes no hash, and then the observer fails', [['newest', takesNone], ['numbered', own]], own],
    ['the endpoints failed, and none can be told to take anything', [['newest', down], ['older', untold], ['numbered', untold]], down],
    ['none can be told to take anything', [['newest', untold], ['older', untold], ['numbered', untold]], 'exhausted'],
  ])('as %s', async (_what, failing, ends) => {
    const views = failing.map(([, failure]) => async () => {
      const fails = async () => { throw failure; };
      return at === 'opening' ? fails() : viewOf({ [at]: fails });
    });
    const { chain, seen, observe, looks } = chainWith([...views, async () => viewOf()]);
    const result = readAtSettlement(chain, observe);
    if (ends instanceof Error) await expect(result).rejects.toBe(ends);
    else if (ends === 'exhausted') await expect(result).rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED', cause: failing.at(-1)![1] });
    else expect(await result).toBe(120n);
    const read = ends === 'rechecked' ? ['numbered'] : ends === 'anchored' ? ['older'] : [];
    expect(looks()).toEqual([...failing.map(([look]) => look), ...read]);
    if (read.length) expect(seen.at(-1)).toBe(ends);
  });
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
      await Promise.all([0n, 1n].map((word) => reader.nonceWord('0x', 1n, word))).catch(() => {});
      return reader.budgetLeft('0x', 0);
    };
    const [once, twice] = [chainWith([goes, async () => viewOf({ budgetLeft: async () => 110n })]), chainWith([goes, goes])];
    expect(await readAtSettlement(once.chain, observe)).toBe(110n);
    await expect(readAtSettlement(twice.chain, observe)).rejects.toBe(changed);
    for (const { looks } of [once, twice]) expect(looks()).toEqual(['newest', 'older']);
  });

  it.each([
    ['first', { budgetLeft: changes, budgetUsed: last(fails) }],
    ['last', { budgetLeft: fails, budgetUsed: last(changes) }],
    ['last, by what is left', { budgetLeft: last(changes), budgetUsed: fails }],
  ])('is what the look ends with, not the other, where it is found %s', async (_when, over) => {
    const { chain, looks } = chainWith([async () => { throw takesNone; }, async () => viewOf(over)]);
    await expect(readAtSettlement(chain, ({ reader }) => Promise.all([reader.budgetLeft('0x', 0), reader.budgetUsed('0x', 0)]))).rejects.toBe(changed);
    expect(looks()).toEqual(['newest', 'numbered']);
  });
});

it('waits for the reads that others led to, though their observer has failed by then, as one may find that the block changed', async () => {
  const anchor = { number: 3, hash: '0x03', storage: '0x33' };
  const follows = vi.fn<() => Promise<boolean>>(last(changes)).mockImplementationOnce(last(async () => false));
  const { chain, looks } = chainWith([async () => viewOf({ budgetLeft: async () => { throw reverted; }, ancestry: { anchor, follows } }), async () => viewOf()]);
  // As a gateway does, which looks from one earlier block to the next.
  const observe = ({ reader }: SettlementRead) => Promise.all([reader.budgetLeft('0x', 0), (async () => {
    for (const number of [2, 1]) await reader.ancestry?.follows({ ...anchor, number });
  })()]);
  expect(await readAtSettlement(chain, observe)).toEqual([120n, undefined]);
  expect(follows).toHaveBeenCalledTimes(2);
  expect(looks()).toEqual(['newest', 'older']);
});

it("ends with an observer's own error, which selects no other read", async () => {
  const { chain, looks } = chainWith([async () => viewOf()]);
  const wrong = new TypeError('cannot read what the view answered');
  const observe = vi.fn(async ({ reader }: SettlementRead) => {
    await reader.budgetLeft('0x', 0);
    throw wrong;
  });
  await expect(readAtSettlement(chain, observe)).rejects.toBe(wrong);
  expect(observe).toHaveBeenCalledOnce();
  expect(looks()).toEqual(['newest']);
});

it('gives its observer the block it reads at and what is behind it, where the view has them, and is made again where that cannot be told', async () => {
  const anchor = { number: 2, hash: '0x02', storage: '0x33' };
  const earlier = { number: 1, hash: '0x01', storage: '0x33' };
  const observe = async ({ evidence, reader }: SettlementRead) => [evidence, reader.ancestry?.anchor, await reader.ancestry?.follows(earlier)];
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

describe.each(['newest', 'older', 'numbered'] as const)('the blocks behind that of the %s look', look => {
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
    return { getBlock: lookingAt(look, TIP), send, blocks };
  }
  /** The block that the production adapter reads at over these endpoints, and what is behind it. */
  async function open(...endpoints: Array<ReturnType<typeof endpoint>>) {
    const { ancestry } = await adapterOver(hubAddress, ...endpoints).settlementSnapshot(look);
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
