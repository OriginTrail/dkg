import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChainAdapter, OnChainPublishResult } from '@origintrail-official/dkg-chain';
import { GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, TypedEventBus, createGraphKnowledgeAssetScope,
  decodePublishAck, encodePublishRequest, knowledgeAssetLayerGraphUri, type PublishRequestMsg } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { resolvePublishConfirmationBound } from '../src/publish-confirmation-bound.js';
import { PublishHandler } from '../src/publish-handler.js';
import { ChainEventPoller } from '../src/chain-event-poller.js';
import { computeFlatKCRootV10 } from '../src/merkle.js';
import type { JournalEntry } from '../src/publish-journal.js';
import { makeChain, journalEntry } from './helpers/chain-event-lane-fixture.js';

const author = '0x' + '11'.repeat(20); const txHash = '0x' + '22'.repeat(32); const root = new Uint8Array(32).fill(7);
const request = { txHash, publisherAddress: author, chainId: 'mock:0', blockNumber: 99_999 } as PublishRequestMsg;
const receipt: OnChainPublishResult = { batchId: 1n, txHash, blockNumber: 42, blockTimestamp: 0,
  publisherAddress: author, startKAId: 1n, endKAId: 1n, merkleRoot: root };
function chain(answer: OnChainPublishResult | null = receipt) {
  return { chainId: 'mock:0', resolvePublishByTxHash: vi.fn(async () => answer) } as unknown as ChainAdapter;
}
afterEach(() => vi.useRealTimers());

describe('pending publish receipt bounds', () => {
  it('uses one matching receipt and never the peer-supplied height', async () => {
    const adapter = chain();
    expect(await resolvePublishConfirmationBound(adapter, request, root, 1n, 1n)).toBe(42);
    expect(adapter.resolvePublishByTxHash).toHaveBeenCalledWith(txHash, { signal: expect.any(AbortSignal), skipBlockTimestamp: true });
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
  it('bounds an adapter that ignores cancellation without holding publish acceptance', async () => {
    vi.useFakeTimers();
    const adapter = chain(); let signal: AbortSignal | undefined;
    adapter.resolvePublishByTxHash = vi.fn((_hash, options) => { signal = options?.signal; return new Promise(() => {}); });
    const pending = resolvePublishConfirmationBound(adapter, request, root, 1n, 1n);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await pending).toBeUndefined(); expect(signal?.aborted).toBe(true);
  });
});

function clearPending(handler: PublishHandler) {
  for (const item of (handler as unknown as { pendingPublishes: Map<string, { timeout: ReturnType<typeof setTimeout> }> }).pendingPublishes.values()) clearTimeout(item.timeout);
}
const poll = (owner: ChainEventPoller) => (owner as unknown as { poll(): Promise<void> }).poll();

describe('publish confirmation range and journal', () => {
  it('captures a verified bound from a real accepted graph request and restores it from the journal', async () => {
    const ual = `did:dkg:mock:0/${author}/7`; const id = (BigInt(author) << 96n) | 7n;
    const graph = knowledgeAssetLayerGraphUri('cg', MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 1));
    const quads = [{ subject: 'urn:s', predicate: 'urn:p', object: '"v"', graph }];
    const merkleRoot = computeFlatKCRootV10(quads, []);
    let entries: JournalEntry[] = [];
    const journal = { load: async () => entries, save: async (rows: JournalEntry[]) => { entries = rows; } };
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), {
      chainAdapter: chain({ ...receipt, merkleRoot, startKAId: id, endKAId: id }), journal: journal as never,
    });
    const restored = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { journal: journal as never });
    try {
      const ack = decodePublishAck(await handler.handlePublish(encodePublishRequest({
        ...request, ual, contextGraphId: 'cg', startKAId: id, endKAId: id,
        nquads: new TextEncoder().encode(`<urn:s> <urn:p> "v" <${graph}> .`), kas: [],
        publisherIdentity: new Uint8Array(32), publisherSignatureR: new Uint8Array(), publisherSignatureVs: new Uint8Array(),
        contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, assertionVersion: '1', publicTripleCount: 1,
        privateTripleCount: 0, accessPolicy: 'public', allowedPeers: [],
      }), 'peer'));
      expect(ack.accepted).toBe(true);
      await (handler as unknown as { journalWriteQueue: Promise<void> }).journalWriteQueue;
      expect(entries[0].confirmationBlockLowerBound).toBe(42);
      expect(handler.pendingConfirmationScan.fromBlock).toBe(42);
      expect(await restored.restorePendingPublishes()).toBe(1);
      expect(restored.pendingConfirmationScan.fromBlock).toBe(42);
    } finally { clearPending(handler); clearPending(restored); }
  });

  it('finds a live confirmation more than one fixed lookback behind head', async () => {
    const entry = journalEntry({ confirmationBlockLowerBound: 42 });
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { journal: { load: async () => [entry] } as never });
    await handler.restorePendingPublishes();
    // This is live accepted evidence with a delayed first scan, not a legacy restart fallback.
    for (const value of (handler as unknown as { pendingPublishes: Map<string, { restoredFromJournal: boolean }> }).pendingPublishes.values()) value.restoredFromJournal = false;
    const confirmed = vi.spyOn(handler, 'confirmByMerkleRoot').mockResolvedValue(true);
    const { adapter, filters } = makeChain({ head: 100_000, events: [{ type: 'KCCreated', blockNumber: 42,
      data: { merkleRoot: entry.expectedMerkleRoot, publisherAddress: author, startKAId: '1', endKAId: '1' } }] });
    try {
      await poll(new ChainEventPoller({ chain: adapter, publishHandler: handler }));
      expect(filters[0]).toMatchObject({ fromBlock: 42, toBlock: 9041 });
      expect(confirmed).toHaveBeenCalledOnce();
    } finally { clearPending(handler); }
  });

  it('rewinds for a later accepted publish even if the lane and persisted cursor passed its receipt', async () => {
    let entries = [journalEntry({ confirmationBlockLowerBound: 100 })];
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), { journal: { load: async () => entries } as never });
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
    } finally { clearPending(handler); }
  });

  it.each([undefined, NaN, -1, 1.5])('falls back to paged history for unknown/invalid persisted bound %s', async bound => {
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), {
      journal: { load: async () => [journalEntry({ confirmationBlockLowerBound: bound })] } as never,
    });
    try {
      await handler.restorePendingPublishes(); expect(handler.pendingConfirmationScan.fromBlock).toBe(1);
      const { adapter, filters } = makeChain({ head: 100_000 });
      await poll(new ChainEventPoller({ chain: adapter, publishHandler: handler }));
      expect(filters[0]).toMatchObject({ fromBlock: 1, toBlock: 9000 });
    } finally { clearPending(handler); }
  });
});
