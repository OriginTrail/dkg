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
        if (mode === 'timeout') await vi.advanceTimersByTimeAsync(4_000);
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

  it.each([true, false])('holds an above-head receipt when finality returns %s until the endpoint catches up', async finalityWhileLagging => {
    vi.useFakeTimers(); let head = 100;
    const entry = journalEntry({ confirmationBlockLowerBound: 150, rootEntities: ['urn:lagging-head'], createdAt: Date.now() - 7_200_000 });
    let rows = [entry]; const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => { rows = next; } }) });
    const { adapter, filters } = makeChain({ head: () => head,
      events: [{ type: 'KCCreated', blockNumber: 150, data: { merkleRoot: entry.expectedMerkleRoot,
        publisherAddress: entry.expectedPublisherAddress, startKAId: '1', endKAId: '1' } }] });
    // The EVM adapter returns false for missing blocks/insufficient depth too.
    adapter.isReceiptBlockFinalAndCanonical = async () => head >= 150 || finalityWhileLagging;
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    try {
      await store.insert([{ subject: 'urn:lagging-head', predicate: 'urn:p', object: '"retained"',
        graph: `did:dkg:context-graph:${entry.contextGraphId}/data` }]);
      await handler.restorePendingPublishes(); await poll(owner);
      await vi.advanceTimersByTimeAsync(3_600_001);
      expect(handler.hasPendingPublishes).toBe(true);
      expect(rows[0].awaitingConfirmationRecovery).toBe(true);
      expect(filters).toEqual(finalityWhileLagging ? [] : [expect.objectContaining({ fromBlock: 1, toBlock: 100 })]);
      head = 200; await poll(owner);
      expect(filters.at(-1)).toMatchObject({ fromBlock: finalityWhileLagging ? 150 : 101, toBlock: 200 });
      expect(handler.hasPendingPublishes).toBe(false);
      await expect(store.query('ASK { GRAPH ?g { <urn:lagging-head> <urn:p> "retained" } }')).resolves.toMatchObject({ value: true });
    } finally { await owner.stop(); await store.close(); }
  });

  it.each(['noncanonical', 'rpc-error', 'timeout', 'unsupported'] as const)(
    'keeps a higher canonical receipt protected when another receipt forces genesis: %s', async failure => {
      vi.useFakeTimers(); let head = 100;
      const old = journalEntry({ confirmationBlockLowerBound: 50, createdAt: Date.now() - 7_200_000 });
      const higher = journalEntry({ confirmationBlockLowerBound: 150, ual: 'urn:higher-receipt',
        expectedMerkleRoot: '0x' + '66'.repeat(32), rootEntities: ['urn:higher-data'], createdAt: old.createdAt });
      let rows = [old, higher]; const store = new OxigraphStore();
      const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'enabled',
        journal: memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => { rows = next; } }) });
      const { adapter, filters } = makeChain({ head: () => head,
        events: ([[old, 40], [higher, 150]] as const).map(([entry, blockNumber]) => ({ type: 'KCCreated', blockNumber,
          data: { merkleRoot: entry.expectedMerkleRoot, publisherAddress: entry.expectedPublisherAddress, startKAId: '1', endKAId: '1' } })) });
      adapter.isReceiptBlockFinalAndCanonical = failure === 'unsupported' ? undefined : async receipt => {
        if (receipt.blockNumber === 150) return true;
        if (failure === 'rpc-error') throw new Error('old receipt RPC failed');
        if (failure === 'timeout') return new Promise<boolean>(() => {});
        return false;
      };
      const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
      try {
        await store.insert([{ subject: 'urn:higher-data', predicate: 'urn:p', object: '"retained"',
          graph: `did:dkg:context-graph:${higher.contextGraphId}/data` }]);
        await handler.restorePendingPublishes();
        const scanning = poll(owner);
        if (failure === 'timeout') await vi.advanceTimersByTimeAsync(4_000);
        await scanning; await vi.advanceTimersByTimeAsync(1);
        expect(filters[0]).toMatchObject({ fromBlock: 1, toBlock: 100 });
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ ual: higher.ual, awaitingConfirmationRecovery: true });
        await expect(store.query(`ASK { GRAPH ?g { <${old.ual}> <http://dkg.io/ontology/status> "confirmed" } }`))
          .resolves.toMatchObject({ value: true });
        head = 200; await vi.advanceTimersByTimeAsync(12_000); await poll(owner);
        expect(filters[1]).toMatchObject({ fromBlock: 101, toBlock: 200 });
        expect(handler.hasPendingPublishes).toBe(false);
        await expect(store.query('ASK { GRAPH ?g { <urn:higher-data> <urn:p> "retained" } }')).resolves.toMatchObject({ value: true });
      } finally { await owner.stop(); await store.close(); }
    },
  );

  it.each(['false', 'rpc-error'] as const)('stops canonicality reads after the first %s result', async failure => {
    const { adapter } = makeChain({ head: 200 });
    const validate = vi.fn(async () => { if (failure === 'rpc-error') throw new Error('unavailable'); return false; });
    adapter.isReceiptBlockFinalAndCanonical = validate;
    await revalidatePublishConfirmationBounds(adapter, [fixtureReceiptBound(50), fixtureReceiptBound(150)]);
    expect(validate).toHaveBeenCalledTimes(1);
  });

  it('deduplicates identical receipt identities within one canonicality pass', async () => {
    const { adapter } = makeChain({ head: 200 });
    const validate = vi.fn(async () => true); adapter.isReceiptBlockFinalAndCanonical = validate;
    await revalidatePublishConfirmationBounds(adapter, [fixtureReceiptBound(50), fixtureReceiptBound(50), fixtureReceiptBound(150)]);
    expect(validate).toHaveBeenCalledTimes(2);
  });

  it('completes genesis fallback using only the height guard and cancellation', async () => {
    const { adapter } = makeChain({ head: 100 });
    const validate = vi.fn(async () => false); adapter.isReceiptBlockFinalAndCanonical = validate;
    const release = vi.fn();
    const policy = pendingConfirmationRecovery({ fromBlock: 150, revision: 1,
      receiptBounds: [fixtureReceiptBound(150)], fromBlockAfter: () => undefined }, release, adapter, async () => {});
    const prepared = await policy.prepare(new ChainEventCursorSnapshot(), 100, createOperationContext('publish'));
    expect(prepared.cursor.lastBlock).toBe(0); expect(validate).toHaveBeenCalledTimes(1);
    validate.mockClear();
    await policy.complete!(prepared.cursor.withBlock(100));
    expect(release).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
    const controller = new AbortController(); controller.abort();
    await expect(policy.complete!(prepared.cursor.withBlock(200), controller.signal)).rejects.toThrow();
    expect(release).not.toHaveBeenCalled();
    await policy.complete!(prepared.cursor.withBlock(200));
    expect(release).toHaveBeenCalledExactlyOnceWith(1);
    expect(validate).not.toHaveBeenCalled();
  });

  it.each(['prepare', 'completion', 'past-head', 'head-lag'] as const)('awaits durable protection before a %s recovery transition', async phase => {
    const { adapter } = makeChain({ head: 200 });
    let canonical = true; adapter.isReceiptBlockFinalAndCanonical = async () => canonical;
    let unblock!: () => void;
    const writing = new Promise<void>(resolve => { unblock = resolve; });
    const protect = vi.fn(() => writing);
    const policy = pendingConfirmationRecovery({ fromBlock: 100, revision: 1,
      receiptBounds: [fixtureReceiptBound(100)], fromBlockAfter: () => undefined }, () => {}, adapter, protect);
    const prepared = await policy.prepare(new ChainEventCursorSnapshot(), 200, createOperationContext('publish'));
    const completed = await policy.complete!(prepared.cursor.withBlock(200));
    canonical = phase === 'head-lag';
    const pending = phase === 'head-lag'
      ? Promise.resolve(policy.prepare(completed, 50, createOperationContext('publish'))).then(result => result.cursor)
      : phase === 'prepare'
      ? Promise.resolve(policy.prepare(completed, 200, createOperationContext('publish'))).then(result => result.cursor)
      : phase === 'completion' ? Promise.resolve(policy.complete!(completed))
        : Promise.resolve(policy.resetPastHead(completed, 50));
    let settled = false; void pending.then(() => { settled = true; }, () => { settled = true; });
    const deferred = phase === 'head-lag' ? expect(pending).rejects.toThrow('ahead of the sampled chain head') : undefined;
    try {
      await vi.waitFor(() => expect(protect).toHaveBeenCalledExactlyOnceWith(1));
      expect(settled).toBe(false);
      unblock();
      if (deferred) await deferred; else expect((await pending).lastBlock).toBe(0);
    } finally { unblock(); await pending.catch(() => {}); }
  });

  it('does not release recovery if cancellation wins the completion await', async () => {
    const { adapter } = makeChain({ head: 110 });
    const release = vi.fn();
    const policy = pendingConfirmationRecovery({ fromBlock: 1, revision: 1,
      receiptBounds: [], fromBlockAfter: () => undefined }, release, adapter, async () => {});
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
