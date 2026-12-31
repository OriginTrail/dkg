import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FetchRequest, JsonRpcProvider, Network, ethers } from 'ethers';
import {
  EVMChainAdapter,
  createEvmChainIndexRuntime,
  type EventFilter,
} from '@origintrail-official/dkg-chain';
import { loadAbi } from '../../chain/src/evm-adapter-abi.js';
import { MemoryChainEventLogStore } from '../../chain/test/helpers/chain-event-log.js';
import { ChainEventPoller } from '../src/chain-event-poller.js';
import { makeHandler } from './helpers/chain-event-lane-fixture.js';

/**
 * What Context Graph discovery asks an endpoint for, poll by poll.
 *
 * The poller, the lane runner, the EVM adapter and the chain index are the real
 * ones; only the chain behind them is fake. The index reads through its own
 * endpoint, so every request counted here is one the discovery lane sent.
 */

const START_MS = 1_700_000_000_000;
const START_BLOCK = 100_000;
const BLOCK_SECONDS = 2;
const POLL_SECONDS = 12;
/** Polls fall between two index passes, with blocks mined since the last one. */
const POLL_OFFSET_SECONDS = 5;

const HUB = '0x00000000000000000000000000000000000000a1';
const CG_STORAGE = '0x00000000000000000000000000000000000000b2';
const NAME_REGISTRY = '0x00000000000000000000000000000000000000c3';
const OWNER = '0x64529c0200000000000000000000000000000001';
const hubInterface = new ethers.Interface(loadAbi('Hub'));
const cgInterface = new ethers.Interface(loadAbi('ContextGraphStorage'));
const registryInterface = new ethers.Interface(loadAbi('ContextGraphNameRegistry'));
const word = (seed: number) => `0x${seed.toString(16).padStart(64, '0')}`;
const hex = (value: number) => `0x${value.toString(16)}`;

/** A graph, and the block that creates it, counted from the first one. */
interface Creation {
  readonly contextGraphId: number;
  readonly block: number;
}

function simulation(
  creations: readonly Creation[],
  /** A first start has no saved cursor, and an index that has yet to read the past. */
  options: { nameRegistry?: boolean; firstStart?: boolean } = {},
) {
  let second = 0;
  const nowMs = () => START_MS + second * 1_000;
  const head = () => START_BLOCK + Math.floor(second / BLOCK_SECONDS);
  const block = (number: number) => ({
    number,
    hash: word(number),
    timestamp: START_MS / 1_000 + (number - START_BLOCK) * BLOCK_SECONDS,
  });
  const logs = (fromBlock: number, toBlock: number) => creations
    .map(({ contextGraphId, block: offset }) => ({ contextGraphId, blockNumber: START_BLOCK + offset }))
    .filter(({ blockNumber }) => blockNumber >= fromBlock && blockNumber <= Math.min(toBlock, head()))
    .map(({ contextGraphId, blockNumber }) => ({
      ...cgInterface.encodeEventLog('ContextGraphCreated', [
        contextGraphId, OWNER, word(0xab00 + contextGraphId), [OWNER], word(0), 0, 0, OWNER, 0n,
      ]),
      address: CG_STORAGE,
      blockNumber,
      blockHash: word(blockNumber),
      transactionHash: word(0x10_0000 + contextGraphId),
    }));

  const requests: string[] = [];
  const endpoint = new FetchRequest('https://rpc.example');
  endpoint.getUrlFunc = async (request) => {
    const { id, method, params } = JSON.parse(new TextDecoder().decode(request.body!)) as {
      id: number;
      method: string;
      params: Array<{ address: string; fromBlock: string; toBlock: string }>;
    };
    requests.push(method);
    let result: unknown;
    if (method === 'eth_blockNumber') {
      result = hex(head());
    } else if (method === 'eth_getLogs') {
      const { address, fromBlock, toBlock } = params[0]!;
      result = address.toLowerCase() === CG_STORAGE
        ? logs(Number(fromBlock), Number(toBlock)).map((log) => ({
          ...log, blockNumber: hex(log.blockNumber), transactionIndex: '0x0', logIndex: '0x0', removed: false,
        }))
        : [];
    } else {
      throw new Error(`unexpected ${method}`);
    }
    return {
      statusCode: 200,
      statusMessage: 'OK',
      headers: { 'content-type': 'application/json' },
      body: new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id, result })),
    };
  };
  const network = Network.from(8453);
  const provider = new JsonRpcProvider(endpoint, network, {
    staticNetwork: network, batchMaxCount: 1, cacheTimeout: -1,
  });

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const adapter: any = new EVMChainAdapter({
    rpcUrl: 'https://rpc.example',
    privateKey: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
    hubAddress: HUB,
    chainId: 'base:8453',
    staticNetwork: false,
  });
  for (const unused of adapter.providers as JsonRpcProvider[]) unused.destroy();
  adapter.providers = [provider];
  adapter.initialized = true;
  adapter.contracts = {
    contextGraphStorage: new ethers.Contract(CG_STORAGE, cgInterface, provider),
    ...(options.nameRegistry === true
      ? { contextGraphNameRegistry: new ethers.Contract(NAME_REGISTRY, registryInterface, provider) }
      : {}),
  };

  const indexed = (address: string, contractInterface: ethers.Interface) => ({
    address, contractInterface, deploymentBlockNumber: START_BLOCK - (options.firstStart === true ? 20_000 : 100),
  });
  const index = createEvmChainIndexRuntime({
    scope: 'base:8453:hub',
    store: new MemoryChainEventLogStore(),
    intervalMs: 6_000,
    reorgHoldbackBlocks: 50,
    backfillPageBlocks: 9_000,
    maxCatchUpBlocks: 9_000,
    hub: indexed(HUB, hubInterface),
    contextGraphStorage: indexed(CG_STORAGE, cgInterface),
    readTipProvider: async (_label, read) => read({
      getBlock: async (tag: number | 'latest') => block(tag === 'latest' ? head() : tag),
      getLogs: async ({ fromBlock, toBlock }: { fromBlock: number; toBlock: number }) => (
        logs(fromBlock, toBlock).map((log) => ({ ...log, index: 0 }))
      ),
    } as unknown as JsonRpcProvider),
    now: nowMs,
  });
  adapter.attachChainEventLog(index.binding);
  const indexPass = () => index.tick.runOnce(new AbortController().signal);

  const discovered: Array<{ contextGraphId: number; atSecond: number }> = [];
  const savedCursors: number[] = [];
  const poller = new ChainEventPoller({
    chain: adapter,
    publishHandler: makeHandler(),
    intervalMs: POLL_SECONDS * 1_000,
    clock: nowMs,
    cursorPersistence: {
      loadLane: async () => (options.firstStart === true ? undefined : START_BLOCK),
      saveLane: async (_lane, blockNumber) => { savedCursors.push(blockNumber); },
    },
    onContextGraphCreated: async ({ contextGraphId }) => {
      discovered.push({ contextGraphId: Number(contextGraphId), atSecond: second });
    },
  });
  const poll = () => (poller as unknown as { poll(): Promise<void> }).poll();

  return {
    adapter,
    indexPass,
    poll,
    /** Lets the index move on once, between a scan's read and its first event. */
    moveIndexDuringNextScan() {
      const listen = adapter.listenForEvents.bind(adapter);
      adapter.listenForEvents = async function* (filter: EventFilter) {
        for await (const event of listen(filter)) {
          if (adapter.listenForEvents !== listen) await indexPass();
          adapter.listenForEvents = listen;
          yield event;
        }
      };
    },
    discovered,
    savedCursors,
    moveTo: (toSecond: number) => { second = toSecond; },
    /** Runs up to a second, and returns what the lane asked its endpoint for meanwhile. */
    async run(untilSecond: number, indexEverySeconds: number | 'stopped'): Promise<Record<string, number>> {
      const sentBefore = requests.length;
      for (; second < untilSecond; second += 1) {
        if (indexEverySeconds !== 'stopped' && second % indexEverySeconds === 0) await indexPass();
        if (second % POLL_SECONDS === POLL_OFFSET_SECONDS) await poll();
      }
      const counts: Record<string, number> = {};
      for (const method of requests.slice(sentBefore)) counts[method] = (counts[method] ?? 0) + 1;
      return counts;
    },
    async stop() {
      await poller.stop();
      adapter.destroy();
    },
  };
}

describe('contextGraphDiscovery lane over the chain index', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => { vi.restoreAllMocks(); });

  // A quiet index loop: 12 s between two passes, and a second for the pass. Its
  // passes drift against the polls, which so meet a log of every age up to 12 s.
  const QUIET_INDEX_SECONDS = 13;
  // Block 33 is mined at 66 s, right after the pass at 65 s, so its graph waits
  // longest. Block 75 is mined at 150 s, and a pass follows before the next poll.
  const CREATIONS: readonly Creation[] = [
    { contextGraphId: 7, block: 33 },
    { contextGraphId: 8, block: 75 },
  ];
  const TWENTY_POLLS = 20 * POLL_SECONDS;

  it('reads the chain head on every poll without a lease and sends nothing with one', async () => {
    const live = simulation(CREATIONS);
    // What the adapter answered for this pair of events before.
    live.adapter.acquireEventScanHorizonLease = async () => undefined;
    const leased = simulation(CREATIONS);
    try {
      // The log already served the four polls that read the head it had.
      expect(await live.run(TWENTY_POLLS, QUIET_INDEX_SECONDS))
        .toEqual({ eth_blockNumber: 20, eth_getLogs: 16 });
      expect(await leased.run(TWENTY_POLLS, QUIET_INDEX_SECONDS)).toEqual({});

      // Both find each graph once. The live scan needs up to one poll, 11 s
      // here; the indexed one up to one index period more, 23 s here.
      expect(live.discovered).toEqual([
        { contextGraphId: 7, atSecond: 77 },
        { contextGraphId: 8, atSecond: 161 },
      ]);
      expect(leased.discovered).toEqual([
        { contextGraphId: 7, atSecond: 89 },
        { contextGraphId: 8, atSecond: 161 },
      ]);
    } finally {
      await live.stop();
      await leased.stop();
    }
  });

  it('goes back to the live scan while the index loop stands still', async () => {
    const chain = simulation([{ contextGraphId: 7, block: 65 }]);
    try {
      expect(await chain.run(120, 6)).toEqual({});
      // The last pass was at 114 s. The poll at 125 s may still use it; the
      // four from 137 s on read the chain, and find the new graph there.
      expect(await chain.run(180, 'stopped')).toEqual({ eth_blockNumber: 4, eth_getLogs: 4 });
      expect(chain.discovered).toEqual([{ contextGraphId: 7, atSecond: 137 }]);
      // The loop runs again, and the graph is not found a second time.
      expect(await chain.run(300, 6)).toEqual({});
      expect(chain.discovered).toHaveLength(1);
    } finally {
      await chain.stop();
    }
  });

  it('keeps the live scan of both events where the Hub binds a name registry', async () => {
    const chain = simulation(CREATIONS, { nameRegistry: true });
    try {
      // The 36 requests of the live scan above, and `NameClaimed` on every poll.
      expect(await chain.run(TWENTY_POLLS, QUIET_INDEX_SECONDS))
        .toEqual({ eth_blockNumber: 20, eth_getLogs: 36 });
      expect(chain.discovered).toEqual([
        { contextGraphId: 7, atSecond: 77 },
        { contextGraphId: 8, atSecond: 161 },
      ]);
    } finally {
      await chain.stop();
    }
  });

  it('scans a range again when the index moves on during its scan', async () => {
    const chain = simulation([{ contextGraphId: 7, block: 1 }]);
    chain.moveIndexDuringNextScan();
    try {
      chain.moveTo(6);
      await chain.indexPass();
      await chain.poll();
      expect(chain.discovered).toEqual([]);
      expect(chain.savedCursors).toEqual([]);

      // Like any failed scan, it waits a minute; the graph is late, not lost.
      expect(await chain.run(66, 6)).toEqual({});
      expect(chain.discovered).toEqual([]);
      expect(await chain.run(90, 6)).toEqual({});
      expect(chain.discovered).toEqual([{ contextGraphId: 7, atSecond: 77 }]);
      expect(chain.savedCursors.length).toBeGreaterThan(0);
    } finally {
      await chain.stop();
    }
  });

  it('finds a graph from before a first start although the index moves on during the scan', async () => {
    // The lane starts 500 blocks below the head, the index 50. Under a lease the
    // lane would lose that start, and take a later one that leaves this graph out.
    const chain = simulation([{ contextGraphId: 7, block: -490 }], { firstStart: true });
    chain.moveIndexDuringNextScan();
    try {
      chain.moveTo(6);
      await chain.indexPass();
      await chain.poll();
      expect(chain.discovered).toEqual([{ contextGraphId: 7, atSecond: 6 }]);
      expect(chain.savedCursors).toEqual([START_BLOCK + 3]);

      // From there on the index is enough.
      expect(await chain.run(120, 6)).toEqual({});
      expect(chain.discovered).toHaveLength(1);
    } finally {
      await chain.stop();
    }
  });
});
