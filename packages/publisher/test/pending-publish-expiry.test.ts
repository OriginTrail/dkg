import { memoryPublishJournal } from './helpers/publish-journal-fixture.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { TypedEventBus, decodePublishAck, decodePublishRequest, encodePublishRequest } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { PublishHandler } from '../src/publish-handler.js';
import { ChainEventPoller } from '../src/chain-event-poller.js';
import { computeFlatKCRootV10 } from '../src/merkle.js';
import type { JournalEntry } from '../src/publish-journal.js';
import { journalEntry, makeChain, publishPeer } from './helpers/chain-event-lane-fixture.js';

const author = '0x' + '11'.repeat(20);
const ual = `did:dkg:mock:0/${author}/1`;
const quads = [{ subject: 'urn:expiry', predicate: 'urn:p', object: '"retained"', graph: '' }];
const root = computeFlatKCRootV10(quads, []);
const publish = encodePublishRequest({
  ual, contextGraphId: 'cg', publisherAddress: author, chainId: 'mock:0', txHash: '',
  startKAId: 1n, endKAId: 1n,
  nquads: new TextEncoder().encode('<urn:expiry> <urn:p> "retained" .'),
  kas: [{ tokenId: 1, rootEntity: 'urn:expiry', privateTripleCount: 0, privateMerkleRoot: new Uint8Array() }],
  publisherIdentity: new Uint8Array(32), publisherSignatureR: new Uint8Array(), publisherSignatureVs: new Uint8Array(),
});
const poll = (owner: ChainEventPoller) => (owner as unknown as { poll(): Promise<void> }).poll();
function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
afterEach(() => vi.useRealTimers());

describe('default pending publish recovery and expiry', () => {
  it('protects a two-argument handler beyond TTL until its high-block confirmation is scanned', async () => {
    vi.useFakeTimers();
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus());
    const { adapter, filters } = makeChain({ head: 20_000_000, events: [{ type: 'KCCreated', blockNumber: 19_999_999,
      data: { merkleRoot: '0x' + Buffer.from(root).toString('hex'), publisherAddress: author, startKAId: '1', endKAId: '1' } }] });
    let now = 0;
    // Accept before binding: capability binding must cover existing admissions too.
    expect(decodePublishAck(await handler.handler(publish, publishPeer('peer'))).accepted).toBe(true);
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler, clock: () => now });
    const exists = () => store.query('ASK { GRAPH ?g { <urn:expiry> <urn:p> "retained" } }');
    try {
      await poll(owner);
      expect(filters[0]).toMatchObject({ fromBlock: 1, toBlock: 9_000 });
      await vi.advanceTimersByTimeAsync(3_600_001);
      expect(handler.hasPendingPublishes).toBe(true);
      await expect(exists()).resolves.toMatchObject({ value: true });
      while (filters.at(-1)!.toBlock! < 20_000_000) { now += 12_000; await poll(owner); }
      expect(handler.hasPendingPublishes).toBe(false);
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(exists()).resolves.toMatchObject({ value: true });
      await expect(store.query(`ASK { GRAPH <did:dkg:context-graph:cg/_meta> {
        <${ual}> <http://dkg.io/ontology/status> "confirmed" } }`)).resolves.toMatchObject({ value: true });
    } finally { await owner.stop(); await store.close(); }
  });

  it('expires a two-argument handler with a headless poller', async () => {
    vi.useFakeTimers();
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus());
    const owner = new ChainEventPoller({ chain: new MockChainAdapter(), publishHandler: handler });
    try {
      expect(decodePublishAck(await handler.handler(publish, publishPeer('peer'))).accepted).toBe(true);
      await poll(owner); await vi.advanceTimersByTimeAsync(3_600_001);
      expect(handler.hasPendingPublishes).toBe(false);
      await expect(store.query('ASK { GRAPH ?g { <urn:expiry> <urn:p> "retained" } }')).resolves.toMatchObject({ value: false });
    } finally { await owner.stop(); await store.close(); }
  });

  it.each([
    ['sequential', 'other'], ['concurrent', 'other'], ['sequential', 'cg'], ['concurrent', 'cg'],
  ])('rejects %s legacy reuse in %s before storing a second payload', async (timing, contextGraphId) => {
    vi.useFakeTimers();
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus());
    const owner = new ChainEventPoller({ chain: new MockChainAdapter(), publishHandler: handler });
    const second = encodePublishRequest({ ...decodePublishRequest(publish), contextGraphId,
      nquads: new TextEncoder().encode('<urn:orphan> <urn:p> "second" .'),
      kas: [{ tokenId: 1, rootEntity: 'urn:orphan', privateTripleCount: 0, privateMerkleRoot: new Uint8Array() }],
    });
    try {
      const first = handler.handler(publish, publishPeer('first'));
      if (timing === 'sequential') await first;
      const acks = await Promise.all([first, handler.handler(second, publishPeer('second'))]);
      expect(acks.map(ack => decodePublishAck(ack).accepted)).toEqual([true, false]);
      expect(decodePublishAck(acks[1]).rejectionReason).toContain('already has a pending publish');
      await expect(store.query('ASK { GRAPH ?g { <urn:orphan> <urn:p> "second" } }')).resolves.toMatchObject({ value: false });
      await vi.advanceTimersByTimeAsync(3_600_001);
      expect(handler.hasPendingPublishes).toBe(false);
      await expect(store.query('ASK { GRAPH ?g { <urn:expiry> <urn:p> "retained" } }')).resolves.toMatchObject({ value: false });
    } finally { await owner.stop(); await store.close(); }
  });

  it('settles old expiry before admitting a replacement UAL', async () => {
    vi.useFakeTimers();
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus());
    const owner = new ChainEventPoller({ chain: new MockChainAdapter(), publishHandler: handler });
    const cleanup = gate(); const entered = gate();
    let replacement: Promise<Uint8Array> | undefined;
    try {
      expect(decodePublishAck(await handler.handler(publish, publishPeer('first'))).accepted).toBe(true);
      const query = store.query.bind(store);
      vi.spyOn(store, 'query').mockImplementationOnce(async (...args) => {
        entered.release(); await cleanup.promise; return query(...args);
      });
      await vi.advanceTimersByTimeAsync(3_600_001); await entered.promise;
      let admitted = false;
      replacement = handler.handler(publish, publishPeer('replacement')).then(ack => { admitted = true; return ack; });
      await vi.advanceTimersByTimeAsync(1); expect(admitted).toBe(false);
      cleanup.release();
      expect(decodePublishAck(await replacement).accepted).toBe(true);
      const exists = () => store.query('ASK { GRAPH ?g { <urn:expiry> <urn:p> "retained" } }');
      await expect(exists()).resolves.toMatchObject({ value: true });
      await vi.advanceTimersByTimeAsync(3_600_001);
      await expect(exists()).resolves.toMatchObject({ value: false });
    } finally { cleanup.release(); await replacement; await owner.stop(); await store.close(); }
  });

  it('keeps snapshot reads pure and explicitly persists bound recovery before scanning', async () => {
    vi.useFakeTimers();
    let rows = [journalEntry()];
    const save = vi.fn(async (next: JournalEntry[]) => { rows = next; });
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), {
      journal: memoryPublishJournal({ load: async () => rows, save }) });
    await handler.restorePendingPublishes();
    const owner = new ChainEventPoller({ chain: makeChain({ head: 20_000_000 }).adapter, publishHandler: handler });
    try {
      expect(save).not.toHaveBeenCalled();
      const before = handler.pendingConfirmationScan;
      expect(before.fromBlock).toBe(1);
      expect(handler.pendingConfirmationScan.revision).toBe(before.revision);
      await Promise.resolve(); expect(save).not.toHaveBeenCalled();
      await handler.initializePendingConfirmationRecovery();
      expect(save).toHaveBeenCalledOnce();
      expect(rows[0].awaitingConfirmationRecovery).toBe(true);
      await poll(owner); await owner.stop();
      expect(save).toHaveBeenCalledOnce();
    } finally { await owner.stop(); }
  });

  it('arms recovery expiry at its original deadline without protected retry timers', async () => {
    vi.useFakeTimers();
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => [journalEntry()], save: async () => {} }) });
    const owner = new ChainEventPoller({ chain: makeChain({ head: 18_000 }).adapter, publishHandler: handler });
    try {
      await handler.restorePendingPublishes(); await poll(owner);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(600_000); await poll(owner);
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(2_999_999);
      expect(handler.hasPendingPublishes).toBe(true);
      await vi.advanceTimersByTimeAsync(2);
      expect(handler.hasPendingPublishes).toBe(false);
    } finally { await owner.stop(); await store.close(); }
  });

  it('preserves cancellation while confirmation is still promoting data', async () => {
    vi.useFakeTimers();
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus());
    const owner = new ChainEventPoller({ chain: new MockChainAdapter(), publishHandler: handler });
    const promotion = gate(); const entered = gate();
    let confirmation: Promise<boolean> | undefined;
    try {
      expect(decodePublishAck(await handler.handler(publish, publishPeer('peer'))).accepted).toBe(true);
      const remove = store.delete.bind(store);
      vi.spyOn(store, 'delete').mockImplementationOnce(async (...args) => {
        entered.release(); await promotion.promise; return remove(...args);
      });
      confirmation = handler.confirmPublish(ual); await entered.promise;
      handler.completePendingConfirmationRecovery(handler.pendingConfirmationScan.revision);
      await vi.advanceTimersByTimeAsync(3_600_001);
      await expect(store.query('ASK { GRAPH ?g { <urn:expiry> <urn:p> "retained" } }')).resolves.toMatchObject({ value: true });
      promotion.release(); expect(await confirmation).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally { promotion.release(); await confirmation; await owner.stop(); await store.close(); }
  });

  it('pauses ordinary expiry and resumes at the original deadline', async () => {
    vi.useFakeTimers();
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus());
    const owner = new ChainEventPoller({ chain: new MockChainAdapter(), publishHandler: handler });
    try {
      expect(decodePublishAck(await handler.handler(publish, publishPeer('peer'))).accepted).toBe(true);
      await owner.start(); await owner.waitForCurrentPoll();
      await vi.advanceTimersByTimeAsync(60_000); await owner.stop();
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(1_740_000);
      await owner.start(); await owner.waitForCurrentPoll();
      await vi.advanceTimersByTimeAsync(1_799_999);
      expect(handler.hasPendingPublishes).toBe(true);
      await vi.advanceTimersByTimeAsync(2);
      expect(handler.hasPendingPublishes).toBe(false);
    } finally { await owner.stop(); await store.close(); }
  });

  it.each(['cleanup', 'journal'] as const)('stop drains both active cleanup and journal writes when %s releases first', async first => {
    vi.useFakeTimers();
    const cleanup = gate(); const journal = gate(); const cleanupEntered = gate(); const journalEntered = gate();
    let blockJournal = false;
    const store = new OxigraphStore();
    let rows = [journalEntry()];
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'disabled',
      journal: memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => {
        if (blockJournal) { journalEntered.release(); await journal.promise; }
        rows = next;
      } }) });
    const owner = new ChainEventPoller({ chain: new MockChainAdapter(), publishHandler: handler });
    let stopping: Promise<void> | undefined;
    try {
      await handler.restorePendingPublishes(); await owner.start(); await owner.waitForCurrentPoll();
      blockJournal = true;
      const query = store.query.bind(store);
      vi.spyOn(store, 'query').mockImplementationOnce(async (...args) => {
        cleanupEntered.release(); await cleanup.promise; return query(...args);
      });
      await vi.advanceTimersByTimeAsync(3_600_001);
      await Promise.all([cleanupEntered.promise, journalEntered.promise]);
      let stopped = false;
      stopping = owner.stop().then(() => { stopped = true; });
      await vi.advanceTimersByTimeAsync(1); expect(stopped).toBe(false);
      (first === 'cleanup' ? cleanup : journal).release();
      await vi.advanceTimersByTimeAsync(1); expect(stopped).toBe(false);
      (first === 'cleanup' ? journal : cleanup).release();
      await stopping;
      expect(stopped).toBe(true); expect(rows).toEqual([]); expect(vi.getTimerCount()).toBe(0);
    } finally { cleanup.release(); journal.release(); await stopping; await owner.stop(); await store.close(); }
  });
});
