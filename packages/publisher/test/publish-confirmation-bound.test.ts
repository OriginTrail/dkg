import { memoryPublishJournal } from './helpers/publish-journal-fixture.js';
import { fullHistoryCursorPolicy } from '../src/chain-event-cursor-policy.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter, type ChainAdapter, type OnChainPublishResult, type ChainEvent } from '@origintrail-official/dkg-chain';
import { GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, TypedEventBus, createGraphKnowledgeAssetScope,
  decodePublishAck, encodePublishRequest, knowledgeAssetLayerGraphUri, type PublishRequestMsg } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { resolvePublishConfirmationBound, decodePublishConfirmationBound } from '../src/publish-confirmation-bound.js';
import { PublishHandler } from '../src/publish-handler.js';
import { ChainEventLaneRunner } from '../src/chain-event-lane-runner.js';
import { Logger } from '@origintrail-official/dkg-core';
import { ChainEventPoller } from '../src/chain-event-poller.js';
import { computeFlatKCRootV10 } from '../src/merkle.js';
import type { JournalEntry } from '../src/publish-journal.js';
import { makeChain, journalEntry, pendingRegistry, publishPeer, fixtureReceiptBound } from './helpers/chain-event-lane-fixture.js';

const author = '0x' + '11'.repeat(20); const txHash = '0x' + '22'.repeat(32); const root = new Uint8Array(32).fill(7);
const request = { txHash, publisherAddress: author, chainId: 'mock:0', blockNumber: 99_999 } as PublishRequestMsg;
const receipt: OnChainPublishResult = { batchId: 1n, txHash, blockNumber: 42, blockTimestamp: 0,
  publisherAddress: author, startKAId: 1n, endKAId: 1n, merkleRoot: root };
function canonical(answer: OnChainPublishResult) {
  return { ...answer, blockHash: '0x' + 'ab'.repeat(32), txIndex: 0, kaId: answer.batchId, merkleRoot: answer.merkleRoot! };
}
function chain(answer: OnChainPublishResult | null = receipt) {
  return { chainId: 'mock:0', resolvePublishByTxHash: vi.fn(async () => answer),
    resolvePublishTransaction: vi.fn(async () => answer ? { status: 'confirmed', publish: answer, canonicalReceipt: canonical(answer) } : { status: 'not-found' }) } as unknown as ChainAdapter;
}
afterEach(() => vi.useRealTimers());

describe('pending publish receipt bounds', () => {
  it('uses one matching receipt and never the peer-supplied height', async () => {
    const adapter = chain();
    expect(await resolvePublishConfirmationBound(adapter, request, root, 1n, 1n)).toEqual(fixtureReceiptBound(42));
    expect(adapter.resolvePublishTransaction).toHaveBeenCalledWith(txHash, { signal: expect.any(AbortSignal) });
    expect(adapter.resolvePublishByTxHash).not.toHaveBeenCalled();
  });
  it.each([
    { txHash: '0xwrong' }, { publisherAddress: 'wrong' }, { startKAId: 2n }, { endKAId: 2n },
    { merkleRoot: new Uint8Array(32) }, { merkleRoot: undefined }, { blockNumber: -1 },
    { blockNumber: 0 }, { blockNumber: Infinity }, { blockNumber: 1.5 }, { blockNumber: Number.MAX_SAFE_INTEGER + 1 },
  ])('refuses mismatched or invalid receipt evidence %#', async mismatch => {
    expect(await resolvePublishConfirmationBound(chain({ ...receipt, ...mismatch }), request, root, 1n, 1n)).toBeUndefined();
  });
  it('keeps unknown receipts, missing adapters, wrong chains and absent hashes on the historical path', async () => {
    const adapter = chain();
    expect(await resolvePublishConfirmationBound(undefined, request, root, 1n, 1n)).toBeUndefined();
    expect(await resolvePublishConfirmationBound(chain(null), request, root, 1n, 1n)).toBeUndefined();
    expect(await resolvePublishConfirmationBound(adapter, { ...request, txHash: '' }, root, 1n, 1n)).toBeUndefined();
    expect(await resolvePublishConfirmationBound(adapter, { ...request, chainId: 'other' }, root, 1n, 1n)).toBeUndefined();
    expect(adapter.resolvePublishByTxHash).not.toHaveBeenCalled();
  });
  it.each(['pending-awaiting-confirmation', 'confirmed-without-canonical'])('does not freeze an unfinalized receipt into history: %s', async status => {
    const adapter = chain();
    adapter.resolvePublishTransaction = vi.fn(async () => status === 'confirmed-without-canonical'
      ? { status: 'confirmed' as const, publish: receipt } : { status: 'pending-awaiting-confirmation' as const });
    expect(await resolvePublishConfirmationBound(adapter, request, root, 1n, 1n)).toBeUndefined();
  });
  it('bounds an adapter that ignores cancellation without holding publish acceptance', async () => {
    vi.useFakeTimers();
    const adapter = chain(); let signal: AbortSignal | undefined;
    adapter.resolvePublishTransaction = vi.fn((_hash, options) => { signal = options?.signal; return new Promise<never>(() => {}); });
    const pending = resolvePublishConfirmationBound(adapter, request, root, 1n, 1n);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await pending).toBeUndefined(); expect(signal?.aborted).toBe(true);
  });
});

const clearPending = (handler: PublishHandler) => handler.pausePendingExpiry();

const poll = (owner: ChainEventPoller) => (owner as unknown as { poll(): Promise<void> }).poll();

describe('publish confirmation range and journal', () => {
  it('captures a verified bound from a real accepted graph request and restores it from the journal', async () => {
    const ual = `did:dkg:mock:0/${author}/7`; const id = (BigInt(author) << 96n) | 7n;
    const graph = knowledgeAssetLayerGraphUri('cg', MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 1));
    const quads = [{ subject: 'urn:s', predicate: 'urn:p', object: '"v"', graph }];
    const merkleRoot = computeFlatKCRootV10(quads, []);
    let entries: JournalEntry[] = [];
    const journal = { load: async () => entries, save: async (rows: JournalEntry[]) => { entries = rows; } };
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'enabled',
      chainAdapter: chain({ ...receipt, merkleRoot, startKAId: id, endKAId: id }), journal: journal,
    });
    const restored = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'preserve-persisted', journal: journal });
    try {
      const ack = decodePublishAck(await handler.handler(encodePublishRequest({
        ...request, ual, contextGraphId: 'cg', startKAId: id, endKAId: id,
        nquads: new TextEncoder().encode(`<urn:s> <urn:p> "v" <${graph}> .`), kas: [],
        publisherIdentity: new Uint8Array(32), publisherSignatureR: new Uint8Array(), publisherSignatureVs: new Uint8Array(),
        contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, assertionVersion: '1', publicTripleCount: 1,
        privateTripleCount: 0, accessPolicy: 'public', allowedPeers: [],
      }), publishPeer('peer')));
      expect(ack.accepted).toBe(true);
      await handler.pausePendingExpiry(); handler.resumePendingExpiry();
      expect(entries[0].confirmationBlockLowerBound).toBe(42);
      expect(pendingRegistry(handler).confirmationScan.fromBlock).toBe(42);
      expect(await restored.restorePendingPublishes()).toBe(1);
      expect(pendingRegistry(restored).confirmationScan.fromBlock).toBe(42);
    } finally { await clearPending(handler); await clearPending(restored); }
  });

  it('finds a live confirmation more than one fixed lookback behind head', async () => {
    const entry = journalEntry({ confirmationBlockLowerBound: 42 });
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'enabled', journal: memoryPublishJournal({ load: async () => [entry] }) });
    await handler.restorePendingPublishes();
    // This is live accepted evidence with a delayed first scan, not a legacy restart fallback.
    const confirmed = vi.spyOn(handler, 'confirmByMerkleRoot').mockResolvedValue(true);
    const { adapter, filters } = makeChain({ head: 100_000, events: [{ type: 'KCCreated', blockNumber: 42,
      data: { merkleRoot: entry.expectedMerkleRoot, publisherAddress: author, startKAId: '1', endKAId: '1' } }] });
    try {
      await poll(new ChainEventPoller({ chain: adapter, publishHandler: handler }));
      expect(filters[0]).toMatchObject({ fromBlock: 42, toBlock: 9041 });
      expect(confirmed).toHaveBeenCalledOnce();
    } finally { await clearPending(handler); }
  });

  it('rewinds for a later restored publish even if the lane and persisted cursor passed its receipt', async () => {
    let entries = [journalEntry({ confirmationBlockLowerBound: 100 })];
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'enabled', journal: memoryPublishJournal({ load: async () => entries }) });
    const { adapter, filters } = makeChain({ head: 200 });
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler, clock: () => now,
      cursorPersistence: { loadLane: async () => 199, saveLane: async () => {} } });
    let now = 0;
    try {
      await handler.restorePendingPublishes(); await poll(owner);
      expect(filters[0].fromBlock).toBe(100);
      entries = [journalEntry({ ual: 'new-pending', confirmationBlockLowerBound: 50 })];
      await handler.restorePendingPublishes(); now = 12_000; await poll(owner);
      expect(filters[1].fromBlock).toBe(50);
    } finally { await clearPending(handler); }
  });

  it('retains an admission rewind after a live range read fails', async () => {
    let entries = [journalEntry({ confirmationBlockLowerBound: 900 })];
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'enabled', journal: memoryPublishJournal({ load: async () => entries }) });
    let valid = true; let expireNext = false; let now = 0;
    const { adapter, filters } = makeChain({ head: 1_000,
      eventScanLease: () => ({ throughBlockNumber: 1_000, holds: async () => valid }),
      onListen: () => { if (expireNext) { expireNext = false; valid = false; throw new Error('range RPC failed'); } },
      events: [{ type: 'KCCreated', blockNumber: 50, data: { merkleRoot: '0x' + '55'.repeat(32),
        publisherAddress: author, startKAId: '1', endKAId: '1' } }],
    });
    const confirmed = vi.spyOn(handler, 'confirmByMerkleRoot').mockResolvedValue(true);
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler, clock: () => now,
      cursorPersistence: { loadLane: async () => 999, saveLane: async () => {} } });
    try {
      await handler.restorePendingPublishes(); await poll(owner);
      entries = [journalEntry({ ual: 'later-pending', confirmationBlockLowerBound: 50 })];
      await handler.restorePendingPublishes(); now = 12_000; expireNext = true;
      await poll(owner); expect(confirmed).not.toHaveBeenCalled();
      valid = true; now += 60_000; await poll(owner);
      expect(filters.map(filter => filter.fromBlock)).toEqual([900, 50, 50]);
      expect(confirmed).toHaveBeenCalledOnce();
    } finally { await clearPending(handler); }
  });

  it.each(['legacy', 'graph'] as const)('rewinds for live %s acceptance after the same poller advanced', async kind => {
    const id = kind === 'graph' ? (BigInt(author) << 96n) | 7n : 1n;
    const ual = `did:dkg:mock:0/${author}/${kind === 'graph' ? 7 : 1}`;
    const graph = kind === 'graph'
      ? knowledgeAssetLayerGraphUri('cg', MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 1)) : '';
    const quads = [{ subject: 'urn:live-rewind', predicate: 'urn:p', object: '"v"', graph }];
    const merkleRoot = computeFlatKCRootV10(quads, []);
    const { adapter, filters } = makeChain({ head: 200, events: [{ type: 'KCCreated', blockNumber: 50,
      data: { merkleRoot: '0x' + Buffer.from(merkleRoot).toString('hex'), publisherAddress: author,
        startKAId: id.toString(), endKAId: id.toString() } }] });
    adapter.resolvePublishTransaction = chain({ ...receipt, blockNumber: 50, merkleRoot, startKAId: id, endKAId: id }).resolvePublishTransaction;
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'enabled',
      chainAdapter: adapter, journal: memoryPublishJournal({ load: async () => [journalEntry({ confirmationBlockLowerBound: 100 })], save: async () => {} }),
    });
    let now = 0;
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler, clock: () => now });
    const confirmed = vi.spyOn(handler, 'confirmByMerkleRoot');
    try {
      await handler.restorePendingPublishes(); await poll(owner);
      expect(filters[0]).toMatchObject({ fromBlock: 100, toBlock: 200 });
      const ack = decodePublishAck(await handler.handler(encodePublishRequest({
        ...request, ual, contextGraphId: 'cg', startKAId: id, endKAId: id,
        nquads: new TextEncoder().encode(`<urn:live-rewind> <urn:p> "v"${graph ? ` <${graph}>` : ''} .`),
        kas: kind === 'graph' ? [] : [{ tokenId: 1, rootEntity: 'urn:live-rewind', privateTripleCount: 0, privateMerkleRoot: new Uint8Array() }],
        publisherIdentity: new Uint8Array(32), publisherSignatureR: new Uint8Array(), publisherSignatureVs: new Uint8Array(),
        ...(kind === 'graph' ? { contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, assertionVersion: '1',
          publicTripleCount: 1, privateTripleCount: 0, accessPolicy: 'public', allowedPeers: [] } : {}),
      }), publishPeer()));
      expect(ack.accepted).toBe(true);
      expect(pendingRegistry(handler).confirmationScan.fromBlock).toBe(50);
      now = 12_000; await poll(owner);
      expect(filters[1].fromBlock).toBe(50);
      expect(confirmed).toHaveBeenCalledOnce();
      await expect(confirmed.mock.results[0]!.value).resolves.toBe(true);
    } finally { await clearPending(handler); }
  });

  it('finds a transaction re-included before its initial unfinalized receipt', async () => {
    const adapter = chain({ ...receipt, blockNumber: 100 });
    adapter.resolvePublishTransaction = async () => ({ status: 'pending-awaiting-confirmation' });
    const bound = await resolvePublishConfirmationBound(adapter, request, root, 1n, 1n);
    expect(bound).toBeUndefined();
    const entry = journalEntry({ confirmationBlockLowerBound: bound?.blockNumber });
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'enabled', journal: memoryPublishJournal({ load: async () => [entry] }) });
    const canonicalChain = makeChain({ head: 110, events: [{ type: 'KCCreated', blockNumber: 99,
      data: { merkleRoot: entry.expectedMerkleRoot, publisherAddress: entry.expectedPublisherAddress, startKAId: '1', endKAId: '1' } }] });
    try {
      await handler.restorePendingPublishes(); await poll(new ChainEventPoller({ chain: canonicalChain.adapter, publishHandler: handler }));
      expect(canonicalChain.filters[0].fromBlock).toBe(1);
      expect(handler.hasPendingPublishes).toBe(false);
    } finally { await clearPending(handler); await store.close(); }
  });

  it('ignores receipt-only bounds written before canonical evidence was required', async () => {
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => [journalEntry({ confirmationBlockLowerBound: 100, confirmationBoundEvidence: undefined })] }),
    });
    try { await handler.restorePendingPublishes(); expect(pendingRegistry(handler).confirmationScan.fromBlock).toBe(1); }
    finally { await clearPending(handler); }
  });

  it.each(['graph', 'legacy'] as const)('protects newly accepted %s data past TTL, then expires after complete recovery', async kind => {
    vi.useFakeTimers();
    const id = kind === 'graph' ? (BigInt(author) << 96n) | 7n : 1n;
    const ual = `did:dkg:mock:0/${author}/${kind === 'graph' ? 7 : 1}`;
    const graph = kind === 'graph' ? knowledgeAssetLayerGraphUri('cg', MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 1)) : '';
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'enabled' });
    const { adapter } = makeChain({ head: 9_001 });
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    try {
      const ack = decodePublishAck(await handler.handler(encodePublishRequest({
        ...request, ual, contextGraphId: 'cg', startKAId: id, endKAId: id,
        nquads: new TextEncoder().encode(`<urn:live-ttl> <urn:p> "stored"${graph ? ` <${graph}>` : ''} .`),
        kas: kind === 'graph' ? [] : [{ tokenId: 1, rootEntity: 'urn:live-ttl', privateTripleCount: 0, privateMerkleRoot: new Uint8Array() }],
        publisherIdentity: new Uint8Array(32), publisherSignatureR: new Uint8Array(), publisherSignatureVs: new Uint8Array(),
        ...(kind === 'graph' ? { contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, assertionVersion: '1',
          publicTripleCount: 1, privateTripleCount: 0, accessPolicy: 'public', allowedPeers: [] } : {}),
      }), publishPeer()));
      expect(ack.accepted).toBe(true);
      const exists = () => store.query('ASK { GRAPH ?g { <urn:live-ttl> <urn:p> "stored" } }');
      await expect(exists()).resolves.toMatchObject({ value: true });
      await vi.advanceTimersByTimeAsync(3_600_001); await poll(owner);
      expect(handler.hasPendingPublishes).toBe(true); await expect(exists()).resolves.toMatchObject({ value: true });
      await vi.advanceTimersByTimeAsync(60_000); await poll(owner); await vi.advanceTimersByTimeAsync(60_000);
      expect(handler.hasPendingPublishes).toBe(false); await expect(exists()).resolves.toMatchObject({ value: false });
    } finally { await clearPending(handler); await store.close(); }
  });

  it('retains a legacy publish beyond one hour until a high-block chain has been checked', async () => {
    vi.useFakeTimers();
    const entry = journalEntry({ createdAt: Date.now() });
    let rows = [entry];
    const journal = { load: async () => rows, save: async (next: JournalEntry[]) => { rows = next; } };
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'enabled', journal: journal });
    const { adapter } = makeChain({ head: 20_000_000, events: [{ type: 'KCCreated', blockNumber: 19_999_999,
      data: { merkleRoot: entry.expectedMerkleRoot, publisherAddress: entry.expectedPublisherAddress,
        startKAId: '1', endKAId: '1' } }] });
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler,
      cursorPersistence: { loadLane: async () => 19_999_990, saveLane: async () => {} } });
    try {
      await handler.restorePendingPublishes();
      await vi.advanceTimersByTimeAsync(3_600_001);
      expect(handler.hasPendingPublishes).toBe(true);
      await handler.pausePendingExpiry(); handler.resumePendingExpiry();
      // An interrupted recovery survives restart even after its original TTL.
      expect(rows[0].awaitingConfirmationRecovery).toBe(true);
      const restarted = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'preserve-persisted', journal: journal });
      expect(await restarted.restorePendingPublishes()).toBe(1); await clearPending(restarted);
      for (let page = 0; page < 2_223 && handler.hasPendingPublishes; page++) {
        await poll(owner); await vi.advanceTimersByTimeAsync(12_000);
      }
      expect(handler.hasPendingPublishes).toBe(false);
      const result = await store.query(`ASK { GRAPH <did:dkg:context-graph:${entry.contextGraphId}/_meta> { <${entry.ual}> <http://dkg.io/ontology/status> "confirmed" } }`);
      expect(result).toMatchObject({ type: 'boolean', value: true });
    } finally { await clearPending(handler); await store.close(); }
  });

  it('preserves historical progress during later-bound admissions and removals', async () => {
    let entries = [journalEntry()]; let now = 0;
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => entries, save: async () => {} }),
    });
    const original = entries[0];
    const { adapter, filters } = makeChain({ head: 100_000, events: [{ type: 'KCCreated', blockNumber: 50_000,
      data: { merkleRoot: original.expectedMerkleRoot, publisherAddress: original.expectedPublisherAddress,
        startKAId: '1', endKAId: '1' } }] });
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler, clock: () => now });
    const confirmed = vi.spyOn(handler, 'confirmByMerkleRoot');
    try {
      await handler.restorePendingPublishes(); await poll(owner);
      for (let turn = 1; turn <= 6; turn++) {
        entries = [journalEntry({ ual: `new-${turn}`, confirmationBlockLowerBound: 90_000,
          expectedMerkleRoot: '0x' + '99'.repeat(32) })];
        await handler.restorePendingPublishes(); now += 12_000; await poll(owner);
      }
      expect(filters.map(filter => filter.fromBlock)).toEqual([1, 9_001, 18_001, 27_001, 36_001, 45_001, 90_000]);
      expect(confirmed).toHaveBeenCalledOnce();
      await expect(confirmed.mock.results[0]!.value).resolves.toBe(true);
    } finally { await clearPending(handler); }
  });

  it.each(['enabled', 'disabled', 'preserve-persisted'] as const)('normalizes %s recovery at restore, independently of poller construction', async confirmationRecovery => {
    let rows = [journalEntry({ awaitingConfirmationRecovery: true })];
    const save = vi.fn(async (next: JournalEntry[]) => { rows = next; });
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery,
      journal: memoryPublishJournal({ load: async () => rows, save }) });
    try {
      await handler.restorePendingPublishes();
      await handler.pausePendingExpiry(); handler.resumePendingExpiry();
      expect(rows[0].awaitingConfirmationRecovery === true).toBe(confirmationRecovery !== 'disabled');
      const writes = save.mock.calls.length;
      new ChainEventPoller({ chain: new MockChainAdapter(), publishHandler: handler });
      await handler.pausePendingExpiry(); handler.resumePendingExpiry();
      expect(save).toHaveBeenCalledTimes(writes);
      expect(rows[0].awaitingConfirmationRecovery === true).toBe(confirmationRecovery !== 'disabled');
      const registry = pendingRegistry(handler); const payload = registry.get(rows[0].ual)!;
      expect(payload).not.toHaveProperty('awaitingConfirmationRecovery');
      expect(registry.journalSnapshot()[0].awaitingConfirmationRecovery === true).toBe(confirmationRecovery !== 'disabled');
      pendingRegistry(handler).completeRecovery(registry.confirmationScan.revision);
      await handler.pausePendingExpiry();
      expect(registry.get(payload.ual)).toBe(payload);
      expect([...registry.values()]).toEqual([payload]);
      expect([...registry]).toEqual([[payload.ual, payload]]);
      expect(registry.journalSnapshot()[0]).not.toHaveProperty('awaitingConfirmationRecovery');
      expect(rows[0]).not.toHaveProperty('awaitingConfirmationRecovery');
    } finally { await handler.pausePendingExpiry(); }
  });

  it('suspends protected expiry and arms it on recovery after restarting the same handler', async () => {
    vi.useFakeTimers();
    let rows = [journalEntry({ createdAt: Date.now() - 7_200_000, awaitingConfirmationRecovery: true })];
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => { rows = next; } }) });
    // The endpoint refuses the second page, so the recovery is still going on when the node stops.
    let refuses = true;
    const { adapter } = makeChain({ head: 18_000, onListen: ({ fromBlock }) => {
      if (refuses && fromBlock! > 9_000) throw new Error('endpoint busy');
    } });
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    try {
      await handler.restorePendingPublishes(); await owner.start(); await owner.waitForCurrentPoll();
      await vi.advanceTimersByTimeAsync(2);
      expect(handler.hasPendingPublishes).toBe(true);
      expect(vi.getTimerCount()).toBe(1); // only the poll interval; recovery owns expiry release
      await owner.stop();
      expect(vi.getTimerCount()).toBe(0);
      expect(rows[0].awaitingConfirmationRecovery).toBe(true);
      refuses = false;
      await owner.start(); await owner.waitForCurrentPoll();
      await vi.advanceTimersByTimeAsync(80_000);
      expect(handler.hasPendingPublishes).toBe(false);
      await owner.stop();
      expect(rows).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { await owner.stop(); }
  });

  it('preserves eventual expiry with the shipped headless MockChainAdapter', async () => {
    vi.useFakeTimers();
    let rows = [journalEntry({ createdAt: Date.now(), awaitingConfirmationRecovery: true })];
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'disabled',
      journal: memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => { rows = next; } }),
    });
    const owner = new ChainEventPoller({ chain: new MockChainAdapter(), publishHandler: handler });
    try {
      await handler.restorePendingPublishes(); await poll(owner);
      await vi.advanceTimersByTimeAsync(3_600_001);
      expect(handler.hasPendingPublishes).toBe(false);
      await handler.pausePendingExpiry(); handler.resumePendingExpiry();
      expect(rows).toEqual([]);
    } finally { await clearPending(handler); }
  });

  it('retains a publish beyond TTL below its receipt with live-head recovery', async () => {
    vi.useFakeTimers(); let horizon = 100;
    const entry = journalEntry({ createdAt: Date.now(), confirmationBlockLowerBound: 150 });
    let rows = [entry];
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => { rows = next; } }),
    });
    const { adapter, filters } = makeChain({ head: 200,
      eventScanLease: () => ({ throughBlockNumber: horizon, holds: async () => true }),
      events: [{ type: 'KCCreated', blockNumber: 150, data: { merkleRoot: entry.expectedMerkleRoot,
        publisherAddress: entry.expectedPublisherAddress, startKAId: '1', endKAId: '1' } }],
    });
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    try {
      await handler.restorePendingPublishes(); await poll(owner);
      expect(filters[0]).toMatchObject({ fromBlock: 150, toBlock: 200 }); // live fallback covers the missing tail
      horizon = 200; await vi.advanceTimersByTimeAsync(12_000); await poll(owner);
      expect(handler.hasPendingPublishes).toBe(false);
      expect(await store.query(`ASK { GRAPH <did:dkg:context-graph:${entry.contextGraphId}/_meta> { <${entry.ual}> <http://dkg.io/ontology/status> "confirmed" } }`))
        .toMatchObject({ type: 'boolean', value: true });
    } finally { await clearPending(handler); await store.close(); }
  });

  it('expires unmatched pending publishes on an adapter with only a conservative scan lease', async () => {
    vi.useFakeTimers();
    let rows = [journalEntry({ createdAt: Date.now(), awaitingConfirmationRecovery: true, confirmationBlockLowerBound: 150 })];
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'disabled',
      journal: memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => { rows = next; } }),
    });
    const { adapter } = makeChain({ head: 200,
      eventScanLease: () => ({ throughBlockNumber: 100, holds: async () => true }),
    });
    adapter.getBlockNumber = undefined;
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    try {
      await handler.restorePendingPublishes(); await poll(owner);
      await vi.advanceTimersByTimeAsync(3_600_001);
      expect(handler.hasPendingPublishes).toBe(false);
      await handler.pausePendingExpiry(); handler.resumePendingExpiry();
      expect(rows).toEqual([]);
    } finally { await clearPending(handler); }
  });

  it('does not release a newly accepted earlier publish when an older in-flight scan completes', async () => {
    vi.useFakeTimers();
    const ual = `did:dkg:mock:0/${author}/1`;
    const quads = [{ subject: 'urn:inflight', predicate: 'urn:p', object: '"stored"', graph: '' }];
    const merkleRoot = computeFlatKCRootV10(quads, []);
    const store = new OxigraphStore();
    const { adapter, filters } = makeChain({ head: 200, events: [{ type: 'KCCreated', blockNumber: 50,
      data: { merkleRoot: '0x' + Buffer.from(merkleRoot).toString('hex'), publisherAddress: author, startKAId: '1', endKAId: '1' } }] });
    adapter.resolvePublishTransaction = chain({ ...receipt, blockNumber: 50, merkleRoot }).resolvePublishTransaction;
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'enabled', chainAdapter: adapter,
      journal: memoryPublishJournal({ load: async () => [journalEntry({ confirmationBlockLowerBound: 100, createdAt: Date.now() })], save: async () => {} }),
    });
    let entered!: () => void; let release!: () => void;
    const listening = new Promise<void>(resolve => { entered = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    const listen = adapter.listenForEvents.bind(adapter);
    adapter.listenForEvents = async function* (filter) {
      if (filter.fromBlock === 100) { entered(); await released; }
      yield* listen(filter);
    };
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    let scanning: Promise<void> | undefined;
    try {
      await handler.restorePendingPublishes(); scanning = poll(owner); await listening;
      const ack = decodePublishAck(await handler.handler(encodePublishRequest({
        ...request, ual, contextGraphId: 'cg', startKAId: 1n, endKAId: 1n,
        nquads: new TextEncoder().encode('<urn:inflight> <urn:p> "stored" .'),
        kas: [{ tokenId: 1, rootEntity: 'urn:inflight', privateTripleCount: 0, privateMerkleRoot: new Uint8Array() }],
        publisherIdentity: new Uint8Array(32), publisherSignatureR: new Uint8Array(), publisherSignatureVs: new Uint8Array(),
      }), publishPeer()));
      expect(ack.accepted).toBe(true);
      release(); await scanning;
      expect(filters[0]).toMatchObject({ fromBlock: 100, toBlock: 200 });
      await vi.advanceTimersByTimeAsync(3_600_001);
      expect(await store.query('ASK { GRAPH ?g { <urn:inflight> <urn:p> "stored" } }')).toMatchObject({ value: true });
      expect(pendingRegistry(handler).confirmationScan.fromBlock).toBe(50);
      const confirmed = vi.spyOn(handler, 'confirmByMerkleRoot');
      await poll(owner);
      expect(filters[1].fromBlock).toBe(50);
      expect(confirmed).toHaveBeenCalledOnce();
      await expect(confirmed.mock.results[0]!.value).resolves.toBe(true);
    } finally { release(); await scanning; await clearPending(handler); await store.close(); }
  });

  it('allows older unmatched entries to expire despite an admission during every poll', async () => {
    vi.useFakeTimers();
    const original = journalEntry({ createdAt: Date.now(), ual: 'urn:older' });
    let loaded = [original];
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => loaded, save: async () => {} }),
    });
    const { adapter } = makeChain({ head: 200 });
    let admissions = 0;
    adapter.listenForEvents = async function* () {
      loaded = [journalEntry({ createdAt: Date.now(), ual: `urn:new-${++admissions}` })];
      await handler.restorePendingPublishes();
      yield* [];
    };
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    try {
      await handler.restorePendingPublishes();
      for (let i = 0; i < 3; i++) { await poll(owner); await vi.advanceTimersByTimeAsync(12_000); }
      await vi.advanceTimersByTimeAsync(3_600_001);
      const registry = (handler as unknown as { pendingPublishes: { has(key: string): boolean } }).pendingPublishes;
      expect(registry.has('urn:older')).toBe(false);
      expect(registry.has(`urn:new-${admissions}`)).toBe(true);
    } finally { await clearPending(handler); }
  });

  it('protects a behind-cursor admission until the next sweep confirms its earlier event', async () => {
    vi.useFakeTimers();
    const ual = `did:dkg:mock:0/${author}/7`;
    const store = new OxigraphStore();
    const quads = [{ subject: 'urn:behind-cursor', predicate: 'urn:p', object: '"retained"', graph: '' }];
    const merkleRoot = computeFlatKCRootV10(quads, []);
    const { adapter, filters } = makeChain({ head: 18_000, events: [{ type: 'KCCreated', blockNumber: 5_000,
      data: { merkleRoot: '0x' + Buffer.from(merkleRoot).toString('hex'), publisherAddress: author,
        startKAId: '7', endKAId: '7' } }] });
    adapter.resolvePublishTransaction = chain({ ...receipt, blockNumber: 5_000, merkleRoot, startKAId: 7n, endKAId: 7n }).resolvePublishTransaction;
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'enabled', chainAdapter: adapter,
      journal: memoryPublishJournal({ load: async () => [journalEntry()], save: async () => {} }) });
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    const confirmed = vi.spyOn(handler, 'confirmByMerkleRoot');
    try {
      await handler.restorePendingPublishes(); await poll(owner);
      expect(filters[0]).toMatchObject({ fromBlock: 1, toBlock: 9_000 });
      await expect(confirmed.mock.results[0]!.value).resolves.toBe(false);
      const ack = decodePublishAck(await handler.handler(encodePublishRequest({
        ...request, ual, contextGraphId: 'cg', startKAId: 7n, endKAId: 7n,
        nquads: new TextEncoder().encode('<urn:behind-cursor> <urn:p> "retained" .'),
        kas: [{ tokenId: 7, rootEntity: 'urn:behind-cursor', privateTripleCount: 0, privateMerkleRoot: new Uint8Array() }],
        publisherIdentity: new Uint8Array(32), publisherSignatureR: new Uint8Array(), publisherSignatureVs: new Uint8Array(),
      }), publishPeer()));
      expect(ack.accepted).toBe(true);
      await vi.advanceTimersByTimeAsync(12_000); await poll(owner);
      expect(filters[1]).toMatchObject({ fromBlock: 9_001, toBlock: 18_000 });
      await vi.advanceTimersByTimeAsync(3_600_001);
      expect(handler.hasPendingPublishes).toBe(true);
      const exists = () => store.query('ASK { GRAPH ?g { <urn:behind-cursor> <urn:p> "retained" } }');
      await expect(exists()).resolves.toMatchObject({ value: true });
      await poll(owner);
      expect(filters[2]).toMatchObject({ fromBlock: 5_000, toBlock: 13_999 });
      await expect(confirmed.mock.results[1]!.value).resolves.toBe(true);
      expect(handler.hasPendingPublishes).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(exists()).resolves.toMatchObject({ value: true });
    } finally { await clearPending(handler); await store.close(); }
  });

  it('finishes multi-page confirmation and expiry despite unbounded admissions during every page', async () => {
    vi.useFakeTimers();
    const original = journalEntry({ createdAt: Date.now(), ual: `did:dkg:mock:0/${author}/1`, confirmationBlockLowerBound: 50_000 });
    let loaded = [original, journalEntry({ createdAt: Date.now(), ual: 'urn:expire-original', expectedMerkleRoot: '0x' + 'ee'.repeat(32) })];
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => loaded, save: async () => {} }),
    });
    const { adapter, filters } = makeChain({ head: 100_000, events: [{ type: 'KCCreated', blockNumber: 50_000,
      data: { merkleRoot: original.expectedMerkleRoot, publisherAddress: original.expectedPublisherAddress,
        startKAId: '1', endKAId: '1' } }] });
    const listen = adapter.listenForEvents.bind(adapter);
    let admissions = 0;
    adapter.listenForEvents = async function* (filter) {
      loaded = [journalEntry({ createdAt: Date.now(), ual: `urn:continuous-${++admissions}`, expectedMerkleRoot: '0x' + admissions.toString(16).padStart(64, '0') })];
      await handler.restorePendingPublishes();
      yield* listen(filter);
    };
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    const confirmed = vi.spyOn(handler, 'confirmByMerkleRoot');
    try {
      await handler.restorePendingPublishes();
      for (let i = 0; i < 24; i++) { await poll(owner); await vi.advanceTimersByTimeAsync(12_000); }
      expect(filters.some(filter => filter.fromBlock! <= 50_000 && filter.toBlock! >= 50_000)).toBe(true);
      expect(confirmed).toHaveBeenCalled();
      expect((await Promise.all(confirmed.mock.results.map(result => result.value))).some(Boolean)).toBe(true);
      expect(filters.some(filter => filter.toBlock === 100_000)).toBe(true);
      await vi.advanceTimersByTimeAsync(3_600_001);
      const registry = (handler as unknown as { pendingPublishes: { has(key: string): boolean } }).pendingPublishes;
      expect(registry.has(original.ual)).toBe(false);
      expect(registry.has('urn:expire-original')).toBe(false);
      expect(registry.has(`urn:continuous-${admissions}`)).toBe(true);
    } finally { await clearPending(handler); }
  });

  it('finishes recovery through the live path when the index always lags', async () => {
    vi.useFakeTimers(); let head = 200;
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => [journalEntry({ createdAt: Date.now() })], save: async () => {} }),
    });
    const { adapter, filters } = makeChain({ head: 200,
      eventScanLease: () => ({ throughBlockNumber: head - 50, holds: async () => true }),
    });
    adapter.getBlockNumber = async () => head;
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    try {
      await handler.restorePendingPublishes(); await poll(owner);
      expect(filters[0]).toMatchObject({ fromBlock: 1, toBlock: 200 });
      head += 50; await vi.advanceTimersByTimeAsync(12_000); await poll(owner);
      await vi.advanceTimersByTimeAsync(3_600_001);
      expect(handler.hasPendingPublishes).toBe(false);
    } finally { await clearPending(handler); }
  });

  it('holds recovery through a failed live-head read without acquiring an index lease', async () => {
    vi.useFakeTimers(); let reads = 0; let retire = true;
    const entry = journalEntry({ createdAt: Date.now(), rootEntities: ['urn:lease-data'] });
    let rows = [entry]; const events: ChainEvent[] = [];
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => { rows = next; } }),
    });
    const { adapter, filters } = makeChain({ head: 200, events,
      eventScanLease: () => { throw new Error('pending recovery must not acquire an index lease'); },
    });
    adapter.getBlockNumber = async () => { reads++; if (retire) throw new Error('head RPC failed'); return 200; };
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    try {
      await store.insert([{ subject: 'urn:lease-data', predicate: 'urn:p', object: '"retained"',
        graph: `did:dkg:context-graph:${entry.contextGraphId}/data` }]);
      await handler.restorePendingPublishes(); await poll(owner);
      expect(reads).toBe(1);
      expect(filters).toEqual([]);
      await vi.advanceTimersByTimeAsync(3_600_001);
      await handler.pausePendingExpiry(); handler.resumePendingExpiry();
      expect(rows[0].awaitingConfirmationRecovery).toBe(true);
      expect(handler.hasPendingPublishes).toBe(true);
      events.push({ type: 'KCCreated', blockNumber: 150, data: { merkleRoot: entry.expectedMerkleRoot,
        publisherAddress: entry.expectedPublisherAddress, startKAId: '1', endKAId: '1' } });
      retire = false; await poll(owner);
      expect(filters[0]).toMatchObject({ fromBlock: 1, toBlock: 200 });
      await expect(store.query(`ASK { GRAPH <did:dkg:context-graph:${entry.contextGraphId}/_meta> {
        <${entry.ual}> <http://dkg.io/ontology/status> "confirmed" } }`)).resolves.toMatchObject({ value: true });
      expect(handler.hasPendingPublishes).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(store.query('ASK { GRAPH ?g { <urn:lease-data> <urn:p> "retained" } }')).resolves.toMatchObject({ value: true });
    } finally { await clearPending(handler); await store.close(); }
  });

  it.each([
    { bound: 60_000, leased: false, failedHeadRead: false },
    { bound: 50_001, leased: false, failedHeadRead: false },
    { bound: 60_000, leased: true, failedHeadRead: false },
    { bound: 50_001, leased: true, failedHeadRead: false },
    { bound: 60_000, leased: true, failedHeadRead: true },
  ])('keeps advancing after a chain reset below the persisted receipt bound: %j', async ({ bound, leased, failedHeadRead }) => {
    vi.useFakeTimers(); let head = 50_000;
    const entry = journalEntry({ confirmationBlockLowerBound: bound, rootEntities: ['urn:chain-reset'] });
    const unmatched = journalEntry({ ...entry, ual: 'urn:unmatched-reset', expectedMerkleRoot: '0x' + '66'.repeat(32) });
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => [entry, unmatched], save: async () => {} }) });
    const { adapter, filters } = makeChain({ head: () => head,
      eventScanLease: leased ? () => ({ throughBlockNumber: 50_000, holds: async () => true }) : undefined, events: [{ type: 'KCCreated', blockNumber: 40_000,
      data: { merkleRoot: entry.expectedMerkleRoot, publisherAddress: entry.expectedPublisherAddress,
        startKAId: '1', endKAId: '1' } }] });
    if (failedHeadRead) { let reads = 0; adapter.getBlockNumber = async () => { if (++reads === 1) throw new Error('transient head RPC'); return head; }; }
    adapter.isReceiptBlockFinalAndCanonical = async receipt => receipt.blockNumber <= 50_000;
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    try {
      await store.insert([{ subject: 'urn:chain-reset', predicate: 'urn:p', object: '"retained"',
        graph: `did:dkg:context-graph:${entry.contextGraphId}/data` }]);
      await handler.restorePendingPublishes();
      if (failedHeadRead) { await poll(owner); expect(filters).toEqual([]); await vi.advanceTimersByTimeAsync(60_000); }
      for (let page = 0; page < 6; page++) { await poll(owner); await vi.advanceTimersByTimeAsync(12_000); }
      expect(filters.map(filter => [filter.fromBlock, filter.toBlock])).toEqual([
        [1, 9_000], [9_001, 18_000], [18_001, 27_000], [27_001, 36_000], [36_001, 45_000], [45_001, 50_000],
      ]);
      await vi.advanceTimersByTimeAsync(3_600_001);
      // False finality cannot distinguish reset evidence from a lagging RPC.
      expect(handler.hasPendingPublishes).toBe(true);
      head = bound + 1;
      for (let page = 0; page < 3; page++) { await poll(owner); await vi.advanceTimersByTimeAsync(12_000); }
      expect(handler.hasPendingPublishes).toBe(false);
      await expect(store.query('ASK { GRAPH ?g { <urn:chain-reset> <urn:p> "retained" } }')).resolves.toMatchObject({ value: true });
      await expect(store.query(`ASK { GRAPH ?g { <${entry.ual}> <http://dkg.io/ontology/status> "confirmed" } }`))
        .resolves.toMatchObject({ value: true });
    } finally { await owner.stop(); await store.close(); }
  });

  it.each(['live', 'lease', 'lease-head-failure'])('recovers a reset receipt hidden by a lower pending bound: %s', async boundary => {
    vi.useFakeTimers();
    const low = journalEntry({ confirmationBlockLowerBound: 100 });
    const reset = journalEntry({ confirmationBlockLowerBound: 600, ual: 'urn:mixed-reset',
      expectedMerkleRoot: '0x' + '66'.repeat(32), rootEntities: ['urn:mixed-reset-data'] });
    const unmatched = journalEntry({ confirmationBlockLowerBound: 300, ual: 'urn:mixed-unmatched', expectedMerkleRoot: '0x' + '77'.repeat(32) });
    let rows = [low, reset, unmatched];
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => { rows = next; } }) });
    const { adapter, filters } = makeChain({ head: 500,
      eventScanLease: boundary === 'live' ? undefined : () => ({ throughBlockNumber: 500, holds: async () => true }),
      events: ([[reset, 50], [low, 200]] as const).map(([entry, blockNumber]) => ({ type: 'KCCreated', blockNumber,
        data: { merkleRoot: entry.expectedMerkleRoot, publisherAddress: entry.expectedPublisherAddress, startKAId: '1', endKAId: '1' } })) });
    if (boundary === 'lease-head-failure') {
      let reads = 0; adapter.getBlockNumber = async () => { if (++reads === 1) throw new Error('transient head RPC'); return 500; };
    }
    adapter.isReceiptBlockFinalAndCanonical = async receipt => receipt.blockNumber <= 500;
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    try {
      await store.insert([{ subject: 'urn:mixed-reset-data', predicate: 'urn:p', object: '"retained"',
        graph: `did:dkg:context-graph:${reset.contextGraphId}/data` }]);
      await handler.restorePendingPublishes(); await poll(owner);
      if (boundary === 'lease-head-failure') {
        await vi.advanceTimersByTimeAsync(3_600_001);
        expect(rows.find(row => row.ual === reset.ual)?.awaitingConfirmationRecovery).toBe(true);
        await poll(owner);
      }
      expect(filters.at(-1)).toMatchObject({ fromBlock: 1, toBlock: 500 });
      await vi.advanceTimersByTimeAsync(3_600_001);
      // The next snapshot drops the now-confirmed above-head receipt; the
      // remaining unmatched receipt is fully covered and may expire.
      expect(handler.hasPendingPublishes).toBe(true);
      await poll(owner); await vi.advanceTimersByTimeAsync(1);
      expect(handler.hasPendingPublishes).toBe(false);
      await expect(store.query('ASK { GRAPH ?g { <urn:mixed-reset-data> <urn:p> "retained" } }')).resolves.toMatchObject({ value: true });
      await expect(store.query(`ASK { GRAPH ?g { <${reset.ual}> <http://dkg.io/ontology/status> "confirmed" } }`))
        .resolves.toMatchObject({ value: true });
    } finally { await owner.stop(); await store.close(); }
  });

  it('releases expiration only after the current admission revision reaches the head', async () => {
    vi.useFakeTimers();
    let rows = [journalEntry({ createdAt: Date.now() })];
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => { rows = next; } }),
    });
    const { adapter } = makeChain({ head: 9_001 });
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    try {
      await handler.restorePendingPublishes();
      const admission = pendingRegistry(handler).confirmationScan;
      pendingRegistry(handler).completeRecovery(admission.revision - 1);
      await vi.advanceTimersByTimeAsync(3_600_001);
      expect(handler.hasPendingPublishes).toBe(true);
      await poll(owner);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(handler.hasPendingPublishes).toBe(true);
      await poll(owner);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(handler.hasPendingPublishes).toBe(false);
      expect(pendingRegistry(handler).confirmationScan.revision).toBe(admission.revision);
      await handler.pausePendingExpiry(); handler.resumePendingExpiry();
      expect(rows).toEqual([]);
    } finally { await clearPending(handler); }
  });

  it.each([undefined, NaN, -1, 1.5])('falls back to paged history for unknown/invalid persisted bound %s', async bound => {
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => [journalEntry({ confirmationBlockLowerBound: bound })] }),
    });
    try {
      await handler.restorePendingPublishes(); expect(pendingRegistry(handler).confirmationScan.fromBlock).toBe(1);
      const { adapter, filters } = makeChain({ head: 100_000 });
      await poll(new ChainEventPoller({ chain: adapter, publishHandler: handler }));
      expect(filters[0]).toMatchObject({ fromBlock: 1, toBlock: 9000 });
    } finally { await clearPending(handler); }
  });
});

describe('confirmation evidence and strategy ownership', () => {
  it('decodes only marked valid bounds at the persistence boundary', () => {
    expect(decodePublishConfirmationBound(journalEntry({ confirmationBlockLowerBound: 42 })))
      .toEqual(fixtureReceiptBound(42));
    for (const confirmationBoundEvidence of [undefined, 'receipt-only', 'canonical-transaction-v1']) {
      expect(decodePublishConfirmationBound({ ...journalEntry({ confirmationBlockLowerBound: 42 }), confirmationBoundEvidence })).toBeUndefined();
    }
    for (const confirmationBlockLowerBound of [undefined, '42', 0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(decodePublishConfirmationBound({ ...journalEntry({ confirmationBlockLowerBound: 42 }), confirmationBlockLowerBound })).toBeUndefined();
    }
  });
  it.each([false, true])('full-history observer=%s preserves the leased scan boundary', async observe => {
    const caughtUp = vi.fn();
    const { adapter, filters } = makeChain({ head: 200,
      eventScanLease: { throughBlockNumber: 150, holds: async () => true } });
    const runner = new ChainEventLaneRunner({ chain: adapter, maxRange: 9000, clock: () => 0,
      log: new Logger('ConfirmationRecoveryTest'), lanes: [{ name: 'allocatorReconcile', enabled: () => true,
        eventTypes: () => ['KnowledgeAssetCreated'], cadenceMs: 0, dispatch: async () => {},
        cursorPolicy: () => fullHistoryCursorPolicy({ legacyAggregateCursor: false,
          ...(observe ? { onCaughtUp: caughtUp } : {}) }) }] });
    await runner.poll();
    expect(filters).toHaveLength(1);
    expect(filters[0]).toMatchObject({ fromBlock: 1, toBlock: 150 });
    expect(caughtUp).toHaveBeenCalledTimes(observe ? 1 : 0);
  });
});
