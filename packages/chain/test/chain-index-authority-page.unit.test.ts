// SPDX-License-Identifier: Apache-2.0

import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';

import { ChainEventDecoderRegistry } from '../src/chain-index/chain-event-decoders.js';
import { createChainIndexAuthorityPageSource } from
  '../src/chain-index/chain-index-authority-page.js';
import { isContextGraphAuthorityIndexRetryableError } from
  '../src/context-graph-authority-index-errors.js';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { MemoryChainEventLogStore } from './helpers/chain-event-log.js';

const SCOPE = 'evm:31337:0xhub:0xstorage';
const STORAGE = `0x${'cd'.repeat(20)}`.toLowerCase();
const OTHER_STORAGE = `0x${'ef'.repeat(20)}`.toLowerCase();

const hash = (seed: number): string => `0x${seed.toString(16).padStart(2, '0').repeat(32)}`;
const storageInterface = new ethers.Interface(loadAbi('ContextGraphStorage'));

function storageRow(blockNumber: number, name: string, args: readonly unknown[]) {
  const encoded = storageInterface.encodeEventLog(storageInterface.getEvent(name)!, args);
  return {
    blockNumber,
    blockHash: hash(blockNumber),
    logIndex: 0,
    transactionHash: hash(0xaa),
    address: STORAGE,
    topics: [...encoded.topics],
    data: encoded.data,
    settled: true,
  };
}

function creationRow(blockNumber: number, contextGraphId: bigint) {
  return storageRow(blockNumber, 'ContextGraphCreated', [
    contextGraphId,
    `0x${'11'.repeat(20)}`,
    `0x${'22'.repeat(32)}`,
    [`0x${'11'.repeat(20)}`],
    `0x${'33'.repeat(32)}`,
    1,
    0,
    `0x${'44'.repeat(20)}`,
    7n,
  ]);
}

function seeded(coverage: { from: number; through: number }): MemoryChainEventLogStore {
  const store = new MemoryChainEventLogStore();
  store.seed(SCOPE, {
    cursor: {
      revision: 1,
      lineage: hash(0x01),
      deploymentBlockNumber: 10,
      settledBlockNumber: coverage.through,
      settledBlockHash: hash(coverage.through),
      head: {
        number: coverage.through,
        hash: hash(coverage.through),
        timestampSeconds: 1_700_000_000,
        fetchedAtMs: 1_700_000_000_000,
      },
      topicSetVersion: 'v1',
    },
    coverage: [{
      family: 'context-graph-authority',
      address: STORAGE,
      coveredFromBlock: coverage.from,
      coveredThroughBlock: coverage.through,
      floorBlock: 10,
    }],
  }, [creationRow(coverage.through, 7n)]);
  return store;
}

function source(
  store: MemoryChainEventLogStore,
  contractAddress = STORAGE,
  registry = new ChainEventDecoderRegistry()
    .registerContextGraphAuthority(STORAGE, storageInterface),
) {
  return createChainIndexAuthorityPageSource({
    scope: SCOPE,
    store,
    registry,
    contractAddress,
    readBlockHash: async () => null,
  });
}

describe('chain index authority page source', () => {
  it('folds the stored rows for a range the log provably holds', async () => {
    const page = await source(seeded({ from: 10, through: 100 }))
      .readPage(10, 100, new AbortController().signal);

    expect(page).toHaveLength(1);
    expect(page[0]!.name).toBe('ContextGraphCreated');
  });

  it('point-reads only the requested indexed id at or below the held anchor', async () => {
    const store = seeded({ from: 10, through: 100 });
    store.seed(SCOPE, (await store.load(SCOPE))!, [
      creationRow(100, 7n),
      creationRow(100, 8n),
      creationRow(101, 7n),
      { ...creationRow(100, 7n), address: OTHER_STORAGE },
    ]);
    const pageSource = source(store);

    const rows = await pageSource.readContextGraphEvents(
      7n,
      10,
      100,
      new AbortController().signal,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: 'ContextGraphCreated',
      contextGraphId: 7n,
      blockNumber: 100,
    });
    await expect(pageSource.readContextGraphEvents(
      9n,
      10,
      100,
      new AbortController().signal,
    )).resolves.toEqual([]);
  });

  it('point-reads by the decoder\'s own topics, so no registration of the graph is read', async () => {
    const store = seeded({ from: 10, through: 100 });
    store.seed(SCOPE, (await store.load(SCOPE))!, [
      creationRow(20, 7n),
      storageRow(21, 'KnowledgeAssetRegisteredToContextGraph', [7n, 1n]),
      storageRow(22, 'KnowledgeAssetRegisteredToContextGraph', [7n, 2n]),
      storageRow(23, 'ContextGraphDeactivated', [7n]),
      storageRow(24, 'ContextGraphDeactivated', [8n]),
    ]);
    const unfiltered = await store.readEvents(SCOPE, {
      fromBlockNumber: 10,
      throughBlockNumber: 100,
      addresses: [STORAGE],
      topic1: [`0x${'07'.padStart(64, '0')}`],
    });
    expect(unfiltered).toHaveLength(4);
    const readEvents = vi.spyOn(store, 'readEvents');
    // Both families on the one contract, as the runtime registers them.
    const registry = new ChainEventDecoderRegistry()
      .registerContextGraphAuthority(STORAGE, storageInterface)
      .registerContextGraphKnowledgeAssets(STORAGE, storageInterface);

    const events = await source(store, STORAGE, registry)
      .readContextGraphEvents(7n, 10, 100, new AbortController().signal);

    // One address, its topic0s and one topic1: the shape the SQLite store pins
    // its topic index for. Without topic0 it walks the whole block range.
    expect(readEvents.mock.calls).toEqual([[SCOPE, {
      fromBlockNumber: 10,
      throughBlockNumber: 100,
      addresses: [STORAGE],
      topic0: registry.topic0For('context-graph-authority', STORAGE),
      topic1: [`0x${'07'.padStart(64, '0')}`],
    }]]);
    await expect(readEvents.mock.results[0]!.value).resolves.toHaveLength(2);
    expect(events.map((event) => event.name))
      .toEqual(['ContextGraphCreated', 'ContextGraphDeactivated']);
    // Exactly what the decoder claims from the graph's unfiltered rows.
    expect(events).toEqual(registry.decodeContextGraphAuthority(unfiltered));
  });

  it('point-reads nothing when no authority topic is registered at the address', async () => {
    const store = seeded({ from: 10, through: 100 });
    const readEvents = vi.spyOn(store, 'readEvents');

    // `topic0: []` would reach the store as "no topic0 filter at all".
    await expect(source(store, STORAGE, new ChainEventDecoderRegistry())
      .readContextGraphEvents(7n, 10, 100, new AbortController().signal)).resolves.toEqual([]);
    expect(readEvents).not.toHaveBeenCalled();
  });

  it('point-read reports a cancellation during the cursor load, not an empty answer', async () => {
    const store = seeded({ from: 10, through: 100 });
    const state = await store.load(SCOPE);
    const controller = new AbortController();
    vi.spyOn(store, 'load').mockImplementation(async () => {
      controller.abort(new Error('cancelled'));
      return state;
    });
    const readEvents = vi.spyOn(store, 'readEvents');

    await expect(source(store, STORAGE, new ChainEventDecoderRegistry())
      .readContextGraphEvents(7n, 10, 100, controller.signal)).rejects.toThrow('cancelled');
    expect(readEvents).not.toHaveBeenCalled();
  });

  it('point-read refuses incomplete coverage rather than caching an empty row', async () => {
    const pageSource = source(seeded({ from: 50, through: 100 }));

    const failure = await pageSource.readContextGraphEvents(
      7n,
      10,
      100,
      new AbortController().signal,
    ).then(() => undefined, (error: unknown) => error);

    expect(isContextGraphAuthorityIndexRetryableError(failure)).toBe(true);
  });

  it('refuses a range the log does not cover instead of folding it as empty', async () => {
    // The log holds 50-100; the reducer asks from 10. Returning [] here would
    // fold to "Context Graph 7 was never created", which downstream is an
    // ABSENT — one step from a PUBLIC or a roster missing a revoked member.
    const store = seeded({ from: 50, through: 100 });

    const failure = await source(store)
      .readPage(10, 100, new AbortController().signal)
      .then(() => undefined, (error: unknown) => error);

    expect(failure).toBeDefined();
    expect(isContextGraphAuthorityIndexRetryableError(failure)).toBe(true);
    expect(String((failure as Error).message)).toContain('does not cover');
    // Typed, so a reader can take the range to a live scan instead of failing.
    expect(failure).toMatchObject({ reason: 'log-uncovered' });
  });

  it('refuses a range ABOVE what the tick has reached', async () => {
    const store = seeded({ from: 10, through: 100 });

    const failure = await source(store)
      .readPage(10, 140, new AbortController().signal)
      .then(() => undefined, (error: unknown) => error);

    expect(isContextGraphAuthorityIndexRetryableError(failure)).toBe(true);
  });

  it('refuses a contract the coverage record says nothing about', async () => {
    const store = seeded({ from: 10, through: 100 });

    const failure = await source(store, OTHER_STORAGE)
      .readPage(10, 100, new AbortController().signal)
      .then(() => undefined, (error: unknown) => error);

    expect(isContextGraphAuthorityIndexRetryableError(failure)).toBe(true);
  });

  it('refuses every read while the scope has no cursor at all', async () => {
    const failure = await source(new MemoryChainEventLogStore())
      .readPage(10, 100, new AbortController().signal)
      .then(() => undefined, (error: unknown) => error);

    expect(isContextGraphAuthorityIndexRetryableError(failure)).toBe(true);
    expect(failure).toMatchObject({ reason: 'log-uncovered' });
  });

  it('answers a block hash from the log before touching the chain', async () => {
    const store = seeded({ from: 10, through: 100 });
    let fallbacks = 0;
    const pageSource = createChainIndexAuthorityPageSource({
      scope: SCOPE,
      store,
      registry: new ChainEventDecoderRegistry()
        .registerContextGraphAuthority(STORAGE, storageInterface),
      contractAddress: STORAGE,
      readBlockHash: async () => { fallbacks += 1; return hash(0xee); },
    });

    expect(await pageSource.readBlockHash(100, new AbortController().signal)).toBe(hash(100));
    expect(fallbacks).toBe(0);
    // An empty block emitted nothing, so only the chain can name it.
    expect(await pageSource.readBlockHash(99, new AbortController().signal)).toBe(hash(0xee));
    expect(fallbacks).toBe(1);
  });
});
