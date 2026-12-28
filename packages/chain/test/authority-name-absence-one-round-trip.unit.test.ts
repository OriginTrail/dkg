// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a name is still not registered, asked in one round trip. Real reader,
 * index and projection cache on a scripted chain whose head moves before every
 * read, as it does on a chain with several blocks a second.
 */

import { ethers, type JsonRpcProvider } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChainEventDecoderRegistry } from '../src/chain-index/chain-event-decoders.js';
import { chainIndexAuthorityAnchorHolds, resolveChainIndexAuthorityAnchor } from '../src/chain-index/chain-index-anchor.js';
import { createChainIndexAuthorityPageSource } from '../src/chain-index/chain-index-authority-page.js';
import type { ContextGraphAuthorityReadOptions } from '../src/chain-adapter.js';
import { ContextGraphAuthorityIndex } from '../src/context-graph-authority-index.js';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { createEvmContextGraphAuthorityIndexRevisionReaderV1 } from '../src/evm-context-graph-authority-index-reader.js';
import { MemoryChainEventLogStore } from './helpers/chain-event-log.js';
import { MemoryAuthorityIndexStore } from './helpers/context-graph-authority-index.js';

const STORAGE = `0x${'cd'.repeat(20)}`;
const SCOPE = `evm:31337:0xhub:${STORAGE}`;
const OWNER = ethers.getAddress(`0x${'11'.repeat(20)}`);
const DEPLOY_BLOCK = 10;
const TICK_MS = 6_000;
const abi = new ethers.Interface(loadAbi('ContextGraphStorage'));
const name = (text: string): string => ethers.keccak256(ethers.toUtf8Bytes(text));
const WANTED = name('wanted');
const FAR = 1_000_000;

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

interface Graph { readonly block: number; readonly id: number; readonly nameHash: string }

function open({ log = false, graphs = [1, 2] }: { log?: boolean; graphs?: readonly number[] } = {}) {
  const chain = {
    head: 5_000,
    /** Blocks from this one on have other hashes. */
    forkFrom: FAR, fork: 0,
    graphs: graphs.map((id): Graph => ({ block: 20 + id, id, nameHash: name(`graph-${id}`) })),
    /** What the counter says instead of the newest number. */
    counter: undefined as undefined | (() => unknown),
    anchorBlock: undefined as undefined | (() => Promise<null>),
    eventsVisibleTo: FAR,
    reads: [] as string[], inFlight: 0, mostInFlight: 0,
  };
  const hash = (block: number): string => (
    `0x${(block >= chain.forkFrom ? chain.fork : 0).toString(16)}${block.toString(16).padStart(63, '0')}`);
  const row = (graph: Graph) => ({
    blockNumber: graph.block, blockHash: hash(graph.block), transactionHash: hash(0xaa), address: STORAGE, index: 0,
    ...abi.encodeEventLog('ContextGraphCreated', [
      BigInt(graph.id), OWNER, graph.nameHash, [OWNER], `0x${'44'.repeat(32)}`, 1, 0, OWNER, 7n,
    ]),
  });
  const request = async <T>(what: string, answer: () => T | Promise<T>): Promise<T> => {
    chain.reads.push(what);
    chain.inFlight += 1;
    chain.mostInFlight = Math.max(chain.mostInFlight, chain.inFlight);
    await new Promise((resolve) => { setTimeout(resolve, 2); });
    try { return await answer(); } finally { chain.inFlight -= 1; }
  };
  const provider = {
    getBlock: (tag: number | 'latest') => request(tag === 'latest' ? 'head' : 'block', () => {
      if (tag !== 'latest' && chain.anchorBlock !== undefined) return chain.anchorBlock();
      const number = tag === 'latest' ? chain.head : tag;
      return { number, hash: hash(number), timestamp: Math.floor(Date.now() / 1_000) };
    }),
    getLogs: ({ fromBlock, toBlock }: { fromBlock: number; toBlock: number }) => request('logs', () => chain.graphs
      .filter(({ block }) => block >= fromBlock && block <= Math.min(toBlock, chain.eventsVisibleTo)).map(row)),
    getNetwork: async () => ({ chainId: 31337n }),
    call: () => request('counter', async () => ethers.toBeHex(
      await (chain.counter?.() ?? Math.max(0, ...chain.graphs.map(({ id }) => id))) as number, 32)),
  } as unknown as JsonRpcProvider;

  const store = new MemoryChainEventLogStore();
  let revision = 0;
  /** One pass of the node's own index of the chain. */
  const tick = () => {
    store.seed(SCOPE, {
      cursor: {
        revision: revision += 1, lineage: hash(1), deploymentBlockNumber: DEPLOY_BLOCK,
        settledBlockNumber: chain.head - 50, settledBlockHash: hash(chain.head - 50), topicSetVersion: 'v1',
        head: { number: chain.head, hash: hash(chain.head), timestampSeconds: Math.floor(Date.now() / 1_000), fetchedAtMs: Date.now() },
      },
      coverage: [{
        family: 'context-graph-authority', address: STORAGE, floorBlock: DEPLOY_BLOCK,
        coveredFromBlock: DEPLOY_BLOCK, coveredThroughBlock: chain.head,
      }],
    }, chain.graphs.map((graph) => ({ ...row(graph), logIndex: 0, settled: true })));
  };
  const ages = () => ({ nowMs: Date.now(), maxHeadAgeMs: 3 * TICK_MS, headTimestampToleranceMs: 300_000 });
  const source = {
    contractAddress: STORAGE,
    pageSource: createChainIndexAuthorityPageSource({
      scope: SCOPE, store, contractAddress: STORAGE,
      registry: new ChainEventDecoderRegistry().registerContextGraphAuthority(STORAGE, abi),
      readBlockHash: async (block) => hash(block),
    }),
    resolveAnchor: async (input: { deploymentBlockNumber: number; finalityConfirmations: number }) =>
      resolveChainIndexAuthorityAnchor({ ...input, ...ages(), state: await store.load(SCOPE), contractAddress: STORAGE }),
    anchorHolds: (anchor: Parameters<typeof chainIndexAuthorityAnchorHolds>[1]) =>
      chainIndexAuthorityAnchorHolds(() => store.load(SCOPE), anchor, ages()),
  };
  if (log) tick();
  const reader = createEvmContextGraphAuthorityIndexRevisionReaderV1({
    index: new ContextGraphAuthorityIndex(new MemoryAuthorityIndexStore(), undefined, { tickMs: TICK_MS }),
    deploymentId: 'evm:31337:0xhub',
    initialize: async () => undefined,
    requireContextGraphStorage: () => new ethers.Contract(STORAGE, abi, provider),
    readTipProvider: (_label, read) => read(provider),
    resolveContractDeployBlock: async () => ({ blockNumber: DEPLOY_BLOCK, pinned: true }),
    pageSize: () => 10_000,
    finalityConfirmations: () => 1,
    ...(log ? { chainEventLogAuthority: () => source } : {}),
  });
  reader.snapshots.open();
  /** One live check after a new block: whether the name is registered, and what was read for the answer. */
  const check = async (options: ContextGraphAuthorityReadOptions = {}) => {
    chain.head += 1;
    chain.reads = [];
    chain.mostInFlight = 0;
    const found = await reader.resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes!([WANTED], options);
    return { registered: found.has(WANTED), reads: [...chain.reads].sort() };
  };
  const register = (id: number, nameHash = WANTED) => {
    chain.head += 1;
    chain.graphs.push({ block: chain.head, id, nameHash });
  };
  return { chain, reader, check, register, tick };
}

const ONE_ROUND_TRIP = ['block', 'counter'];

describe('a live check of a name that is not registered', () => {
  it('takes two requests in one round trip while no graph was added, each check anew', async () => {
    const { chain, check } = open();
    expect((await check()).registered).toBe(false);
    for (let again = 0; again < 5; again += 1) {
      expect(await check()).toEqual({ registered: false, reads: ONE_ROUND_TRIP });
      expect(chain.mostInFlight).toBe(2);
    }
  });

  it('is as short on a contract without any graph', async () => {
    const { check } = open({ graphs: [] });
    await check();
    expect(await check()).toEqual({ registered: false, reads: ONE_ROUND_TRIP });
  });

  it('is answered from the first pass of the node\'s own log, too', async () => {
    const { chain, check } = open({ log: true });
    expect(await check()).toEqual({ registered: false, reads: ONE_ROUND_TRIP });
    expect(chain.mostInFlight).toBe(2);
  });

  it('shares the two requests only between callers that ask at the same moment', async () => {
    const { chain, reader, check } = open();
    await check();
    chain.head += 1;
    chain.reads = [];
    const ask = () => reader.resolveFinalizedContextGraphIdsByNameHashes!([WANTED], {});
    await Promise.all(Array.from({ length: 10 }, ask));
    expect(chain.reads.length).toBeLessThanOrEqual(4);
    chain.reads = [];
    await ask();
    expect(chain.reads.sort()).toEqual(ONE_ROUND_TRIP);
  });

  for (const log of [false, true]) {
    describe(log ? 'with the node\'s own log' : 'without a log', () => {
      it('sees a name registered between two checks at once', async () => {
        const { check, register } = open({ log });
        expect((await check()).registered).toBe(false);
        expect((await check()).registered).toBe(false);
        register(3);
        expect((await check()).registered).toBe(true);
      });

      it('sees that a reorg gave the last number to this name', async () => {
        const { chain, check, register } = open({ log });
        register(3, name('first'));
        expect((await check()).registered).toBe(false);
        expect(await check()).toEqual({ registered: false, reads: ONE_ROUND_TRIP });
        const { block } = chain.graphs.pop()!;
        chain.graphs.push({ block, id: 3, nameHash: WANTED });
        Object.assign(chain, { forkFrom: block, fork: 1 });
        expect((await check()).registered).toBe(true);
      });

      it('goes on to the scan while the number is ahead of the events', async () => {
        const { chain, check, register } = open({ log });
        await check();
        chain.eventsVisibleTo = chain.head;
        register(3);
        const behind = await check();
        expect(behind.registered).toBe(false);
        expect(behind.reads).toEqual(expect.arrayContaining(['counter', 'head', 'logs']));
        chain.eventsVisibleTo = FAR;
        // Whatever the scan before kept, the number still disagrees with it.
        vi.advanceTimersByTime(TICK_MS);
        expect((await check()).reads).toEqual(expect.arrayContaining(['head', 'logs']));
      });
    });
  }

  it.each<[string, (chain: ReturnType<typeof open>['chain']) => void]>([
    ['a counter that fails', (chain) => { chain.counter = () => { throw new Error('refused'); }; }],
    ['a counter that times out', (chain) => { chain.counter = () => { throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' }); }; }],
    ['a higher number', (chain) => { chain.counter = () => 3; }],
    ['a lower number, from an endpoint that is behind', (chain) => { chain.counter = () => 1; }],
  ])('asks as before after %s', async (_what, disturb) => {
    const { chain, check } = open();
    await check();
    disturb(chain);
    const answer = await check();
    expect(answer.registered).toBe(false);
    expect(answer.reads).toEqual(expect.arrayContaining(['head', 'logs']));
  });

  it('asks as before when an endpoint does not know the block', async () => {
    const { chain, check } = open();
    await check();
    const { anchorBlock } = chain;
    let asked = 0;
    chain.anchorBlock = async () => { asked += 1; chain.anchorBlock = anchorBlock; return null; };
    const answer = await check();
    expect(asked).toBe(1);
    expect(answer.reads).toEqual(expect.arrayContaining(['head', 'logs']));
  });

  it('does not count on a projection that lacks a number', async () => {
    const { check } = open({ graphs: [1, 3] });
    await check();
    const { reads } = await check();
    expect(reads).not.toContain('counter');
    expect(reads).toEqual(expect.arrayContaining(['head', 'logs']));
  });

  it('ends with its caller', async () => {
    const { chain, check } = open();
    await check();
    const leaving = new AbortController();
    chain.counter = () => { leaving.abort(new Error('left')); return new Promise(() => {}); };
    await expect(check({ signal: leaving.signal })).rejects.toThrow('left');
  });

  it('leaves a bounded read without any request where it had none', async () => {
    const { check } = open({ log: true });
    await check({ freshness: 'bounded' });
    expect((await check({ freshness: 'bounded' })).reads).toEqual([]);
  });
});
