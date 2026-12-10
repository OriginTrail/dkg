import { pendingConfirmationRecovery } from '../src/pending-confirmation-scan.js';
import { ChainEventCursorSnapshot } from '../src/chain-event-cursor-state.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TypedEventBus, createOperationContext } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { ChainEventPoller } from '../src/chain-event-poller.js';
import { PublishHandler } from '../src/publish-handler.js';
import { revalidatePublishConfirmationBounds } from '../src/publish-confirmation-bound.js';
import type { JournalEntry } from '../src/publish-journal.js';
import { fixtureReceiptBound, journalEntry, makeChain } from './helpers/chain-event-lane-fixture.js';
import { memoryPublishJournal } from './helpers/publish-journal-fixture.js';

const poll = (owner: ChainEventPoller) => (owner as unknown as { poll(): Promise<void> }).poll();
afterEach(() => vi.useRealTimers());

describe('receipt identity across confirmation recovery', () => {
  it.each(['before-scan', 'during-scan', 'unsupported', 'rpc-failure', 'timeout', 'legacy'] as const)(
    'finds re-inclusion below a saved height with the head still above it: %s', async mode => {
      vi.useFakeTimers();
      const entry = journalEntry({ confirmationBlockLowerBound: 100, rootEntities: ['urn:reorg-data'],
        ...(mode === 'legacy' ? { confirmationBoundEvidence: 'canonical-transaction-v1' as const,
          confirmationTransactionHash: undefined, confirmationBlockHash: undefined } : {}) });
      let rows = [entry];
      const store = new OxigraphStore();
      const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'enabled',
        journal: memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => { rows = next; } }) });
      let originalBlockCanonical = mode === 'during-scan';
      const { adapter, filters } = makeChain({ head: 110,
        onListen: () => { originalBlockCanonical = false; },
        events: [{ type: 'KCCreated', blockNumber: 99, data: { merkleRoot: entry.expectedMerkleRoot,
          publisherAddress: entry.expectedPublisherAddress, startKAId: '1', endKAId: '1' } }] });
      const acquire = vi.fn(async () => { throw new Error('recovery must bypass the index'); });
      adapter.acquireEventScanHorizonLease = acquire;
      const validate = vi.fn(async () => {
        if (mode === 'rpc-failure') throw new Error('finality RPC failed');
        if (mode === 'timeout') return new Promise<boolean>(() => {});
        return originalBlockCanonical;
      });
      adapter.isReceiptBlockFinalAndCanonical = mode === 'unsupported' ? undefined : validate;
      const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
      try {
        await store.insert([{ subject: 'urn:reorg-data', predicate: 'urn:p', object: '"retained"',
          graph: `did:dkg:context-graph:${entry.contextGraphId}/data` }]);
        await handler.restorePendingPublishes();
        const scanning = poll(owner);
        if (mode === 'timeout') await vi.advanceTimersByTimeAsync(2_000);
        await scanning;
        if (mode === 'during-scan') {
          expect(filters[0]).toMatchObject({ fromBlock: 100, toBlock: 110 });
          await vi.advanceTimersByTimeAsync(3_600_001);
          expect(rows[0].awaitingConfirmationRecovery).toBe(true);
          expect(handler.hasPendingPublishes).toBe(true);
          await poll(owner);
        }
        expect(acquire).not.toHaveBeenCalled();
        expect(filters.at(-1)).toMatchObject({ fromBlock: 1, toBlock: 110 });
        if (mode !== 'unsupported' && mode !== 'legacy') {
          expect(validate).toHaveBeenCalledWith(expect.objectContaining(fixtureReceiptBound(100)), { signal: expect.any(AbortSignal) });
        }
        await vi.advanceTimersByTimeAsync(3_600_001);
        expect(handler.hasPendingPublishes).toBe(false);
        await expect(store.query('ASK { GRAPH ?g { <urn:reorg-data> <urn:p> "retained" } }')).resolves.toMatchObject({ value: true });
        await expect(store.query(`ASK { GRAPH ?g { <${entry.ual}> <http://dkg.io/ontology/status> "confirmed" } }`))
          .resolves.toMatchObject({ value: true });
      } finally { await owner.stop(); await store.close(); }
    },
  );

  it('holds a canonical receipt above a lagging sampled head until that head catches up', async () => {
    vi.useFakeTimers(); let head = 100;
    const entry = journalEntry({ confirmationBlockLowerBound: 150, rootEntities: ['urn:lagging-head'] });
    let rows = [entry]; const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => { rows = next; } }) });
    const { adapter, filters } = makeChain({ head: () => head,
      events: [{ type: 'KCCreated', blockNumber: 150, data: { merkleRoot: entry.expectedMerkleRoot,
        publisherAddress: entry.expectedPublisherAddress, startKAId: '1', endKAId: '1' } }] });
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    try {
      await store.insert([{ subject: 'urn:lagging-head', predicate: 'urn:p', object: '"retained"',
        graph: `did:dkg:context-graph:${entry.contextGraphId}/data` }]);
      await handler.restorePendingPublishes(); await poll(owner);
      await vi.advanceTimersByTimeAsync(3_600_001);
      expect(handler.hasPendingPublishes).toBe(true);
      expect(rows[0].awaitingConfirmationRecovery).toBe(true);
      expect(filters).toEqual([]);
      head = 200; await poll(owner);
      expect(filters[0]).toMatchObject({ fromBlock: 150, toBlock: 200 });
      expect(handler.hasPendingPublishes).toBe(false);
      await expect(store.query('ASK { GRAPH ?g { <urn:lagging-head> <urn:p> "retained" } }')).resolves.toMatchObject({ value: true });
    } finally { await owner.stop(); await store.close(); }
  });

  it('does not release recovery if cancellation wins the completion await', async () => {
    const { adapter } = makeChain({ head: 110 });
    const release = vi.fn();
    const policy = pendingConfirmationRecovery({ fromBlock: 1, revision: 1, highestReceiptBlock: 0,
      receiptBounds: [], fromBlockAfter: () => undefined }, release, adapter);
    const prepared = await policy.prepare(new ChainEventCursorSnapshot(), 110, createOperationContext('publish'));
    const controller = new AbortController();
    const completed = policy.complete!(prepared.cursor.withBlock(110), controller.signal);
    controller.abort();
    await expect(completed).rejects.toThrow();
    expect(release).not.toHaveBeenCalled();
  });

  it('cancels an unresponsive identity read without leaking the validation timer', async () => {
    vi.useFakeTimers();
    const { adapter } = makeChain({ head: 110 });
    adapter.isReceiptBlockFinalAndCanonical = () => new Promise<boolean>(() => {});
    const controller = new AbortController();
    const validating = revalidatePublishConfirmationBounds(adapter, [fixtureReceiptBound(100)], controller.signal);
    const rejected = expect(validating).rejects.toThrow();
    controller.abort();
    await rejected;
    expect(vi.getTimerCount()).toBe(0);
  });
});
