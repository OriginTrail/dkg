import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { TypedEventBus, decodePublishAck, encodePublishRequest } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { PublishHandler } from '../src/publish-handler.js';
import { ChainEventPoller } from '../src/chain-event-poller.js';
import { computeFlatKCRootV10 } from '../src/merkle.js';
import type { JournalEntry } from '../src/publish-journal.js';
import { journalEntry, makeChain } from './helpers/chain-event-lane-fixture.js';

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
    expect(decodePublishAck(await handler.handlePublish(publish, 'peer')).accepted).toBe(true);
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
      expect(decodePublishAck(await handler.handlePublish(publish, 'peer')).accepted).toBe(true);
      await poll(owner); await vi.advanceTimersByTimeAsync(3_600_001);
      expect(handler.hasPendingPublishes).toBe(false);
      await expect(store.query('ASK { GRAPH ?g { <urn:expiry> <urn:p> "retained" } }')).resolves.toMatchObject({ value: false });
    } finally { await owner.stop(); await store.close(); }
  });

  it('binds default recovery without constructor writes and persists protection at first scan', async () => {
    vi.useFakeTimers();
    let rows = [journalEntry()];
    const save = vi.fn(async (next: JournalEntry[]) => { rows = next; });
    const handler = new PublishHandler(new OxigraphStore(), new TypedEventBus(), {
      journal: { load: async () => rows, save } as never });
    const owner = new ChainEventPoller({ chain: makeChain({ head: 20_000_000 }).adapter, publishHandler: handler });
    expect(save).not.toHaveBeenCalled();
    try {
      await handler.restorePendingPublishes(); await poll(owner); await owner.stop();
      expect(rows[0].awaitingConfirmationRecovery).toBe(true);
    } finally { await owner.stop(); }
  });

  it.each(['cleanup', 'journal'] as const)('stop drains both active cleanup and journal writes when %s releases first', async first => {
    vi.useFakeTimers();
    const cleanup = gate(); const journal = gate(); const cleanupEntered = gate(); const journalEntered = gate();
    let blockJournal = false;
    const store = new OxigraphStore();
    let rows = [journalEntry()];
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'disabled',
      journal: { load: async () => rows, save: async (next: JournalEntry[]) => {
        if (blockJournal) { journalEntered.release(); await journal.promise; }
        rows = next;
      } } as never });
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
