import { memoryPublishJournal } from './helpers/publish-journal-fixture.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { TypedEventBus, decodePublishAck, decodePublishRequest, encodePublishRequest, GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { GraphManager, OxigraphStore } from '@origintrail-official/dkg-storage';
import { withMaterializationLock } from '../src/metadata.js';
import { PublishHandler } from '../src/publish-handler.js';
import { ChainEventPoller } from '../src/chain-event-poller.js';
import { computeFlatKCRootV10 } from '../src/merkle.js';
import type { JournalEntry } from '../src/publish-journal.js';
import { journalEntry, makeChain, publishPeer, pendingRegistry } from './helpers/chain-event-lane-fixture.js';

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

  it.each(['normal', 'restart', 'write-error'] as const)('protects recovered work before a later admission rewinds history: %s', async mode => {
    vi.useFakeTimers(); let head = 900_000; let now = 0;
    let rows: JournalEntry[] = []; const writing = gate(); const entered = gate();
    let blockProtection = false; let protectionAttempted = false;
    const journal = memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => {
      if (blockProtection && !protectionAttempted && next.find(row => row.ual === ual)?.awaitingConfirmationRecovery) {
        protectionAttempted = true; entered.release(); await writing.promise;
        if (mode === 'write-error') throw new Error('journal temporarily unavailable');
      }
      rows = next;
    } });
    const store = new OxigraphStore();
    let handler = new PublishHandler(store, new TypedEventBus(), { journal });
    const events: import('@origintrail-official/dkg-chain').ChainEvent[] = [];
    const { adapter, filters } = makeChain({ head: () => head, events });
    let owner = new ChainEventPoller({ chain: adapter, publishHandler: handler, clock: () => now });
    const exists = () => store.query('ASK { GRAPH ?g { <urn:expiry> <urn:p> "retained" } }');
    let rewinding: Promise<void> | undefined;
    try {
      expect(decodePublishAck(await handler.handler(publish, publishPeer())).accepted).toBe(true);
      for (let page = 0; page < 100; page++) { await poll(owner); now += 12_000; }
      expect(filters.at(-1)?.toBlock).toBe(900_000);
      expect(rows.find(row => row.ual === ual)?.awaitingConfirmationRecovery).toBeUndefined();
      await vi.advanceTimersByTimeAsync(58 * 60_000);
      const later = encodePublishRequest({ ...decodePublishRequest(publish), ual: `did:dkg:mock:0/${author}/2`,
        startKAId: 2n, endKAId: 2n, nquads: new TextEncoder().encode('<urn:later> <urn:p> "new" .'),
        kas: [{ tokenId: 2, rootEntity: 'urn:later', privateTripleCount: 0, privateMerkleRoot: new Uint8Array() }] });
      expect(decodePublishAck(await handler.handler(later, publishPeer())).accepted).toBe(true);
      head = 900_001;
      events.push({ type: 'KCCreated', blockNumber: head, data: { merkleRoot: '0x' + Buffer.from(root).toString('hex'),
        publisherAddress: author, startKAId: '1', endKAId: '1' } });
      blockProtection = true;
      rewinding = poll(owner);
      // Protection must be written before any backward scan becomes visible.
      await Promise.race([entered.promise, rewinding]);
      await vi.advanceTimersByTimeAsync(120_001);
      await expect(exists()).resolves.toMatchObject({ value: true });
      expect(filters).toHaveLength(100);
      writing.release(); await rewinding;
      if (mode === 'write-error') {
        expect(filters).toHaveLength(100);
        now += 60_000; await poll(owner);
      }
      expect(filters[100]).toMatchObject({ fromBlock: 1, toBlock: 9_000 });
      expect(rows.find(row => row.ual === ual)?.awaitingConfirmationRecovery).toBe(true);
      if (mode === 'restart') {
        await owner.stop();
        handler = new PublishHandler(store, new TypedEventBus(), { journal, confirmationRecovery: 'preserve-persisted' });
        expect(await handler.restorePendingPublishes()).toBe(2);
        owner = new ChainEventPoller({ chain: adapter, publishHandler: handler, clock: () => now });
      }
      for (let page = 0; page < 102; page++) { now += 12_000; await poll(owner); }
      await expect(store.query(`ASK { GRAPH <did:dkg:context-graph:cg/_meta> { <${ual}> <http://dkg.io/ontology/status> "confirmed" } }`))
        .resolves.toMatchObject({ value: true });
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(exists()).resolves.toMatchObject({ value: true });
    } finally { writing.release(); await rewinding; await owner.stop(); await store.close(); }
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

  it('does not start deleting until the cleanup marker has been saved', async () => {
    vi.useFakeTimers();
    const store = new OxigraphStore();
    const blocked = gate();
    let fail = true;
    let saved = false;
    const journal = memoryPublishJournal({ save: async next => {
      if (!next[0]?.cleanupStarted) return;
      if (fail) { await blocked.promise; throw new Error('disk busy'); }
      saved = true;
    } });
    const handler = new PublishHandler(store, new TypedEventBus(), { journal, confirmationRecovery: 'disabled' });
    try {
      const remove = vi.spyOn(store, 'delete');
      expect(decodePublishAck(await handler.handler(publish, publishPeer('first'))).accepted).toBe(true);
      await vi.advanceTimersByTimeAsync(3_600_001);
      expect(remove).not.toHaveBeenCalled();
      blocked.release();
      await vi.advanceTimersByTimeAsync(10);
      expect(remove).not.toHaveBeenCalled();
      expect(handler.hasPendingPublishes).toBe(true);
      fail = false;
      await vi.advanceTimersByTimeAsync(30_001);
      expect(saved).toBe(true);
      expect(remove).toHaveBeenCalled();
      expect(handler.hasPendingPublishes).toBe(false);
    } finally { blocked.release(); await handler.pausePendingExpiry(); await store.close(); }
  });

  it('keeps expiry out while the first confirmation lookup holds the UAL', async () => {
    vi.useFakeTimers();
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'disabled' });
    const blocked = gate();
    const entered = gate();
    try {
      expect(decodePublishAck(await handler.handler(publish, publishPeer('first'))).accepted).toBe(true);
      const query = store.query.bind(store);
      vi.spyOn(store, 'query').mockImplementationOnce(async (...args) => {
        entered.release();
        await blocked.promise;
        return query(...args);
      });
      const remove = vi.spyOn(store, 'delete');
      const confirm = handler.confirmPublish(ual);
      await entered.promise;
      await vi.advanceTimersByTimeAsync(3_600_001);
      expect(remove).not.toHaveBeenCalled();
      blocked.release();
      expect(await confirm).toBe(true);
      await handler.pausePendingExpiry();
      await expect(store.query('ASK { GRAPH ?g { <urn:expiry> <urn:p> "retained" } }')).resolves.toMatchObject({ value: true });
    } finally { blocked.release(); await store.close(); }
  });

  it('does not hide a live UAL with the same root behind an interrupted cleanup', async () => {
    vi.useFakeTimers();
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'disabled' });
    try {
      expect(decodePublishAck(await handler.handler(publish, publishPeer('first'))).accepted).toBe(true);
      vi.spyOn(store, 'delete').mockRejectedValueOnce(new Error('busy'));
      await vi.advanceTimersByTimeAsync(3_600_001);
      const second = `did:dkg:mock:0/${author}/2`;
      const request = decodePublishRequest(publish);
      const next = encodePublishRequest({ ...request, ual: second, contextGraphId: 'other', startKAId: 2n, endKAId: 2n,
        kas: [{ ...request.kas[0], tokenId: 2 }] });
      expect(decodePublishAck(await handler.handler(next, publishPeer('second'))).accepted).toBe(true);
      expect(await handler.confirmByMerkleRoot(root, { publisherAddress: author, startKAId: 2n, endKAId: 2n, chainId: 'mock:0' })).toBe(true);
      expect(pendingRegistry(handler).get(second)).toBeUndefined();
      expect(pendingRegistry(handler).get(ual)?.cleanupStarted).toBe(true);
    } finally { await handler.pausePendingExpiry(); await store.close(); }
  });

  it.each(['enabled', 'disabled'] as const)('resumes partial cleanup before %s confirmation recovery', async confirmationRecovery => {
    vi.useFakeTimers();
    const store = new OxigraphStore();
    let rows: JournalEntry[] = [];
    const journal = memoryPublishJournal({ load: async () => rows, save: async next => { rows = next; } });
    const create = () => new PublishHandler(store, new TypedEventBus(), { journal, confirmationRecovery: 'disabled' });
    const handler = create();
    try {
      expect(decodePublishAck(await handler.handler(publish, publishPeer('first'))).accepted).toBe(true);
      const remove = store.delete.bind(store);
      vi.spyOn(store, 'delete').mockImplementationOnce(remove).mockRejectedValueOnce(new Error('partial'));
      await vi.advanceTimersByTimeAsync(3_600_001);
      expect(rows[0]?.cleanupStarted).toBe(true);
      const metadata = new GraphManager(store).metaGraphUri('cg');
      const tentative = () => store.query(`ASK { GRAPH <${metadata}> { <${ual}> <http://dkg.io/ontology/status> "tentative" } }`);
      await expect(tentative()).resolves.toMatchObject({ value: true });
      expect(decodePublishAck(await handler.handler(publish, publishPeer('again'))).rejectionReason).toMatch(/expiring/);
      expect(await handler.confirmPublish(ual)).toBe(false);
      await handler.pausePendingExpiry();
      const reopened = new PublishHandler(store, new TypedEventBus(), { journal, confirmationRecovery });
      expect(await reopened.restorePendingPublishes()).toBe(1);
      expect(await reopened.confirmPublish(ual)).toBe(false);
      const registry = pendingRegistry(reopened);
      expect(registry.confirmationScan.fromBlockAfter(-1)).toBeUndefined();
      expect(registry.journalSnapshot()[0]?.awaitingConfirmationRecovery).toBeFalsy();
      await vi.advanceTimersByTimeAsync(10);
      expect(rows).toEqual([]);
      expect(reopened.hasPendingPublishes).toBe(false);
      await expect(tentative()).resolves.toMatchObject({ value: false });
      await expect(store.query('ASK { GRAPH ?g { <urn:expiry> <urn:p> "retained" } }')).resolves.toMatchObject({ value: false });
      registry.completeRecovery(registry.confirmationScan.revision);
      expect(rows).toEqual([]);
    } finally { await store.close(); }
  });

  it.each([false, true])('journals expiry until storage deletion succeeds (restart %s)', async restart => {
    vi.useFakeTimers();
    const store = new OxigraphStore();
    let rows: JournalEntry[] = [];
    const journal = memoryPublishJournal({
      load: async () => rows, save: async (next: JournalEntry[]) => { rows = next; },
    });
    const create = () => new PublishHandler(store, new TypedEventBus(), { journal, confirmationRecovery: 'disabled' });
    let handler = create();
    const exists = () => store.query('ASK { GRAPH ?g { <urn:expiry> <urn:p> "retained" } }');
    try {
      expect(decodePublishAck(await handler.handler(publish, publishPeer('first'))).accepted).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(rows).toHaveLength(1);
      const failure = vi.spyOn(store, 'delete').mockRejectedValueOnce(new Error('store busy'));
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(failure).toHaveBeenCalledOnce();
      expect(rows).toHaveLength(1);
      expect(handler.hasPendingPublishes).toBe(true);
      await expect(exists()).resolves.toMatchObject({ value: true });
      if (restart) {
        await pendingRegistry(handler).pauseExpiry();
        handler = create();
        expect(await handler.restorePendingPublishes()).toBe(1);
        const restored = vi.spyOn(store, 'deleteBySubjectPrefix').mockRejectedValueOnce(new Error('busy again'));
        await vi.advanceTimersByTimeAsync(10);
        expect(restored).toHaveBeenCalled();
        expect(handler.hasPendingPublishes).toBe(true);
        expect(rows).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(29_990);
      } else {
        await vi.advanceTimersByTimeAsync(29_990);
        expect(failure).toHaveBeenCalledOnce();
      }
      await vi.advanceTimersByTimeAsync(15);
      await expect(exists()).resolves.toMatchObject({ value: false });
      expect(handler.hasPendingPublishes).toBe(false);
      expect(rows).toEqual([]);
    } finally { await pendingRegistry(handler).pauseExpiry(); await store.close(); }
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
      const before = pendingRegistry(handler).confirmationScan;
      expect(before.fromBlock).toBe(1);
      expect(pendingRegistry(handler).confirmationScan.revision).toBe(before.revision);
      await Promise.resolve(); expect(save).not.toHaveBeenCalled();
      await handler.initializePendingConfirmationRecovery();
      expect(save).toHaveBeenCalledOnce();
      expect(rows[0].awaitingConfirmationRecovery).toBe(true);
      await poll(owner); await owner.stop();
      expect(save).toHaveBeenCalledOnce();
    } finally { await owner.stop(); }
  });

  it('retries failed initialization before scanning and preserves overdue recovery on restart', async () => {
    vi.useFakeTimers(); let now = 0;
    const entry = journalEntry({ rootEntities: ['urn:init-data'] });
    let rows = [entry]; let writes = 0;
    const journal = memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => {
      if (++writes === 1) throw new Error('initial protection unavailable');
      rows = next;
    } });
    const store = new OxigraphStore();
    let handler = new PublishHandler(store, new TypedEventBus(), { journal });
    const { adapter, filters } = makeChain({ head: 900_000, events: [{ type: 'KCCreated', blockNumber: 899_999,
      data: { merkleRoot: entry.expectedMerkleRoot, publisherAddress: entry.expectedPublisherAddress, startKAId: '1', endKAId: '1' } }] });
    await store.insert([{ subject: 'urn:init-data', predicate: 'urn:p', object: '"retained"',
      graph: `did:dkg:context-graph:${entry.contextGraphId}/data` }]);
    expect(await handler.restorePendingPublishes()).toBe(1);
    let owner = new ChainEventPoller({ chain: adapter, publishHandler: handler, clock: () => now });
    try {
      await expect(poll(owner)).rejects.toThrow('initial protection unavailable');
      expect(filters).toEqual([]); expect(writes).toBe(1);
      await poll(owner);
      expect(writes).toBe(2); expect(rows[0].awaitingConfirmationRecovery).toBe(true);
      expect(filters[0]).toMatchObject({ fromBlock: 1, toBlock: 9_000 });
      await vi.advanceTimersByTimeAsync(3_600_001); await owner.stop();
      // Restore before constructing/binding the next poller, as on node startup.
      handler = new PublishHandler(store, new TypedEventBus(), { journal });
      expect(await handler.restorePendingPublishes()).toBe(1);
      owner = new ChainEventPoller({ chain: adapter, publishHandler: handler, clock: () => now });
      for (let page = 0; page < 100; page++) { now += 12_000; await poll(owner); }
      expect(handler.hasPendingPublishes).toBe(false);
      await expect(store.query('ASK { GRAPH ?g { <urn:init-data> <urn:p> "retained" } }')).resolves.toMatchObject({ value: true });
      await expect(store.query(`ASK { GRAPH ?g { <${entry.ual}> <http://dkg.io/ontology/status> "confirmed" } }`))
        .resolves.toMatchObject({ value: true });
    } finally { await owner.stop(); await store.close(); }
  });

  it('retries public startup after a protection write fails without permitting an early scan', async () => {
    vi.useFakeTimers(); let rows = [journalEntry()]; let writes = 0;
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { journal: memoryPublishJournal({ load: async () => rows,
      save: async (next: JournalEntry[]) => { if (++writes === 1) throw new Error('startup write failed'); rows = next; } }) });
    await handler.restorePendingPublishes();
    const { adapter, filters } = makeChain({ head: 18_000 });
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    try {
      await expect(owner.start()).rejects.toThrow('startup write failed');
      await vi.advanceTimersByTimeAsync(24_000); expect(filters).toEqual([]); expect(writes).toBe(1);
      await owner.start(); await owner.waitForCurrentPoll();
      expect(filters[0]).toMatchObject({ fromBlock: 1, toBlock: 9_000 });
      expect(rows[0].awaitingConfirmationRecovery).toBe(true);
      await vi.advanceTimersByTimeAsync(12_000); await owner.waitForCurrentPoll();
      expect(filters[1]).toMatchObject({ fromBlock: 9_001, toBlock: 18_000 });
      expect(rows[0].awaitingConfirmationRecovery).toBeUndefined();
    } finally { await owner.stop(); await store.close(); }
  });

  it('joins blocked startup protection during stop and then restarts cleanly', async () => {
    vi.useFakeTimers(); let rows = [journalEntry()]; const writing = gate(); const entered = gate();
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { journal: memoryPublishJournal({ load: async () => rows,
      save: async (next: JournalEntry[]) => { entered.release(); await writing.promise; rows = next; } }) });
    await handler.restorePendingPublishes();
    const { adapter, filters } = makeChain({ head: 18_000 });
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler });
    let starting: Promise<void> | undefined; let stopping: Promise<void> | undefined;
    try {
      starting = owner.start(); await entered.promise;
      let stopped = false; stopping = owner.stop().then(() => { stopped = true; });
      await vi.advanceTimersByTimeAsync(1); expect(stopped).toBe(false); expect(filters).toEqual([]);
      writing.release(); await Promise.all([starting, stopping]);
      expect(filters).toEqual([]); expect(vi.getTimerCount()).toBe(0);
      await owner.start(); await owner.waitForCurrentPoll();
      expect(filters[0]).toMatchObject({ fromBlock: 1, toBlock: 9_000 });
    } finally { writing.release(); await starting; await stopping; await owner.stop(); await store.close(); }
  });

  it('does not acknowledge a newer capability binding when an earlier protection write settles', async () => {
    vi.useFakeTimers(); let rows = [journalEntry()]; let writes = 0;
    const writing = gate(); const entered = gate();
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { journal: memoryPublishJournal({ load: async () => rows,
      save: async (next: JournalEntry[]) => { if (++writes === 1) { entered.release(); await writing.promise; } rows = next; } }) });
    let initializing: Promise<void> | undefined;
    try {
      await handler.restorePendingPublishes(); handler.bindPendingConfirmationRecovery(true);
      initializing = handler.initializePendingConfirmationRecovery(); await entered.promise;
      const concurrent = handler.initializePendingConfirmationRecovery();
      handler.bindPendingConfirmationRecovery(false); writing.release(); await Promise.all([initializing, concurrent]);
      await handler.initializePendingConfirmationRecovery();
      expect(writes).toBe(2); expect(rows[0].awaitingConfirmationRecovery).toBeUndefined();
    } finally { writing.release(); await initializing; await handler.pausePendingExpiry(); await store.close(); }
  });

  it('skips a stale UAL reference but stops on a live verification failure', async () => {
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'disabled' });
    const registry = pendingRegistry(handler);
    try {
      expect(decodePublishAck(await handler.handler(publish, publishPeer('first'))).accepted).toBe(true);
      const first = registry.get(ual)!;
      const replaced = { ...first };
      const entered = gate(), release = gate();
      const replace = registry.admit(ual, async accept => {
        entered.release();
        await release.promise;
        accept(replaced, async () => {});
      }, first);
      await entered.promise;
      const promote = vi.fn(async () => true);
      const waiting = registry.confirmCandidate(ual, first, promote);
      release.release();
      await replace;
      expect(await waiting).toBeUndefined();
      expect(promote).not.toHaveBeenCalled();
      const second = `did:dkg:mock:0/${author}/2`;
      await registry.admit(second, async accept => accept({
        ...first, ual: second, expectedStartKAId: 2n, expectedEndKAId: 2n,
      }, async () => {}), first);
      expect(await handler.confirmByMerkleRoot(root, {
        publisherAddress: author, startKAId: 2n, endKAId: 2n, chainId: 'mock:0',
      })).toBe(false);
      expect(registry.get(ual)).toBe(replaced);
      expect(registry.has(second)).toBe(true);
    } finally { await handler.pausePendingExpiry(); await store.close(); }
  });

  it.each([false, true])('keeps the later root match available after cleanup starts (restart=%s)', async restart => {
    vi.useFakeTimers();
    const blocked = gate(), writing = gate();
    const store = new OxigraphStore();
    let rows: JournalEntry[] = [];
    const journal = memoryPublishJournal({ load: async () => rows, save: async next => {
      if (next[0]?.cleanupStarted) { writing.release(); await blocked.promise; }
      rows = next;
    } });
    const open = () => new PublishHandler(store, new TypedEventBus(), { journal, confirmationRecovery: 'disabled' });
    let handler = open();
    try {
      expect(decodePublishAck(await handler.handler(publish, publishPeer('first'))).accepted).toBe(true);
      vi.spyOn(store, 'delete').mockRejectedValueOnce(new Error('partial cleanup'));
      await vi.advanceTimersByTimeAsync(3_600_001);
      await writing.promise;
      const request = decodePublishRequest(publish);
      const second = `did:dkg:mock:0/${author}/2`;
      const next = encodePublishRequest({ ...request, ual: second, contextGraphId: 'other',
        startKAId: 2n, endKAId: 2n, kas: [{ ...request.kas[0], tokenId: 2 }] });
      expect(decodePublishAck(await handler.handler(next, publishPeer('second'))).accepted).toBe(true);
      const confirm = () => handler.confirmByMerkleRoot(root, { publisherAddress: author, startKAId: 2n, endKAId: 2n, chainId: 'mock:0' });
      const waiting = restart ? undefined : confirm();
      blocked.release();
      if (restart) {
        await handler.pausePendingExpiry();
        expect(rows[0]?.cleanupStarted).toBe(true);
        handler = open();
        expect(await handler.restorePendingPublishes()).toBe(2);
      }
      expect(await (waiting ?? confirm())).toBe(true);
      expect(pendingRegistry(handler).get(ual)?.cleanupStarted).toBe(true);
      expect(pendingRegistry(handler).get(second)).toBeUndefined();
    } finally { blocked.release(); await handler.pausePendingExpiry(); await store.close(); }
  });

  it('does not persist a rejected marker through another UAL’s waiting save', async () => {
    vi.useFakeTimers();
    const store = new OxigraphStore();
    const blocked = gate();
    let rows: JournalEntry[] = [];
    let fail = true;
    const journal = memoryPublishJournal({ load: async () => rows, save: async next => {
      if (fail && next.some(row => row.cleanupStarted)) {
        await blocked.promise;
        fail = false;
        throw new Error('disk busy');
      }
      rows = next;
    } });
    const open = () => new PublishHandler(store, new TypedEventBus(), { journal, confirmationRecovery: 'disabled' });
    let handler = open();
    try {
      expect(decodePublishAck(await handler.handler(publish, publishPeer('first'))).accepted).toBe(true);
      await vi.advanceTimersByTimeAsync(3_600_010);
      const request = decodePublishRequest(publish);
      const next = encodePublishRequest({ ...request, ual: `did:dkg:mock:0/${author}/2`, contextGraphId: 'other',
        startKAId: 2n, endKAId: 2n, kas: [{ ...request.kas[0], tokenId: 2 }] });
      expect(decodePublishAck(await handler.handler(next, publishPeer('second'))).accepted).toBe(true);
      blocked.release();
      await handler.pausePendingExpiry();
      expect(rows).toHaveLength(2);
      expect(rows.some(row => row.cleanupStarted)).toBe(false);
      handler = open();
      expect(await handler.restorePendingPublishes()).toBe(2);
      expect(await handler.confirmByMerkleRoot(root, { publisherAddress: author, startKAId: 1n, endKAId: 1n, chainId: 'mock:0' })).toBe(true);
      expect(pendingRegistry(handler).get(ual)).toBeUndefined();
    } finally { blocked.release(); await handler.pausePendingExpiry(); await store.close(); }
  });

  it('still accepts confirmation after a rejected marker save', async () => {
    vi.useFakeTimers();
    const store = new OxigraphStore();
    const journal = memoryPublishJournal({ save: async rows => {
      if (rows[0]?.cleanupStarted) throw new Error('disk busy');
    } });
    const handler = new PublishHandler(store, new TypedEventBus(), { journal, confirmationRecovery: 'disabled' });
    try {
      expect(decodePublishAck(await handler.handler(publish, publishPeer('first'))).accepted).toBe(true);
      await vi.advanceTimersByTimeAsync(3_600_010);
      expect(pendingRegistry(handler).get(ual)?.cleanupStarted).toBeUndefined();
      expect(await handler.confirmByMerkleRoot(root, { publisherAddress: author, startKAId: 1n, endKAId: 1n, chainId: 'mock:0' })).toBe(true);
      await vi.advanceTimersByTimeAsync(30_001);
      await expect(store.query('ASK { GRAPH ?g { <urn:expiry> <urn:p> "retained" } }')).resolves.toMatchObject({ value: true });
    } finally { await handler.pausePendingExpiry(); await store.close(); }
  });

  it('protects a different confirmed UAL that reuses the root during cleanup backoff', async () => {
    vi.useFakeTimers();
    const store = new OxigraphStore();
    const entry = journalEntry({ ual, contextGraphId: 'cg', createdAt: Date.now() - 7_200_000, rootEntities: ['urn:expiry'] });
    const journal = memoryPublishJournal({ load: async () => [entry] });
    const handler = new PublishHandler(store, new TypedEventBus(), { journal, confirmationRecovery: 'disabled' });
    const graph = new GraphManager(store).dataGraphUri('cg');
    const blocked = gate();
    const prefix = store.deleteBySubjectPrefix.bind(store);
    vi.spyOn(store, 'deleteBySubjectPrefix').mockImplementation(async (g, subject) => {
      if (subject === ual + '/') { await blocked.promise; throw new Error('metadata busy'); }
      return prefix(g, subject);
    });
    try {
      await store.insert(quads.map(q => ({ ...q, graph })));
      expect(await handler.restorePendingPublishes()).toBe(1);
      await vi.advanceTimersByTimeAsync(10);
      const data = () => store.query(`ASK { GRAPH <${graph}> { <urn:expiry> <urn:p> "retained" } }`);
      await expect(data()).resolves.toMatchObject({ value: false });
      const request = decodePublishRequest(publish);
      const second = encodePublishRequest({ ...request, ual: `did:dkg:mock:0/${author}/2`, startKAId: 2n, endKAId: 2n,
        kas: [{ ...request.kas[0], tokenId: 2 }] });
      let settled = false;
      const admission = handler.handler(second, publishPeer('second')).finally(() => { settled = true; });
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toBe(false);
      blocked.release();
      expect(decodePublishAck(await admission).accepted).toBe(true);
      vi.mocked(store.deleteBySubjectPrefix).mockRestore();
      expect(await handler.confirmByMerkleRoot(root, { publisherAddress: author, startKAId: 2n, endKAId: 2n, chainId: 'mock:0' })).toBe(true);
      await vi.advanceTimersByTimeAsync(30_001);
      expect(pendingRegistry(handler).journalSnapshot()).toMatchObject([{ ual, cleanupStarted: true }]);
      await expect(data()).resolves.toMatchObject({ value: true });
    } finally { blocked.release(); await handler.pausePendingExpiry(); await store.close(); }
  });

  it.each([true, false])('retries failed SWM cleanup under the version lock (replaced=%s)', async replaced => {
    vi.useFakeTimers();
    const entry = journalEntry({ ual, createdAt: Date.now() - 7_200_000, rootEntities: [],
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, assertionVersion: '1' });
    let rows = [entry];
    const journal = memoryPublishJournal({ load: async () => rows, save: async next => { rows = next; } });
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'disabled', journal });
    const meta = new GraphManager(store).metaGraphUri(entry.contextGraphId);
    const version = (v: string) => ({ subject: ual, predicate: 'http://dkg.io/ontology/assertionVersion', object: `"${v}"`, graph: meta });
    const graphs = [MemoryLayer.VerifiableMemory, MemoryLayer.SharedWorkingMemory].map(layer =>
      knowledgeAssetLayerGraphUri(entry.contextGraphId, layer, createGraphKnowledgeAssetScope(ual, '1')));
    const drop = store.dropGraph.bind(store);
    const spy = vi.spyOn(store, 'dropGraph').mockImplementationOnce(drop).mockRejectedValueOnce(new Error('SWM busy'));
    try {
      await store.insert([version('1'), ...graphs.map(graph => ({ graph, subject: ual, predicate: 'urn:p', object: '"original"' }))]);
      expect(await handler.restorePendingPublishes()).toBe(1);
      await vi.advanceTimersByTimeAsync(10);
      expect(rows[0]?.cleanupStarted).toBe(true);
      expect(spy.mock.calls.map(([graph]) => graph)).toEqual(graphs);
      if (!replaced) {
        const exists = (graph: string) => store.query(`ASK { GRAPH <${graph}> { <${ual}> ?p ?o } }`);
        await expect(exists(graphs[1]!)).resolves.toMatchObject({ value: true });
        await vi.advanceTimersByTimeAsync(30_001);
        expect(spy.mock.calls.map(([graph]) => graph)).toEqual([...graphs, ...graphs]);
        for (const graph of [...graphs, meta]) await expect(exists(graph)).resolves.toMatchObject({ value: false });
        expect(rows).toEqual([]);
        return;
      }
      await withMaterializationLock(meta, ual, async () => {
        await vi.advanceTimersByTimeAsync(30_001);
        expect(spy).toHaveBeenCalledTimes(2);
        expect(rows).toHaveLength(1);
        await store.delete([version('1')]);
        await store.insert([version('2'), ...graphs.map(graph => ({ graph, subject: ual, predicate: 'urn:p', object: '"new"' }))]);
      });
      await vi.advanceTimersByTimeAsync(1);
      expect(rows).toEqual([]);
      expect(spy).toHaveBeenCalledTimes(2);
      await expect(store.query(`ASK { GRAPH <${meta}> { <${ual}> <${version('2').predicate}> "2" } }`)).resolves.toMatchObject({ value: true });
      for (const graph of graphs) await expect(store.query(`ASK { GRAPH <${graph}> { <${ual}> <urn:p> "new" } }`)).resolves.toMatchObject({ value: true });
    } finally { await handler.pausePendingExpiry(); await store.close(); }
  });

  it('keeps a sibling UAL and its children through restored cleanup and a retry', async () => {
    vi.useFakeTimers();
    const entry = journalEntry({ ual, createdAt: Date.now() - 7_200_000, rootEntities: [] });
    let rows = [entry];
    const journal = memoryPublishJournal({ load: async () => rows, save: async next => { rows = next; } });
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'disabled', journal });
    const graph = new GraphManager(store).metaGraphUri(entry.contextGraphId);
    const row = (subject: string) => ({ subject, predicate: 'urn:metadata', object: '"saved"', graph });
    const prefix = store.deleteBySubjectPrefix.bind(store);
    vi.spyOn(store, 'deleteBySubjectPrefix').mockImplementationOnce(async (...args) => {
      await prefix(...args);
      throw new Error('response lost');
    });
    try {
      await store.insert([row(ual), row(ual + '/1')]);
      expect(await handler.restorePendingPublishes()).toBe(1);
      await vi.advanceTimersByTimeAsync(10);
      expect(rows[0]?.cleanupStarted).toBe(true);
      await store.insert([row(ual + '0'), row(ual + '0/1')]);
      await vi.advanceTimersByTimeAsync(30_001);
      expect(rows).toEqual([]);
      const reply = await store.query(`SELECT ?s WHERE { GRAPH <${graph}> { ?s <urn:metadata> "saved" } } ORDER BY ?s`);
      expect(reply).toMatchObject({ bindings: [{ s: ual + '0' }, { s: ual + '0/1' }] });
    } finally { await handler.pausePendingExpiry(); await store.close(); }
  });

  it.each(['legacy', 'graph'] as const)('retains overdue %s cleanup across disabled-recovery shutdown and restart', async kind => {
    vi.useFakeTimers();
    const entry = journalEntry({ createdAt: Date.now() - 7_200_000, awaitingConfirmationRecovery: true,
      rootEntities: kind === 'legacy' ? ['urn:restart-cleanup'] : [],
      ...(kind === 'graph' ? { contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, assertionVersion: '1' } : {}) });
    let rows = [entry]; const store = new OxigraphStore(); const graphs = new GraphManager(store);
    const dataGraph = kind === 'legacy' ? graphs.dataGraphUri(entry.contextGraphId)
      : knowledgeAssetLayerGraphUri(entry.contextGraphId, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(entry.ual, '1'));
    const journal = memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => { rows = next; } });
    const handlers: PublishHandler[] = [];
    const restart = () => {
      const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'disabled', journal });
      handlers.push(handler); return handler;
    };
    try {
      await store.insert([{ subject: 'urn:restart-cleanup', predicate: 'urn:p', object: '"overdue"', graph: dataGraph },
        { subject: entry.ual, predicate: 'http://dkg.io/ontology/status', object: '"tentative"', graph: graphs.metaGraphUri(entry.contextGraphId) }]);
      for (let attempt = 0; attempt < 2; attempt++) {
        const handler = restart();
        expect(await handler.restorePendingPublishes()).toBe(1);
        await handler.pausePendingExpiry();
        expect(rows).toHaveLength(1); expect(rows[0].awaitingConfirmationRecovery).toBeUndefined();
        expect(vi.getTimerCount()).toBe(0);
        await expect(store.query('ASK { GRAPH ?g { <urn:restart-cleanup> <urn:p> "overdue" } }')).resolves.toMatchObject({ value: true });
      }
      const handler = restart(); expect(await handler.restorePendingPublishes()).toBe(1);
      await vi.advanceTimersByTimeAsync(1); await handler.pausePendingExpiry();
      expect(handler.hasPendingPublishes).toBe(false); expect(rows).toEqual([]);
      await expect(store.query('ASK { GRAPH ?g { <urn:restart-cleanup> <urn:p> "overdue" } }')).resolves.toMatchObject({ value: false });
      await expect(store.query(`ASK { GRAPH ?g { <${entry.ual}> <http://dkg.io/ontology/status> "tentative" } }`)).resolves.toMatchObject({ value: false });
    } finally { await Promise.all(handlers.map(handler => handler.pausePendingExpiry())); await store.close(); }
  });

  it.each(['admission', 'removal', 'completion'] as const)('contains a failed background %s write and drains its successor at shutdown', async operation => {
    const store = new OxigraphStore();
    let rows: JournalEntry[] = []; let failNext = operation === 'admission'; let blockNext = false; let failures = 0;
    const writing = gate(); const entered = gate(); const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    const nextTurn = () => new Promise<void>(resolve => setImmediate(resolve));
    process.on('unhandledRejection', onUnhandled);
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => {
        if (failNext) { failNext = false; failures++; throw new Error('background disk failure'); }
        if (blockNext) { entered.release(); await writing.promise; }
        rows = next;
      } }) });
    const owner = new ChainEventPoller({ chain: new MockChainAdapter(), publishHandler: handler });
    let stopping: Promise<void> | undefined;
    try {
      expect(decodePublishAck(await handler.handler(publish, publishPeer())).accepted).toBe(true);
      await nextTurn();
      if (operation !== 'admission') {
        failNext = true;
        if (operation === 'removal') expect(await handler.confirmPublish(ual)).toBe(true);
        else pendingRegistry(handler).completeRecovery(pendingRegistry(handler).confirmationScan.revision);
        await nextTurn();
      }
      expect(failures).toBe(1); expect(unhandled).toEqual([]);
      blockNext = true;
      const nextUal = `did:dkg:mock:0/${author}/2`;
      if (operation === 'removal') {
        const request = decodePublishRequest(publish);
        const replacement = encodePublishRequest({ ...request, ual: nextUal, startKAId: 2n, endKAId: 2n,
          nquads: new TextEncoder().encode('<urn:next-journal> <urn:p> "retained" .'),
          kas: [{ ...request.kas[0], tokenId: 2, rootEntity: 'urn:next-journal' }] });
        expect(decodePublishAck(await handler.handler(replacement, publishPeer())).accepted).toBe(true);
      } else expect(await handler.confirmPublish(ual)).toBe(true);
      await entered.promise;
      let stopped = false;
      stopping = owner.stop().then(() => { stopped = true; });
      await nextTurn(); expect(stopped).toBe(false);
      writing.release(); await stopping; await nextTurn();
      expect(stopped).toBe(true); expect(unhandled).toEqual([]); expect(failures).toBe(1);
      expect(rows.map(row => row.ual)).toEqual(operation === 'removal' ? [nextUal] : []);
    } finally {
      writing.release(); await stopping; await owner.stop(); await nextTurn();
      process.off('unhandledRejection', onUnhandled); await store.close();
    }
  });

  it.each(['confirmation', 'expiry', 'transient-admission'] as const)('preserves completed recovery and remaining expiry after %s removal', async removal => {
    vi.useFakeTimers(); let now = 0; let head = 1_000_000;
    let rows = [journalEntry({ ual: 'urn:first', createdAt: Date.now() - 3_570_000 }),
      journalEntry({ ual: 'urn:remaining', createdAt: Date.now() - 3_540_000, rootEntities: ['urn:remaining-data'] })];
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'enabled',
      journal: memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => { rows = next; } }) });
    const { adapter, filters } = makeChain({ head: () => head });
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: handler, clock: () => now });
    try {
      await store.insert([{ subject: 'urn:remaining-data', predicate: 'urn:p', object: '"retained"',
        graph: new GraphManager(store).dataGraphUri('contextGraph-1') }]);
      await handler.restorePendingPublishes();
      do { now += 12_000; await poll(owner); } while (filters.at(-1)!.toBlock! < head);
      if (removal === 'confirmation') expect(await handler.confirmPublish('urn:first')).toBe(true);
      if (removal === 'transient-admission') {
        rows = [...rows, journalEntry({ ual: 'urn:transient' })];
        expect(await handler.restorePendingPublishes()).toBe(1);
        expect(await handler.confirmPublish('urn:transient')).toBe(true);
      }
      await vi.advanceTimersByTimeAsync(30_001);
      expect(rows.map(row => row.ual)).toEqual(['urn:remaining']);
      head++; now += 12_000; await poll(owner);
      expect(filters.at(-1)).toMatchObject({ fromBlock: 1_000_001, toBlock: 1_000_001 });
      expect(rows[0].awaitingConfirmationRecovery).toBeUndefined();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(handler.hasPendingPublishes).toBe(false); expect(rows).toEqual([]);
      await expect(store.query('ASK { GRAPH ?g { <urn:remaining-data> <urn:p> "retained" } }')).resolves.toMatchObject({ value: false });
    } finally { await owner.stop(); await store.close(); }
  });

  it.each(['enabled', 'disabled', 'preserve-persisted'] as const)('batches %s restoration and retains original expiry deadlines', async confirmationRecovery => {
    vi.useFakeTimers();
    const store = new OxigraphStore();
    let rows = [1, 2].map(id => journalEntry({ ual: `urn:restored:${id}`, createdAt: Date.now() - 3_570_000 }));
    const save = vi.fn(async (next: JournalEntry[]) => { rows = next; });
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery,
      journal: memoryPublishJournal({ load: async () => rows, save }) });
    try {
      expect(await handler.restorePendingPublishes()).toBe(2);
      await handler.pausePendingExpiry(); handler.resumePendingExpiry();
      expect(save).toHaveBeenCalledTimes(confirmationRecovery === 'preserve-persisted' ? 0 : 1);
      expect(await handler.restorePendingPublishes()).toBe(0);
      if (confirmationRecovery === 'enabled') pendingRegistry(handler).completeRecovery(pendingRegistry(handler).confirmationScan.revision);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(handler.hasPendingPublishes).toBe(true);
      await vi.advanceTimersByTimeAsync(2);
      await handler.pausePendingExpiry();
      expect(handler.hasPendingPublishes).toBe(false); expect(rows).toEqual([]);
      expect(save.mock.calls.slice(-2).map(([entries]) => entries.length)).toEqual([1, 0]);
    } finally { await handler.pausePendingExpiry(); await store.close(); }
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
      pendingRegistry(handler).completeRecovery(pendingRegistry(handler).confirmationScan.revision);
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

  it('stop drains cleanup before the journal can forget the publish, then waits for the journal', async () => {
    vi.useFakeTimers();
    const cleanup = gate(); const journal = gate(); const cleanupEntered = gate(); const journalEntered = gate();
    let blockJournal = false;
    let savingEmpty = false;
    const store = new OxigraphStore();
    let rows = [journalEntry()];
    const handler = new PublishHandler(store, new TypedEventBus(), { confirmationRecovery: 'disabled',
      journal: memoryPublishJournal({ load: async () => rows, save: async (next: JournalEntry[]) => {
        if (blockJournal && !next.length) { savingEmpty = true; journalEntered.release(); await journal.promise; }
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
      await cleanupEntered.promise;
      expect(savingEmpty).toBe(false);
      expect(handler.hasPendingPublishes).toBe(true);
      expect(rows).toHaveLength(1);
      let stopped = false;
      stopping = owner.stop().then(() => { stopped = true; });
      await vi.advanceTimersByTimeAsync(1); expect(stopped).toBe(false);
      cleanup.release();
      await journalEntered.promise;
      expect(rows).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1); expect(stopped).toBe(false);
      journal.release();
      await stopping;
      expect(stopped).toBe(true); expect(rows).toEqual([]); expect(vi.getTimerCount()).toBe(0);
    } finally { cleanup.release(); journal.release(); await stopping; await owner.stop(); await store.close(); }
  });
});
