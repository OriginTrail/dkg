import { afterEach } from 'vitest';
import type { PendingPublishRegistry, PendingPublish } from '../../src/pending-publish.js';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { TypedEventBus, type PeerId } from '@origintrail-official/dkg-core';
import type {
  ChainAdapter,
  ChainEvent,
  EventFilter,
  EventScanHorizonLease,
} from '@origintrail-official/dkg-chain';
import { PublishHandler } from '../../src/publish-handler.js';
import type { JournalEntry } from '../../src/publish-journal.js';

interface ChainFixtureOptions {
  head: number | (() => number);
  eventScanLease?: EventScanHorizonLease | ((
    eventTypes: readonly string[],
  ) => EventScanHorizonLease | undefined | Promise<EventScanHorizonLease | undefined>);
  events?: readonly ChainEvent[];
  /** Runs before a page is served; the page waits for a promise it returns. */
  onListen?: (filter: EventFilter) => void | Promise<void>;
  onHead?: () => void;
}

export function makeChain({ head, eventScanLease, events = [], onListen, onHead }: ChainFixtureOptions): {
  adapter: ChainAdapter;
  filters: EventFilter[];
} {
  const filters: EventFilter[] = [];
  const adapter = {
    chainId: 'mock:0',
    isReceiptBlockFinalAndCanonical: async () => true,
    getBlockNumber: async () => {
      onHead?.();
      return typeof head === 'function' ? head() : head;
    },
    ...(eventScanLease === undefined ? {} : {
      acquireEventScanHorizonLease: async (eventTypes: readonly string[]) =>
        typeof eventScanLease === 'function'
          ? eventScanLease(eventTypes)
          : eventScanLease,
    }),
    listenForEvents: async function* (f: EventFilter): AsyncIterable<ChainEvent> {
      filters.push(f);
      await onListen?.(f);
      const fromBlock = f.fromBlock ?? 0;
      const toBlock = f.toBlock ?? Number.MAX_SAFE_INTEGER;
      for (const evt of events) {
        if (f.eventTypes.includes(evt.type) && evt.blockNumber >= fromBlock && evt.blockNumber <= toBlock) {
          yield evt;
        }
      }
    },
  } as unknown as ChainAdapter;
  return { adapter, filters };
}

export function makeHandler(): PublishHandler {
  return new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'enabled' });
}

const pendingFixtureHandlers = new Set<PublishHandler>();
afterEach(async () => {
  await Promise.all([...pendingFixtureHandlers].map(handler => handler.pausePendingExpiry()));
  pendingFixtureHandlers.clear();
});

/** Test-only access retains the production registry type and admission contract. */
export function pendingRegistry(handler: PublishHandler): PendingPublishRegistry {
  return (handler as unknown as { pendingPublishes: PendingPublishRegistry }).pendingPublishes;
}

export async function markPending(handler: PublishHandler, restoredFromJournal: boolean, confirmationBlockLowerBound?: number): Promise<void> {
  const registry = pendingRegistry(handler);
  const ual = restoredFromJournal ? 'restored' : 'live';
  const pending: PendingPublish = {
    ual, contextGraphId: 'contextGraph-1', dataQuads: [], metadataQuads: [],
    expectedPublisherAddress: '0x' + '11'.repeat(20), expectedMerkleRoot: new Uint8Array(32),
    expectedStartKAId: 1n, expectedEndKAId: 1n, expectedChainId: 'mock:0', rootEntities: [],
    createdAt: Date.now(), restoredFromJournal,
    confirmationBound: confirmationBlockLowerBound === undefined ? undefined
      : fixtureReceiptBound(confirmationBlockLowerBound),
  };
  await registry.admit(ual, async accept => { accept(pending, async () => {}); }, pending);
  pendingFixtureHandlers.add(handler);
}

export function journalEntry(overrides: Partial<JournalEntry> = {}): JournalEntry {
  return {
    ual: 'did:dkg:mock:0/0xa1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1/1',
    contextGraphId: 'contextGraph-1',
    expectedPublisherAddress: '0x' + 'a1'.repeat(20),
    expectedMerkleRoot: '0x' + '55'.repeat(32),
    expectedStartKAId: '1',
    expectedEndKAId: '1',
    expectedChainId: 'mock:0',
    rootEntities: [],
    createdAt: Date.now(),
    ...(overrides.confirmationBlockLowerBound !== undefined ? { confirmationBoundEvidence: 'canonical-transaction-v2' as const,
      confirmationTransactionHash: '0x' + '22'.repeat(32), confirmationBlockHash: '0x' + 'ab'.repeat(32) } : {}),
    ...overrides,
  };
}

export function publishPeer(id = 'peer'): PeerId {
  return { toString: () => id, toBytes: () => new TextEncoder().encode(id) };
}

export function fixtureReceiptBound(blockNumber: number) {
  return { kind: 'canonical-transaction-v2' as const, blockNumber, chainId: 'mock:0',
    txHash: '0x' + '22'.repeat(32), blockHash: '0x' + 'ab'.repeat(32) };
}
