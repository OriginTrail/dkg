// SPDX-License-Identifier: Apache-2.0

/**
 * Positive `kaToContextGraph` bindings and known `getContextGraphKaAt`
 * ordinals, answered from the ONE log. Mutable counts and negative bindings
 * stay live because a new block may land after the tick's head observation.
 *
 * Each test below asks the same pair of questions: does the log answer WITHOUT
 * a call when a positive fact is durable, and does the call come back the
 * moment it cannot?
 */

import { ethers } from 'ethers';
import { describe, expect, it } from 'vitest';

import { ChainEventDecoderRegistry } from '../src/chain-index/chain-event-decoders.js';
import {
  createKnowledgeAssetReadModel,
  type KnowledgeAssetReadModel,
} from
  '../src/chain-index/knowledge-asset-read-model.js';
import type { ChainEventLogRow } from '../src/chain-index/chain-event-log.js';
import { EVMChainAdapter, type EVMAdapterConfig } from '../src/evm-adapter.js';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { MemoryChainEventLogStore } from './helpers/chain-event-log.js';

const DEPLOYER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const HUB_ADDRESS = '0x0000000000000000000000000000000000000001';
const SCOPE = 'evm:31337:0xhub';
const CG_STORAGE = `0x${'cd'.repeat(20)}`;
const ROTATED_CG_STORAGE = `0x${'ef'.repeat(20)}`;
const FLOOR = 10;
const SETTLED = 100;
const COVERED_THROUGH = 105;
const FETCHED_AT_MS = 1_700_000_000_000;

const hash = (seed: number): string => `0x${seed.toString(16).padStart(2, '0').repeat(32)}`;
const addr = (seed: number): string => `0x${seed.toString(16).padStart(2, '0').repeat(20)}`;
const cgInterface = new ethers.Interface(loadAbi('ContextGraphStorage'));

function row(name: string, args: readonly unknown[], blockNumber: number, logIndex = 0)
  : ChainEventLogRow {
  const encoded = cgInterface.encodeEventLog(cgInterface.getEvent(name)!, [...args]);
  return {
    blockNumber,
    blockHash: hash(blockNumber),
    logIndex,
    transactionHash: hash(0xaa),
    address: CG_STORAGE.toLowerCase(),
    topics: [...encoded.topics],
    data: encoded.data,
    settled: blockNumber <= SETTLED,
  };
}

const creation = (blockNumber: number, contextGraphId: bigint) => row(
  'ContextGraphCreated',
  [contextGraphId, addr(0x11), hash(0x22), [addr(0x11)], 7n, 1, 0, addr(0x44), 7n],
  blockNumber,
);
const registration = (blockNumber: number, contextGraphId: bigint, kaId: bigint, logIndex = 0) =>
  row('KnowledgeAssetRegisteredToContextGraph', [contextGraphId, kaId], blockNumber, logIndex);

function seeded(
  rows: readonly ChainEventLogRow[],
  coveredFromBlock = FLOOR,
  headNumber = COVERED_THROUGH,
  coveredThroughBlock = COVERED_THROUGH,
) {
  const store = new MemoryChainEventLogStore();
  store.seed(SCOPE, {
    cursor: {
      revision: 1,
      lineage: hash(0x01),
      deploymentBlockNumber: FLOOR,
      settledBlockNumber: SETTLED,
      settledBlockHash: hash(SETTLED),
      head: {
        number: headNumber,
        hash: hash(headNumber),
        timestampSeconds: 1_700_000_000,
        fetchedAtMs: FETCHED_AT_MS,
      },
      topicSetVersion: 'v1',
    },
    coverage: ['context-graph-ka', 'context-graph-authority'].map((family) => ({
      family,
      address: CG_STORAGE.toLowerCase(),
      coveredFromBlock,
      coveredThroughBlock,
      floorBlock: FLOOR,
    })),
  }, [...rows]);
  return store;
}

/**
 * One adapter with the log attached and its `eth_call` port counted.
 *
 * `readContractView` is the declared-view boundary all three methods use for
 * live fallback, so counting it distinguishes log answers from RPC reads.
 */
function makeAdapter(options: {
  store?: MemoryChainEventLogStore;
  attach?: boolean;
  now?: () => number;
  currentContextGraphStorageAddress?: string;
  knowledgeAssets?: KnowledgeAssetReadModel;
} = {}) {
  const adapter = new EVMChainAdapter({
    rpcUrl: 'http://127.0.0.1:59998',
    privateKey: DEPLOYER_PK,
    hubAddress: HUB_ADDRESS,
    chainId: 'evm:31337',
    staticNetwork: false,
    allowNoAdminSigner: true,
  } as EVMAdapterConfig);
  const calls: string[] = [];
  const live = new Map<string, bigint>();
  const internals = adapter as unknown as {
    init(): Promise<void>;
    requireContextGraphStorage(): unknown;
    readContractView(view: { label: string }, ...args: unknown[]): Promise<unknown>;
    attachChainEventLog(binding: unknown): void;
  };
  internals.init = async () => undefined;
  internals.requireContextGraphStorage = () => ({
    getAddress: async () => options.currentContextGraphStorageAddress ?? CG_STORAGE,
  });
  internals.readContractView = async ({ label }) => {
    calls.push(label);
    return live.get(label) ?? 0n;
  };
  if (options.attach !== false && options.store !== undefined) {
    internals.attachChainEventLog(Object.freeze({
      subscription: {},
      contextGraphStorageAddress: CG_STORAGE.toLowerCase(),
      knowledgeAssets: options.knowledgeAssets ?? createKnowledgeAssetReadModel({
        scope: SCOPE,
        store: options.store,
        registry: new ChainEventDecoderRegistry()
          .registerContextGraphAuthority(CG_STORAGE, cgInterface)
          .registerContextGraphKnowledgeAssets(CG_STORAGE, cgInterface),
        contextGraphStorageAddress: CG_STORAGE,
        maxHeadAgeMs: 18_000,
        now: options.now ?? (() => FETCHED_AT_MS),
      }),
    }));
  }
  return {
    adapter,
    calls,
    live,
    replaceKnowledgeAssets(knowledgeAssets: KnowledgeAssetReadModel) {
      internals.attachChainEventLog(Object.freeze({
        subscription: {},
        contextGraphStorageAddress: CG_STORAGE.toLowerCase(),
        knowledgeAssets,
      }));
    },
  };
}

/** The end of the `populated` list, as a caller that found it on chain passes it on. */
const LISTED = { count: 2n, lastKaId: 4343n, blockNumber: COVERED_THROUGH };

describe('knowledge-asset views over the one log', () => {
  const populated = () => seeded([
    creation(40, 7n),
    registration(50, 7n, 4242n),
    registration(60, 7n, 4343n, 1),
  ]);

  it('answers kaToContextGraph with NO eth_call', async () => {
    const { adapter, calls } = makeAdapter({ store: populated() });

    expect(await adapter.getKAContextGraphId(4242n)).toBe(7n);
    expect(calls).toEqual([]);
  });

  it('keeps the mutable count live but answers every ordinal of a list the caller compared locally', async () => {
    const { adapter, calls, live } = makeAdapter({ store: populated() });
    live.set('cgStorage.getContextGraphKaCount', 2n);
    const listed = (await adapter.getIndexedContextGraphKCCount(7n))!;
    expect(listed).toEqual({ count: 2n, lastKaId: 4343n, blockNumber: COVERED_THROUGH });

    expect(await adapter.getContextGraphKCCount(7n)).toBe(2n);
    expect(await adapter.getContextGraphKCAt(7n, 0n, listed)).toBe(4242n);
    expect(await adapter.getContextGraphKCAt(7n, 1n, listed)).toBe(4343n);
    expect(calls).toEqual(['cgStorage.getContextGraphKaCount']);
  });

  it('asks the chain for an ordinal when nobody compared the list, for the log can have missed one', async () => {
    const { adapter, calls, live } = makeAdapter({ store: populated() });
    live.set('cgStorage.getContextGraphKaAt', 4300n);
    expect(await adapter.getContextGraphKCAt(7n, 1n)).toBe(4300n);
    expect(calls).toEqual(['cgStorage.getContextGraphKaAt']);
  });

  it.each([
    ['ends with another asset', { count: 2n, lastKaId: 4300n }],
    ['is shorter', { count: 3n, lastKaId: 4343n }],
    ['had no asset', { count: 0n }],
  ])('asks the chain for an ordinal when the compared list %s', async (_name, listed) => {
    const { adapter, calls, live } = makeAdapter({ store: populated() });
    live.set('cgStorage.getContextGraphKaAt', 9001n);
    expect(await adapter.getContextGraphKCAt(7n, 0n, { ...listed, blockNumber: COVERED_THROUGH })).toBe(9001n);
    expect(calls).toEqual(['cgStorage.getContextGraphKaAt']);
  });

  it('goes on from the compared list when the log has walked further, and no further than that list', async () => {
    const { adapter, calls, live } = makeAdapter({ store: populated() });
    live.set('cgStorage.getContextGraphKaAt', 9001n);
    const listed = { count: 1n, lastKaId: 4242n, blockNumber: 55 };
    expect(await adapter.getContextGraphKCAt(7n, 0n, listed)).toBe(4242n);
    expect(calls).toEqual([]);
    expect(await adapter.getContextGraphKCAt(7n, 1n, listed)).toBe(9001n);
    expect(calls).toEqual(['cgStorage.getContextGraphKaAt']);
  });

  it('answers the count as of the last pass, and that pass\'s block, with NO eth_call', async () => {
    const { adapter, calls } = makeAdapter({
      // One settled registration and one in the unsettled tail; graph 8 has none.
      store: seeded([creation(40, 7n), creation(41, 8n),
        registration(50, 7n, 4242n), registration(SETTLED + 3, 7n, 4343n)]),
    });

    expect(await adapter.getIndexedContextGraphKCCount(7n))
      .toEqual({ count: 2n, lastKaId: 4343n, blockNumber: COVERED_THROUGH });
    expect(await adapter.getIndexedContextGraphKCCount(8n))
      .toEqual({ count: 0n, blockNumber: COVERED_THROUGH });
    expect(calls).toEqual([]);
  });

  it.each([
    ['the backfill has not reached the graph creation',
      () => makeAdapter({ store: seeded([registration(50, 7n, 4242n)], 45) })],
    ['the tick is catching up', () => makeAdapter({
      store: seeded([creation(40, 7n), registration(50, 7n, 4242n)], FLOOR, COVERED_THROUGH + 2_000),
    })],
    ['the tick has gone quiet', () => makeAdapter({ store: populated(), now: () => FETCHED_AT_MS + 18_001 })],
    ['the Hub rotated the storage',
      () => makeAdapter({ store: populated(), currentContextGraphStorageAddress: ROTATED_CG_STORAGE })],
    ['there is no log at all', () => makeAdapter({ attach: false })],
  ])('has no indexed count, and asks nothing, while %s', async (_name, make) => {
    const { adapter, calls } = make();
    expect(await adapter.getIndexedContextGraphKCCount(7n)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('has no indexed count when the storage is replaced while the list is read', async () => {
    const end = { count: 1n, lastKaId: 4242n, blockNumber: COVERED_THROUGH };
    const unused = {
      async readContextGraphForKa() { return undefined; },
      async readContextGraphKaList() { return undefined; },
      async readContextGraphKaAt() { return undefined; },
    };
    const { adapter, calls, replaceKnowledgeAssets } = makeAdapter({
      store: populated(),
      knowledgeAssets: {
        ...unused,
        async readContextGraphKaListEnd() {
          replaceKnowledgeAssets({ ...unused, async readContextGraphKaListEnd() { return undefined; } });
          return end;
        },
      },
    });
    expect(await adapter.getIndexedContextGraphKCCount(7n)).toBeUndefined();
    expect(calls).toEqual([]);
  });

  it('leaves an ordinal PAST the list to the chain, which is what reverts on one', async () => {
    // Inventing an out-of-range answer here would replace a revert the callers
    // read with a silent zero.
    const { adapter, calls } = makeAdapter({ store: populated() });

    await adapter.getContextGraphKCAt(7n, 2n, LISTED);
    expect(calls).toEqual(['cgStorage.getContextGraphKaAt']);
  });

  it('keeps the eth_call while the backfill has not reached the graph creation', async () => {
    // The registrations are held; what is not held is proof that no EARLIER
    // one exists, and an ordinal folded from the middle disagrees with the
    // chain at every position from there on.
    const { adapter, calls, live } = makeAdapter({
      store: seeded([registration(50, 7n, 4242n)], 45),
    });
    live.set('cgStorage.getContextGraphKaAt', 9001n);

    expect(await adapter.getContextGraphKCAt(7n, 0n, { ...LISTED, count: 1n, lastKaId: 4242n })).toBe(9001n);
    expect(calls).toEqual(['cgStorage.getContextGraphKaAt']);
  });

  it('keeps the eth_call once the tick has gone quiet', async () => {
    const { adapter, calls, live } = makeAdapter({
      store: populated(),
      now: () => FETCHED_AT_MS + 18_001,
    });
    live.set('cgStorage.kaToContextGraph', 11n);

    expect(await adapter.getKAContextGraphId(4242n)).toBe(11n);
    expect(calls).toEqual(['cgStorage.kaToContextGraph']);
  });

  it('keeps the eth_call on an adapter with no log at all', async () => {
    const { adapter, calls, live } = makeAdapter({ attach: false });
    live.set('cgStorage.kaToContextGraph', 11n);

    expect(await adapter.getKAContextGraphId(4242n)).toBe(11n);
    expect(calls).toEqual(['cgStorage.kaToContextGraph']);
  });

  it('keeps an unbound kaId live even under complete coverage', async () => {
    // A block can land after the tick observed its head, so complete coverage
    // of that head is not proof that an unpinned call still returns zero.
    const complete = makeAdapter({ store: populated() });
    complete.live.set('cgStorage.kaToContextGraph', 8n);
    expect(await complete.adapter.getKAContextGraphId(9999n)).toBe(8n);
    expect(complete.calls).toEqual(['cgStorage.kaToContextGraph']);

    // Incomplete: a zero here would be a claim about blocks nobody looked at.
    const partial = makeAdapter({ store: seeded([registration(50, 7n, 4242n)], 45) });
    partial.live.set('cgStorage.kaToContextGraph', 7n);
    expect(await partial.adapter.getKAContextGraphId(9999n)).toBe(7n);
    expect(partial.calls).toEqual(['cgStorage.kaToContextGraph']);
  });

  it('falls back during bounded catch-up but keeps a known write-once binding local', async () => {
    const catchingUp = seeded(
      [creation(40, 7n), registration(50, 7n, 4242n)],
      FLOOR,
      COVERED_THROUGH + 2_000,
      COVERED_THROUGH,
    );

    const positive = makeAdapter({ store: catchingUp });
    expect(await positive.adapter.getKAContextGraphId(4242n)).toBe(7n);
    expect(positive.calls).toEqual([]);

    const absent = makeAdapter({ store: catchingUp });
    absent.live.set('cgStorage.kaToContextGraph', 9n);
    expect(await absent.adapter.getKAContextGraphId(9999n)).toBe(9n);
    expect(absent.calls).toEqual(['cgStorage.kaToContextGraph']);

    const list = makeAdapter({ store: catchingUp });
    list.live.set('cgStorage.getContextGraphKaAt', 9002n);
    expect(await list.adapter.getContextGraphKCAt(7n, 0n, { ...LISTED, count: 1n, lastKaId: 4242n })).toBe(9002n);
    expect(list.calls).toEqual(['cgStorage.getContextGraphKaAt']);
  });

  it('never serves KA views from the ContextGraphStorage the Hub rotated away from', async () => {
    const { adapter, calls, live } = makeAdapter({
      store: populated(),
      currentContextGraphStorageAddress: ROTATED_CG_STORAGE,
    });
    live.set('cgStorage.kaToContextGraph', 11n);
    live.set('cgStorage.getContextGraphKaAt', 9003n);

    expect(await adapter.getKAContextGraphId(4242n)).toBe(11n);
    expect(await adapter.getContextGraphKCAt(7n, 0n, LISTED)).toBe(9003n);
    expect(calls).toEqual([
      'cgStorage.kaToContextGraph',
      'cgStorage.getContextGraphKaAt',
    ]);
  });

  it('discards a kaToContextGraph answer completed by a retired binding', async () => {
    let release!: () => void;
    let started!: () => void;
    const didStart = new Promise<void>((resolve) => { started = resolve; });
    const mayFinish = new Promise<void>((resolve) => { release = resolve; });
    const oldReadModel: KnowledgeAssetReadModel = {
      async readContextGraphForKa() {
        started();
        await mayFinish;
        return { kind: 'bound', contextGraphId: 7n, asOfBlockNumber: SETTLED };
      },
      async readContextGraphKaList() { return undefined; },
      async readContextGraphKaListEnd() { return undefined; },
      async readContextGraphKaAt() { return undefined; },
    };
    const currentReadModel: KnowledgeAssetReadModel = {
      async readContextGraphForKa() { return undefined; },
      async readContextGraphKaList() { return undefined; },
      async readContextGraphKaListEnd() { return undefined; },
      async readContextGraphKaAt() { return undefined; },
    };
    const { adapter, calls, live, replaceKnowledgeAssets } = makeAdapter({
      store: populated(),
      knowledgeAssets: oldReadModel,
    });
    live.set('cgStorage.kaToContextGraph', 11n);

    const pending = adapter.getKAContextGraphId(4242n);
    await didStart;
    replaceKnowledgeAssets(currentReadModel);
    release();

    expect(await pending).toBe(11n);
    expect(calls).toEqual(['cgStorage.kaToContextGraph']);
  });

  it('discards a context-graph ordinal completed by a retired binding', async () => {
    let release!: () => void;
    let started!: () => void;
    const didStart = new Promise<void>((resolve) => { started = resolve; });
    const mayFinish = new Promise<void>((resolve) => { release = resolve; });
    const oldReadModel: KnowledgeAssetReadModel = {
      async readContextGraphForKa() { return undefined; },
      async readContextGraphKaList() { return undefined; },
      async readContextGraphKaListEnd() { return undefined; },
      async readContextGraphKaAt() {
        started();
        await mayFinish;
        return { kaId: 4242n, asOfBlockNumber: COVERED_THROUGH };
      },
    };
    const currentReadModel: KnowledgeAssetReadModel = {
      async readContextGraphForKa() { return undefined; },
      async readContextGraphKaList() { return undefined; },
      async readContextGraphKaListEnd() { return undefined; },
      async readContextGraphKaAt() { return undefined; },
    };
    const { adapter, calls, live, replaceKnowledgeAssets } = makeAdapter({
      store: populated(),
      knowledgeAssets: oldReadModel,
    });
    live.set('cgStorage.getContextGraphKaAt', 9003n);

    const pending = adapter.getContextGraphKCAt(7n, 0n, LISTED);
    await didStart;
    replaceKnowledgeAssets(currentReadModel);
    release();

    expect(await pending).toBe(9003n);
    expect(calls).toEqual(['cgStorage.getContextGraphKaAt']);
  });

  it('asks the read model for ONE ordinal, never for the whole list', async () => {
    const asked: unknown[][] = [];
    const readModel: KnowledgeAssetReadModel = {
      async readContextGraphForKa() { return undefined; },
      async readContextGraphKaList() { throw new Error('the list must not be read'); },
      async readContextGraphKaListEnd() { return undefined; },
      async readContextGraphKaAt(...args) {
        asked.push(args);
        return { kaId: 4343n, asOfBlockNumber: COVERED_THROUGH };
      },
    };
    const { adapter, calls } = makeAdapter({ store: populated(), knowledgeAssets: readModel });

    expect(await adapter.getContextGraphKCAt(7n, 1n, LISTED)).toBe(4343n);
    expect(asked).toEqual([[7n, 1n, { view: 'latest', listed: LISTED }]]);
    expect(calls).toEqual([]);
  });

  it('walks every ordinal of a large graph from one fold, with no eth_call', async () => {
    const rows = [creation(40, 7n)];
    for (let index = 0; index < 1_500; index += 1) {
      rows.push(registration(50 + Math.floor(index / 30), 7n, 10_000n + BigInt(index), index % 30));
    }
    const store = seeded(rows);
    let registrationReads = 0;
    const readEvents = store.readEvents.bind(store);
    store.readEvents = async (scope, query) => {
      if (query.topic1 !== undefined && query.topic2 === undefined
        && query.topic0?.length === 1) registrationReads += 1;
      return readEvents(scope, query);
    };
    const { adapter, calls } = makeAdapter({ store });

    const listed = await adapter.getIndexedContextGraphKCCount(7n);
    for (let index = 0; index < 1_500; index += 1) {
      expect(await adapter.getContextGraphKCAt(7n, BigInt(index), listed)).toBe(10_000n + BigInt(index));
    }
    expect(registrationReads).toBe(1);
    expect(calls).toEqual([]);
  });

  it('includes the UNSETTLED tail, because the call it replaces is unpinned', async () => {
    // A registration above the settled cursor: an `eth_call` at the chain head
    // returns it, so reading at the settled cursor instead would be a
    // different — and fifty blocks staler — answer than the one replaced.
    const { adapter, calls, live } = makeAdapter({
      store: seeded([creation(40, 7n), registration(SETTLED + 3, 7n, 4444n)]),
    });

    live.set('cgStorage.getContextGraphKaCount', 1n);
    expect(await adapter.getContextGraphKCCount(7n)).toBe(1n);
    expect(await adapter.getContextGraphKCAt(7n, 0n, await adapter.getIndexedContextGraphKCCount(7n))).toBe(4444n);
    expect(calls).toEqual(['cgStorage.getContextGraphKaCount']);
  });
});
