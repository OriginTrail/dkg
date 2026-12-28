// SPDX-License-Identifier: Apache-2.0

/**
 * The two lanes named in the measurements — `queryFilter_ContextGraphCreated`
 * and `queryFilter_KnowledgeAssetRegisteredToContextGraph` — read the one log.
 *
 * These are the pins that say so: when the log covers the range the lane asked
 * for, NO `queryFilter` is issued; when it does not, the live scan is still
 * there. The all-or-nothing rule is the important one — a partially covered
 * range must fall back rather than return a short answer, because the lane
 * advances its cursor to the bound it asked for either way.
 */

import { ethers } from 'ethers';
import { describe, expect, it } from 'vitest';

import { ChainEventDecoderRegistry } from '../src/chain-index/chain-event-decoders.js';
import { createChainEventLogSubscription } from
  '../src/chain-index/chain-event-log-subscription.js';
import type { ChainEventLogSubscription } from
  '../src/chain-index/chain-event-log-subscription.js';
import type { ChainEventLogRow } from '../src/chain-index/chain-event-log.js';
import { EVMChainAdapter, type EVMAdapterConfig } from '../src/evm-adapter.js';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { MemoryChainEventLogStore } from './helpers/chain-event-log.js';

const DEPLOYER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ADMIN_PK = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const SCOPE = 'evm:31337:0xhub:0xstorage';
const CG_STORAGE = `0x${'cd'.repeat(20)}`.toLowerCase();
const ROTATED_CG_STORAGE = `0x${'ef'.repeat(20)}`.toLowerCase();

const hash = (seed: number): string => `0x${seed.toString(16).padStart(2, '0').repeat(32)}`;
const cgInterface = new ethers.Interface(loadAbi('ContextGraphStorage'));

function minimalConfig(): EVMAdapterConfig {
  return {
    rpcUrl: 'http://127.0.0.1:59998',
    privateKey: DEPLOYER_PK,
    adminPrivateKey: ADMIN_PK,
    hubAddress: '0x0000000000000000000000000000000000000001',
    chainId: 'evm:31337',
    staticNetwork: false,
  };
}

function row(name: string, args: readonly unknown[], blockNumber: number): ChainEventLogRow {
  const fragment = cgInterface.getEvent(name);
  if (fragment === null) throw new Error(`missing ${name}`);
  const encoded = cgInterface.encodeEventLog(fragment, [...args]);
  return {
    blockNumber,
    blockHash: hash(blockNumber),
    logIndex: 0,
    transactionHash: hash(0xaa),
    address: CG_STORAGE,
    topics: [...encoded.topics],
    data: encoded.data,
    settled: true,
  };
}

const creationRow = (blockNumber: number, cgId: bigint) => row('ContextGraphCreated', [
  cgId,
  `0x${'11'.repeat(20)}`,
  `0x${'22'.repeat(32)}`,
  [`0x${'11'.repeat(20)}`],
  `0x${'33'.repeat(32)}`,
  1,
  0,
  `0x${'44'.repeat(20)}`,
  0n,
], blockNumber);

const registrationRow = (blockNumber: number, cgId: bigint, kaId: bigint) =>
  row('KnowledgeAssetRegisteredToContextGraph', [cgId, kaId], blockNumber);

function seededStore(
  coveredThroughBlock: number,
  rows: readonly ChainEventLogRow[],
): MemoryChainEventLogStore {
  const store = new MemoryChainEventLogStore();
  store.seed(SCOPE, {
    cursor: {
      revision: 1,
      lineage: hash(1),
      deploymentBlockNumber: 10,
      settledBlockNumber: coveredThroughBlock,
      settledBlockHash: hash(coveredThroughBlock),
      head: {
        number: coveredThroughBlock,
        hash: hash(coveredThroughBlock),
        timestampSeconds: 1_700_000_000,
        fetchedAtMs: 1_700_000_000_000,
      },
      topicSetVersion: 'v1',
    },
    coverage: ['context-graph-authority', 'context-graph-ka'].map((family) => ({
      family,
      address: CG_STORAGE,
      coveredFromBlock: 10,
      coveredThroughBlock,
      floorBlock: 10,
    })),
  }, rows);
  return store;
}

/** The adapter with a stubbed contract handle and a recorded live scan. */
function makeAdapter(
  store: MemoryChainEventLogStore | undefined,
  currentContextGraphStorageAddress = CG_STORAGE,
  subscriptionOverride?: ChainEventLogSubscription,
) {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const adapter: any = new EVMChainAdapter(minimalConfig());
  adapter.initialized = true;
  adapter.init = async () => { adapter.initialized = true; };
  const liveScans: string[] = [];
  adapter.readContractWith = async (_c: unknown, label: string) => {
    liveScans.push(label);
    return [];
  };
  adapter.contracts = {
    contextGraphStorage: {
      interface: cgInterface,
      getAddress: async () => currentContextGraphStorageAddress,
      filters: {
        ContextGraphCreated: () => ({}),
        KnowledgeAssetRegisteredToContextGraph: () => ({}),
      },
    },
  };
  if (store !== undefined) {
    adapter.attachChainEventLog({
      subscription: subscriptionOverride ?? createChainEventLogSubscription({
        scope: SCOPE,
        store,
        registry: new ChainEventDecoderRegistry()
          .registerContextGraphAuthority(CG_STORAGE, cgInterface)
          .registerContextGraphKnowledgeAssets(CG_STORAGE, cgInterface),
      }),
      contextGraphStorageAddress: CG_STORAGE,
    });
  }
  return { adapter, liveScans };
}

/** What the poller's `contextGraphDiscovery` lane asks for in one scan. */
const DISCOVERY_PAIR = ['NameClaimed', 'ContextGraphCreated'] as const;
/** Only its presence matters: a Hub that binds the registry has a handle here. */
const NAME_REGISTRY = {};

/** Lends block 100 for every request, and records what each one asked for. */
function countLeaseReads(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adapter: any,
  beforeAnswer?: () => void,
): Array<readonly [identity: unknown, freshness: unknown]> {
  const reads: Array<readonly [unknown, unknown]> = [];
  adapter.attachChainEventLog({
    ...adapter.chainEventLog!,
    readEventScanLease: async (identity: unknown, freshness: unknown) => {
      reads.push([identity, freshness]);
      beforeAnswer?.();
      return { throughBlockNumber: 100, holds: async () => true };
    },
  });
  return reads;
}

async function collect(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adapter: any,
  eventTypes: readonly string[],
  fromBlock: number,
  toBlock: number,
): Promise<unknown[]> {
  const out: unknown[] = [];
  for await (const event of adapter.listenForEvents({ eventTypes, fromBlock, toBlock })) {
    out.push(event);
  }
  return out;
}

describe('listenForEvents over the one log', () => {
  it('borrows an event-scan lease only for the exact selected address and topic', async () => {
    const { adapter } = makeAdapter(seededStore(100, []));
    const binding = adapter.chainEventLog!;
    let received: unknown;
    adapter.attachChainEventLog({
      ...binding,
      readEventScanLease: async (identity: unknown) => {
        received = identity;
        return { throughBlockNumber: 100, coveredFromBlock: 60, blocksBehindHead: 40, holds: async () => true };
      },
    });

    const lease = await adapter.acquireEventScanHorizonLease(['ContextGraphCreated']);
    expect(lease).toMatchObject({ throughBlockNumber: 100, coveredFromBlock: 60, blocksBehindHead: 40 });
    await expect(lease!.holds()).resolves.toBe(true);
    expect(received).toEqual({
      eventType: 'ContextGraphCreated',
      contextGraphStorageAddress: CG_STORAGE,
      topic0: cgInterface.getEvent('ContextGraphCreated')!.topicHash.toLowerCase(),
    });
    adapter.destroy();
  });

  it('refuses sole unsupported and other mixed event sets before consulting the log', async () => {
    const { adapter } = makeAdapter(seededStore(100, []));
    const reads = countLeaseReads(adapter);

    for (const eventTypes of [
      [],
      ['AllowListUpdated'],
      ['NameClaimed'],
      ['NameClaimed', 'AllowListUpdated'],
      ['ContextGraphCreated', 'KnowledgeAssetRegisteredToContextGraph'],
      ['NameClaimed', 'ContextGraphCreated', 'KnowledgeAssetRegisteredToContextGraph'],
    ]) {
      await expect(adapter.acquireEventScanHorizonLease(eventTypes)).resolves.toBeUndefined();
    }
    expect(reads).toEqual([]);
    adapter.destroy();
  });

  // The discovery lane asks for both events in one scan. `NameClaimed` belongs
  // to a registry that the log does not index and that most Hubs do not bind.
  it('lends the discovery pair the ContextGraphCreated horizon when the Hub binds no name registry', async () => {
    const { adapter, liveScans } = makeAdapter(seededStore(100, [creationRow(50, 7n)]));
    const reads = countLeaseReads(adapter);

    const lease = await adapter.acquireEventScanHorizonLease(DISCOVERY_PAIR);
    expect(lease).toMatchObject({ throughBlockNumber: 100 });
    await expect(lease!.holds()).resolves.toBe(true);
    expect(reads).toEqual([[{
      eventType: 'ContextGraphCreated',
      contextGraphStorageAddress: CG_STORAGE,
      topic0: cgInterface.getEvent('ContextGraphCreated')!.topicHash.toLowerCase(),
    }, { maxHeadAgeMs: 15_000 }]]);

    // The range it lends is served without a request, for the whole pair.
    const events = await collect(adapter, DISCOVERY_PAIR, 10, lease!.throughBlockNumber);
    expect(events).toHaveLength(1);
    expect(liveScans).toEqual([]);
    adapter.destroy();
  });

  it('keeps the live scan for the discovery pair when the Hub binds a name registry', async () => {
    const { adapter } = makeAdapter(seededStore(100, []));
    adapter.contracts.contextGraphNameRegistry = NAME_REGISTRY;
    const reads = countLeaseReads(adapter);

    await expect(adapter.acquireEventScanHorizonLease(DISCOVERY_PAIR)).resolves.toBeUndefined();
    expect(reads).toEqual([]);
    adapter.destroy();
  });

  it('does not take a registry it has not looked up yet for one the Hub does not bind', async () => {
    const { adapter } = makeAdapter(seededStore(100, []));
    const reads = countLeaseReads(adapter);
    adapter.initialized = false;

    await expect(adapter.acquireEventScanHorizonLease(DISCOVERY_PAIR)).resolves.toBeUndefined();
    expect(reads).toEqual([]);
    // The look-up is left to the live scan, which initializes the adapter anyway.
    expect(adapter.initialized).toBe(false);
    adapter.destroy();
  });

  it.each([
    ['the Hub registers a name registry', 'ContextGraphNameRegistry'],
    ['any other Hub entry changes', 'ShardingTableStorage'],
  ])('ends the lease of the discovery pair when %s', async (_when, contractName) => {
    const { adapter } = makeAdapter(seededStore(100, []));
    countLeaseReads(adapter);
    const pair = await adapter.acquireEventScanHorizonLease(DISCOVERY_PAIR);
    const sole = await adapter.acquireEventScanHorizonLease(['KnowledgeAssetRegisteredToContextGraph']);

    adapter.applyHubRotationEventName(contractName);
    await expect(pair!.holds()).resolves.toBe(false);
    // The other lanes read one contract, which did not move.
    await expect(sole!.holds()).resolves.toBe(true);
    adapter.destroy();
  });

  it('ends the lease of the discovery pair once a name registry is bound', async () => {
    const { adapter } = makeAdapter(seededStore(100, []));
    countLeaseReads(adapter);
    const lease = await adapter.acquireEventScanHorizonLease(DISCOVERY_PAIR);

    adapter.contracts.contextGraphNameRegistry = NAME_REGISTRY;
    await expect(lease!.holds()).resolves.toBe(false);
    adapter.destroy();
  });

  it('discards the lease of the discovery pair when a registry is bound while the log is read', async () => {
    const { adapter } = makeAdapter(seededStore(100, []));
    countLeaseReads(adapter, () => { adapter.contracts.contextGraphNameRegistry = NAME_REGISTRY; });

    await expect(adapter.acquireEventScanHorizonLease(DISCOVERY_PAIR)).resolves.toBeUndefined();
    adapter.destroy();
  });

  it('asks for a recent log for graph discovery only', async () => {
    const { adapter } = makeAdapter(seededStore(100, []));
    const reads = countLeaseReads(adapter);

    await adapter.acquireEventScanHorizonLease(['ContextGraphCreated']);
    await adapter.acquireEventScanHorizonLease(['KnowledgeAssetRegisteredToContextGraph']);
    expect(reads.map(([, freshness]) => freshness)).toEqual([{ maxHeadAgeMs: 15_000 }, undefined]);
    adapter.destroy();
  });

  it('discards an event-scan lease when its binding generation changes in flight', async () => {
    const { adapter } = makeAdapter(seededStore(100, []));
    const base = adapter.chainEventLog!;
    let release = (_lease: { throughBlockNumber: number; holds(): Promise<boolean> }): void => {};
    let markStarted = (): void => {};
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    adapter.attachChainEventLog({
      ...base,
      readEventScanLease: () => new Promise<{
        throughBlockNumber: number;
        holds(): Promise<boolean>;
      }>((resolve) => {
        release = resolve;
        markStarted();
      }),
    });

    const reading = adapter.acquireEventScanHorizonLease(['ContextGraphCreated']);
    await started;
    adapter.attachChainEventLog({
      ...base,
      readEventScanLease: async () => ({
        throughBlockNumber: 101,
        holds: async () => true,
      }),
    });
    release({
      throughBlockNumber: 100,
      holds: async () => true,
    });

    await expect(reading).resolves.toBeUndefined();
    await expect(adapter.acquireEventScanHorizonLease(['ContextGraphCreated']))
      .resolves.toMatchObject({ throughBlockNumber: 101 });
    adapter.destroy();
  });

  it('retires an issued event-scan lease when its binding generation changes', async () => {
    const { adapter } = makeAdapter(seededStore(100, []));
    const base = adapter.chainEventLog!;
    adapter.attachChainEventLog({
      ...base,
      readEventScanLease: async () => ({
        throughBlockNumber: 100,
        holds: async () => true,
      }),
    });
    const lease = await adapter.acquireEventScanHorizonLease([
      'KnowledgeAssetRegisteredToContextGraph',
    ]);
    expect(lease).toBeDefined();

    adapter.attachChainEventLog({ ...base });
    await expect(lease!.holds()).resolves.toBe(false);
    adapter.destroy();
  });

  it('discards an event-scan lease when the contract handle changes in flight', async () => {
    const { adapter } = makeAdapter(seededStore(100, []));
    const base = adapter.chainEventLog!;
    const originalHandle = adapter.contracts.contextGraphStorage;
    let release = (_lease: { throughBlockNumber: number; holds(): Promise<boolean> }): void => {};
    let markStarted = (): void => {};
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    adapter.attachChainEventLog({
      ...base,
      readEventScanLease: () => new Promise<{
        throughBlockNumber: number;
        holds(): Promise<boolean>;
      }>((resolve) => {
        release = resolve;
        markStarted();
      }),
    });

    const reading = adapter.acquireEventScanHorizonLease(['ContextGraphCreated']);
    await started;
    adapter.contracts.contextGraphStorage = { ...originalHandle };
    release({ throughBlockNumber: 100, holds: async () => true });

    await expect(reading).resolves.toBeUndefined();
    adapter.destroy();
  });

  it('serves ContextGraphCreated from the log and issues no queryFilter', async () => {
    const store = seededStore(100, [creationRow(50, 7n), registrationRow(51, 7n, 900n)]);
    const { adapter, liveScans } = makeAdapter(store);
    const events = await collect(adapter, ['ContextGraphCreated'], 10, 100);
    expect(liveScans).toEqual([]);
    expect(events).toHaveLength(1);
    expect((events[0] as { data: { contextGraphId: string } }).data.contextGraphId).toBe('7');
  });

  it('does not leak the other six authority signatures into the lane', async () => {
    // One filter carries seven signatures; this lane subscribed to one of them,
    // and a sibling event arriving as a ContextGraphCreated would be dispatched
    // as a brand-new graph that does not exist.
    const store = seededStore(100, [
      creationRow(50, 7n),
      row('ContextGraphDeactivated', [7n], 55),
      row('AgentParticipantAdded', [7n, `0x${'12'.repeat(20)}`], 56),
    ]);
    const { adapter } = makeAdapter(store);
    const events = await collect(adapter, ['ContextGraphCreated'], 10, 100);
    expect(events).toHaveLength(1);
  });

  it('serves KnowledgeAssetRegisteredToContextGraph from the log', async () => {
    // The creation row shares this address and is deliberately present: the
    // lane must see only its own signature, not everything stored there.
    const store = seededStore(100, [creationRow(50, 7n), registrationRow(60, 7n, 900n)]);
    const { adapter, liveScans } = makeAdapter(store);
    const events = await collect(
      adapter, ['KnowledgeAssetRegisteredToContextGraph'], 10, 100,
    );
    expect(liveScans).toEqual([]);
    expect(events).toHaveLength(1);
    expect((events[0] as { data: { kaId: string } }).data.kaId).toBe('900');
  });

  it('falls back to the live scan when coverage is short of the asked range', async () => {
    // The log holds through 100; the lane asked through 140. Serving the 90
    // blocks it has would let the lane record 140 as scanned.
    const store = seededStore(100, [creationRow(50, 7n)]);
    const { adapter, liveScans } = makeAdapter(store);
    await collect(adapter, ['ContextGraphCreated'], 10, 140);
    expect(liveScans).toEqual(['cgStorage.queryFilter(ContextGraphCreated)']);
  });

  it('falls back when the lane cursor starts below the log floor', async () => {
    const store = seededStore(100, [creationRow(50, 7n)]);
    const { adapter, liveScans } = makeAdapter(store);
    await collect(adapter, ['KnowledgeAssetRegisteredToContextGraph'], 0, 100);
    expect(liveScans).toEqual([
      'cgStorage.queryFilter(KnowledgeAssetRegisteredToContextGraph)',
    ]);
  });

  it('keeps the live scan when no log is attached at all', async () => {
    const { adapter, liveScans } = makeAdapter(undefined);
    await collect(adapter, ['ContextGraphCreated'], 10, 100);
    expect(liveScans).toEqual(['cgStorage.queryFilter(ContextGraphCreated)']);
  });

  it('never serves lanes from the ContextGraphStorage the Hub rotated away from', async () => {
    const store = seededStore(100, [creationRow(50, 7n), registrationRow(60, 7n, 900n)]);
    const { adapter, liveScans } = makeAdapter(store, ROTATED_CG_STORAGE);

    expect(await collect(adapter, ['ContextGraphCreated'], 10, 100)).toEqual([]);
    expect(await collect(
      adapter,
      ['KnowledgeAssetRegisteredToContextGraph'],
      10,
      100,
    )).toEqual([]);
    expect(liveScans).toEqual([
      'cgStorage.queryFilter(ContextGraphCreated)',
      'cgStorage.queryFilter(KnowledgeAssetRegisteredToContextGraph)',
    ]);
  });

  it('discards rows when the binding generation changes while their read is in flight', async () => {
    const store = seededStore(100, [creationRow(50, 7n)]);
    const base = createChainEventLogSubscription({
      scope: SCOPE,
      store,
      registry: new ChainEventDecoderRegistry()
        .registerContextGraphAuthority(CG_STORAGE, cgInterface)
        .registerContextGraphKnowledgeAssets(CG_STORAGE, cgInterface),
    });
    let release = (): void => {};
    let markStarted = (): void => {};
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const delayed: ChainEventLogSubscription = {
      ...base,
      async readRows(range, view) {
        markStarted();
        await new Promise<void>((resolve) => { release = resolve; });
        return base.readRows(range, view);
      },
    };
    const { adapter, liveScans } = makeAdapter(store, CG_STORAGE, delayed);

    const collecting = collect(adapter, ['ContextGraphCreated'], 10, 100);
    await started;
    adapter.attachChainEventLog({
      subscription: base,
      contextGraphStorageAddress: CG_STORAGE,
    });
    release();

    expect(await collecting).toEqual([]);
    expect(liveScans).toEqual(['cgStorage.queryFilter(ContextGraphCreated)']);
    adapter.destroy();
  });
});

/**
 * `KnowledgeAssetUpdated` is the refresh nudge for nodes that hold a confirmed
 * VM copy of an updated KA. The log already indexes it in the `knowledge-asset`
 * family at the DKGKnowledgeAssets address, so the lane reads those rows —
 * and only those — when coverage proves the range, and keeps its live scan
 * otherwise.
 */
describe('KnowledgeAssetUpdated over the one log', () => {
  const KA_STORAGE = `0x${'ab'.repeat(20)}`.toLowerCase();
  const ROTATED_KA_STORAGE = `0x${'ba'.repeat(20)}`.toLowerCase();
  const AUTHOR = `0x${'12'.repeat(20)}`;
  const ROOT_V1 = `0x${'a1'.repeat(32)}`;
  const ROOT_V2 = `0x${'b2'.repeat(32)}`;
  const kaInterface = new ethers.Interface(loadAbi('DKGKnowledgeAssets'));
  const updatedTopic0 = kaInterface.getEvent('KnowledgeAssetUpdated')!.topicHash.toLowerCase();

  function kaRow(
    name: 'KnowledgeAssetCreated' | 'KnowledgeAssetUpdated',
    args: readonly unknown[],
    blockNumber: number,
  ): ChainEventLogRow {
    const encoded = kaInterface.encodeEventLog(kaInterface.getEvent(name)!, [...args]);
    return {
      blockNumber,
      blockHash: hash(blockNumber),
      logIndex: 0,
      transactionHash: hash(0xcc),
      address: KA_STORAGE,
      topics: [...encoded.topics],
      data: encoded.data,
      settled: true,
    };
  }
  const createdRow = (blockNumber: number, kaId: bigint, root: string) => kaRow(
    'KnowledgeAssetCreated',
    [kaId, AUTHOR, 'publish-op', root, 10n, 1n, 2n, 1n, false],
    blockNumber,
  );
  const updatedRow = (blockNumber: number, kaId: bigint, root: string) => kaRow(
    'KnowledgeAssetUpdated',
    [kaId, AUTHOR, 'update-op', root, 12n, 1n],
    blockNumber,
  );

  function kaStore(coveredThroughBlock: number, rows: readonly ChainEventLogRow[]) {
    const store = new MemoryChainEventLogStore();
    store.seed(SCOPE, {
      cursor: {
        revision: 1,
        lineage: hash(1),
        deploymentBlockNumber: 10,
        settledBlockNumber: coveredThroughBlock,
        settledBlockHash: hash(coveredThroughBlock),
        head: {
          number: coveredThroughBlock,
          hash: hash(coveredThroughBlock),
          timestampSeconds: 1_700_000_000,
          fetchedAtMs: 1_700_000_000_000,
        },
        topicSetVersion: 'v1',
      },
      coverage: [
        {
          family: 'context-graph-ka',
          address: CG_STORAGE,
          coveredFromBlock: 10,
          coveredThroughBlock,
          floorBlock: 10,
        },
        {
          family: 'knowledge-asset',
          address: KA_STORAGE,
          coveredFromBlock: 10,
          coveredThroughBlock,
          floorBlock: 10,
        },
      ],
    }, rows);
    return store;
  }

  function makeKaAdapter(
    store: MemoryChainEventLogStore | undefined,
    liveLogs: readonly unknown[] = [],
    currentKaStorageAddress = KA_STORAGE,
    liveEvent = 'KnowledgeAssetUpdated',
  ) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const adapter: any = new EVMChainAdapter(minimalConfig());
    adapter.initialized = true;
    adapter.init = async () => { adapter.initialized = true; };
    const liveScans: string[] = [];
    adapter.readContractWith = async (_c: unknown, label: string) => {
      liveScans.push(label);
      return label === `kas.queryFilter(${liveEvent})` ? [...liveLogs] : [];
    };
    adapter.contracts = {
      contextGraphStorage: {
        interface: cgInterface,
        getAddress: async () => CG_STORAGE,
        filters: { KnowledgeAssetRegisteredToContextGraph: () => ({}) },
      },
      knowledgeAssetStorage: {
        interface: kaInterface,
        getAddress: async () => currentKaStorageAddress,
        filters: {
          KnowledgeAssetUpdated: () => ({}),
          KnowledgeAssetCreated: () => ({}),
          KnowledgeAssetsMinted: () => ({}),
          Transfer: () => ({}),
        },
      },
    };
    if (store !== undefined) {
      adapter.attachChainEventLog({
        subscription: createChainEventLogSubscription({
          scope: SCOPE,
          store,
          registry: new ChainEventDecoderRegistry()
            .registerContextGraphKnowledgeAssets(CG_STORAGE, cgInterface)
            .registerKnowledgeAssets(KA_STORAGE, kaInterface),
        }),
        contextGraphStorageAddress: CG_STORAGE,
        knowledgeAssetStorageAddress: KA_STORAGE,
      });
    }
    return { adapter, liveScans };
  }

  it('serves only the update rows from the log and issues no queryFilter', async () => {
    // The create row shares the address and the registration row shares the
    // block range; neither may reach an update lane.
    const store = kaStore(100, [
      createdRow(40, 900n, ROOT_V1),
      registrationRow(41, 7n, 900n),
      updatedRow(60, 900n, ROOT_V2),
    ]);
    const { adapter, liveScans } = makeKaAdapter(store);

    const events = await collect(adapter, ['KnowledgeAssetUpdated'], 10, 100);

    expect(liveScans).toEqual([]);
    expect(events).toEqual([{
      type: 'KnowledgeAssetUpdated',
      blockNumber: 60,
      updateIdentity: { eventKind: 'log', blockNumber: 60, logIndex: 0, blockHash: hash(60), txHash: hash(0xcc) },
      data: {
        kaId: '900',
        batchId: '900',
        merkleRoot: ROOT_V2,
        author: ethers.getAddress(AUTHOR),
        txHash: hash(0xcc),
        txIndex: undefined,
        logIndex: 0,
        blockHash: hash(60),
      },
    }]);
    adapter.destroy();
  });

  it('falls back to the live scan when coverage is short, and yields what it finds', async () => {
    const encoded = kaInterface.encodeEventLog(
      kaInterface.getEvent('KnowledgeAssetUpdated')!,
      [901n, AUTHOR, 'update-op', ROOT_V2, 12n, 1n],
    );
    const liveLog = {
      blockNumber: 130,
      blockHash: hash(130),
      transactionHash: hash(0xdd),
      transactionIndex: 3,
      index: 8,
      topics: encoded.topics,
      data: encoded.data,
    };
    const { adapter, liveScans } = makeKaAdapter(kaStore(100, []), [liveLog]);

    const events = await collect(adapter, ['KnowledgeAssetUpdated'], 10, 140);

    expect(liveScans).toEqual(['kas.queryFilter(KnowledgeAssetUpdated)']);
    expect(events).toEqual([expect.objectContaining({
      type: 'KnowledgeAssetUpdated',
      blockNumber: 130,
      updateIdentity: { eventKind: 'log', blockNumber: 130, logIndex: 8, blockHash: hash(130), txHash: hash(0xdd) },
      data: expect.objectContaining({
        kaId: '901',
        batchId: '901',
        merkleRoot: ROOT_V2,
        txHash: hash(0xdd),
        txIndex: 3,
        logIndex: 8,
        blockHash: hash(130),
      }),
    })]);
    adapter.destroy();
  });

  it('gives a created asset the place of its transaction in the block, not the place of its log', async () => {
    const encoded = kaInterface.encodeEventLog(
      kaInterface.getEvent('KnowledgeAssetCreated')!,
      [902n, AUTHOR, 'publish-op', ROOT_V1, 10n, 1n, 2n, 1n, false],
    );
    const { adapter } = makeKaAdapter(undefined, [{
      blockNumber: 130,
      blockHash: hash(130),
      transactionHash: hash(0xee),
      transactionIndex: 3,
      index: 8,
      topics: encoded.topics,
      data: encoded.data,
    }], KA_STORAGE, 'KnowledgeAssetCreated');

    const events = await collect(adapter, ['KCCreated'], 10, 140);

    expect(events).toEqual([expect.objectContaining({
      type: 'KCCreated',
      blockNumber: 130,
      data: expect.objectContaining({ kaId: '902', merkleRoot: ROOT_V1, txHash: hash(0xee), txIndex: 3 }),
    })]);
    adapter.destroy();
  });

  it.each([
    { label: 'raw hash spelling', index: 8, blockHash: '0xAB', aliases: { logIndex: 8, blockHash: '0xAB' } },
    { label: 'numeric partial position and empty hash', index: 7.5, blockHash: '', aliases: { logIndex: 7.5, blockHash: '' } },
    { label: 'invalid optional types', index: '8', blockHash: 130, aliases: {} },
  ])('preserves historical RPC alias shape for $label', async ({ index, blockHash, aliases }) => {
    const encoded = kaInterface.encodeEventLog(kaInterface.getEvent('KnowledgeAssetUpdated')!,
      [901n, AUTHOR, 'update-op', ROOT_V2, 12n, 1n]);
    const { adapter } = makeKaAdapter(undefined, [{ blockNumber: 130, index, blockHash,
      transactionHash: hash(0xdd), topics: encoded.topics, data: encoded.data }]);
    try {
      const [event] = await collect(adapter, ['KnowledgeAssetUpdated'], 10, 140) as Array<{
        data: Record<string, unknown>; updateIdentity: { logIndex?: number; blockHash?: string };
      }>;
      expect(event.data).toEqual({ kaId: '901', batchId: '901', merkleRoot: ROOT_V2,
        author: ethers.getAddress(AUTHOR), txHash: hash(0xdd), txIndex: undefined, ...aliases });
      expect(event.updateIdentity.logIndex).toBe(Number.isSafeInteger(index) ? index : undefined);
      expect(event.updateIdentity.blockHash).toBe(typeof blockHash === 'string' && blockHash.length > 0
        ? blockHash.toLowerCase() : undefined);
    } finally { adapter.destroy(); }
  });

  it('keeps the live scan when no log is attached, and after a DKGKnowledgeAssets rotation', async () => {
    const detached = makeKaAdapter(undefined);
    await collect(detached.adapter, ['KnowledgeAssetUpdated'], 10, 100);
    expect(detached.liveScans).toEqual(['kas.queryFilter(KnowledgeAssetUpdated)']);

    const rotated = makeKaAdapter(
      kaStore(100, [updatedRow(60, 900n, ROOT_V2)]),
      [],
      ROTATED_KA_STORAGE,
    );
    expect(await collect(rotated.adapter, ['KnowledgeAssetUpdated'], 10, 100)).toEqual([]);
    expect(rotated.liveScans).toEqual(['kas.queryFilter(KnowledgeAssetUpdated)']);
    rotated.adapter.destroy();
  });

  it('scans nothing on a knowledge-asset storage ABI without the update event', async () => {
    const { adapter, liveScans } = makeKaAdapter(kaStore(100, [updatedRow(60, 900n, ROOT_V2)]));
    adapter.contracts.knowledgeAssetStorage = {
      interface: new ethers.Interface([
        'event KnowledgeAssetCreated(uint256 indexed id, address indexed author, string publishOperationId, bytes32 merkleRoot, uint88 byteSize, uint40 startEpoch, uint40 endEpoch, uint96 tokenAmount, bool isImmutable)',
      ]),
      getAddress: async () => KA_STORAGE,
      filters: {},
    };

    expect(await collect(adapter, ['KnowledgeAssetUpdated'], 10, 100)).toEqual([]);
    expect(liveScans).toEqual([]);
    adapter.destroy();
  });

  it('borrows the event-scan lease against DKGKnowledgeAssets, not ContextGraphStorage', async () => {
    const { adapter } = makeKaAdapter(kaStore(100, []));
    const binding = adapter.chainEventLog!;
    let received: unknown;
    adapter.attachChainEventLog({
      ...binding,
      readEventScanLease: async (identity: unknown) => {
        received = identity;
        return { throughBlockNumber: 100, holds: async () => true };
      },
    });

    const lease = await adapter.acquireEventScanHorizonLease(['KnowledgeAssetUpdated']);

    expect(lease?.throughBlockNumber).toBe(100);
    await expect(lease!.holds()).resolves.toBe(true);
    expect(received).toEqual({
      eventType: 'KnowledgeAssetUpdated',
      knowledgeAssetStorageAddress: KA_STORAGE,
      topic0: updatedTopic0,
    });
    adapter.destroy();
  });

  it('retires the update lease when the DKGKnowledgeAssets handle changes', async () => {
    const { adapter } = makeKaAdapter(kaStore(100, []));
    const binding = adapter.chainEventLog!;
    adapter.attachChainEventLog({
      ...binding,
      readEventScanLease: async () => ({ throughBlockNumber: 100, holds: async () => true }),
    });
    const lease = await adapter.acquireEventScanHorizonLease(['KnowledgeAssetUpdated']);
    expect(lease).toBeDefined();

    // A ContextGraphStorage swap is not this lane's contract ...
    adapter.contracts.contextGraphStorage = { ...adapter.contracts.contextGraphStorage };
    await expect(lease!.holds()).resolves.toBe(true);
    // ... a DKGKnowledgeAssets swap is.
    adapter.contracts.knowledgeAssetStorage = { ...adapter.contracts.knowledgeAssetStorage };
    await expect(lease!.holds()).resolves.toBe(false);
    adapter.destroy();
  });
});


describe('live event scan source identity', () => {
  it('changes with Hub bindings and refuses initialization and indexed reads', () => {
    const { adapter } = makeAdapter(undefined);
    const original = adapter.getEventScanSourceId();
    expect(typeof original).toBe('string');
    adapter.hubBindingGeneration += 1;
    expect(adapter.getEventScanSourceId()).not.toBe(original);
    adapter.initialized = false;
    expect(adapter.getEventScanSourceId()).toBeUndefined();
    const indexed = makeAdapter(seededStore(20, [])).adapter;
    expect(indexed.getEventScanSourceId()).toBeUndefined();
  });
});
