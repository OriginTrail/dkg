import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { TypedEventBus } from '@origintrail-official/dkg-core';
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
  onListen?: (filter: EventFilter) => void;
  onHead?: () => void;
}

export function makeChain({ head, eventScanLease, events = [], onListen, onHead }: ChainFixtureOptions): {
  adapter: ChainAdapter;
  filters: EventFilter[];
} {
  const filters: EventFilter[] = [];
  const adapter = {
    chainId: 'mock:0',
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
      onListen?.(f);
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

export function markPending(handler: PublishHandler, restoredFromJournal: boolean, confirmationBlockLowerBound?: number): void {
  (handler as unknown as { pendingPublishes: Map<string, unknown> }).pendingPublishes.set(
    restoredFromJournal ? 'restored' : 'live',
    { expectedMerkleRoot: new Uint8Array(32), restoredFromJournal, confirmationBound: confirmationBlockLowerBound === undefined ? undefined
      : { kind: 'canonical-transaction-v1', blockNumber: confirmationBlockLowerBound } },
  );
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
    ...(overrides.confirmationBlockLowerBound !== undefined ? { confirmationBoundEvidence: 'canonical-transaction-v1' as const } : {}),
    ...overrides,
  };
}
