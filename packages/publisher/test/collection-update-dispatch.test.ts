import { describe, expect, it, vi } from 'vitest';
import { liveTailCursorPolicy } from '../src/chain-event-cursor-policy.js';
import { ChainEventLaneRunner } from '../src/chain-event-lane-runner.js';
import { createOperationContext, Logger } from '@origintrail-official/dkg-core';
import type { ChainEvent } from '@origintrail-official/dkg-chain';
import { ChainEventPoller } from '../src/chain-event-poller.js';
import { CollectionUpdateDispatchQueue } from '../src/collection-update-dispatch-queue.js';
import { prepareCollectionUpdateEvent } from '../src/chain-event-boundary.js';
import { makeChain, makeHandler } from './helpers/chain-event-lane-fixture.js';

const root = '0x' + '44'.repeat(32);
const update = (block: number): ChainEvent => ({ type: 'KnowledgeAssetUpdated', blockNumber: block,
  data: { batchId: String(block), merkleRoot: root, txHash: `tx-${block}`, logIndex: 0, blockHash: `block-${block}` } });
const context = createOperationContext('sync');
function record(queue: CollectionUpdateDispatchQueue, block: number) {
  const item = prepareCollectionUpdateEvent(update(block));
  return queue.record(item, context);
}
const poll = async (owner: ChainEventPoller) => {
  await (owner as unknown as { poll(): Promise<void> }).poll();
  await owner.waitForCurrentPoll();
};

describe('collection update delivery outside scan leases', () => {
  it('automatically bounds persistence from the replay policy alone', async () => {
    const { adapter } = makeChain({ head: 100, events: [update(50)] });
    const saved: number[] = [];
    const queue = new CollectionUpdateDispatchQueue();
    const runner = new ChainEventLaneRunner({
      chain: adapter, clock: () => 0, maxRange: 9_000, log: new Logger('retention-test'),
      cursorPersistence: { loadLane: async () => undefined, saveLane: async (_, block) => { saved.push(block); } },
      lanes: [{
        name: 'collectionUpdates', enabled: () => true, eventTypes: () => ['KnowledgeAssetUpdated'],
        cursorPolicy: () => liveTailCursorPolicy({ legacyAggregateCursor: true }), cadenceMs: 60_000,
        replay: {
          lookbackBlocks: 64, retention: queue,
          prepare: incoming => {
            const payload = prepareCollectionUpdateEvent(incoming);
            return { ...payload, dispatch: async ctx => queue.record(payload, ctx) ? undefined : false };
          },
        },
      }],
    });
    await runner.poll();
    expect(queue.oldestRetainedBlock()).toBe(50);
    expect(saved).toEqual([49]);
  });

  it('retires updates above a reset live head and forgets their replay evidence', async () => {
    let now = 0; let head = 95_000;
    const events = [update(head)];
    const { adapter } = makeChain({ head: () => head, events });
    const seen: number[] = []; const saved: number[] = [];
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: makeHandler(), clock: () => now,
      cursorPersistence: { loadLane: async () => undefined, saveLane: async (_lane, block) => { saved.push(block); } },
      onCollectionUpdated: async ({ blockNumber }) => {
        seen.push(blockNumber);
        if (blockNumber === 95_000) throw new Error('reverted update');
      },
    });
    await poll(owner);
    head = 50_000; events.push(update(head)); now += 60_000; await poll(owner);
    expect(seen).toEqual([95_000, 50_000]);
    expect(saved.at(-1)).toBe(49_999);
    now += 60_000; await poll(owner);
    expect(saved.at(-1)).toBe(50_000);
    expect(seen).toEqual([95_000, 50_000]);
    // A later canonical occurrence of the same identity must be eligible again.
    for (head = 55_000; head <= 95_000; head += 5_000) { now += 60_000; await poll(owner); }
    expect(seen).toEqual([95_000, 50_000, 95_000]);
  });

  it('keeps retained work when only the index horizon regresses', async () => {
    let horizon = 200; let now = 0;
    const { adapter } = makeChain({ head: 200, events: [update(160)],
      eventScanLease: () => ({ throughBlockNumber: horizon, holds: async () => true }) });
    const seen: number[] = [];
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: makeHandler(), clock: () => now,
      onCollectionUpdated: async ({ blockNumber }) => {
        seen.push(blockNumber);
        if (seen.length === 1) throw new Error('retry');
      },
    });
    await poll(owner);
    horizon = 100; now = 60_000; await poll(owner);
    expect(seen).toEqual([160, 160]);
  });

  it('keeps the failed ceiling while independent retained and new updates make progress', async () => {
    const queue = new CollectionUpdateDispatchQueue(3, 10);
    record(queue, 50); record(queue, 51);
    const failed = vi.fn(); const healthy: number[] = [];
    const deliver = async ({ blockNumber }: { blockNumber: number }) => {
      if (blockNumber === 50) throw new Error('persistent');
      healthy.push(blockNumber);
    };
    for (const time of [0, 10, 11, 30, 70]) {
      if (time === 11) record(queue, 52);
      await queue.drain(time, deliver, failed);
      expect(queue.oldestRetainedBlock()).toBe(50);
    }
    expect(failed.mock.calls.map(call => call[2])).toEqual([1, 2, 3, 4]);
    expect(healthy).toEqual([51, 52]);
  });


  it('persists a recoverable scan before a blocked callback can expire its lease', async () => {
    let revision = 0;
    const { adapter, filters } = makeChain({ head: 100, events: [update(50), update(51)],
      eventScanLease: () => { const issued = revision; return { throughBlockNumber: 100, holds: async () => issued === revision }; } });
    const saved: number[] = [];
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const began = new Promise<void>(resolve => { entered = resolve; });
    const seen: number[] = []; let now = 0;
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: makeHandler(), clock: () => now,
      cursorPersistence: { loadLane: async () => undefined, saveLane: async (_lane, block) => { saved.push(block); } },
      onCollectionUpdated: async ({ blockNumber }) => {
        seen.push(blockNumber);
        if (blockNumber === 50) { entered(); await gate; }
        revision++;
      },
    });
    const pending = poll(owner);
    await began;
    expect(saved).toEqual([49]); // restart must rediscover both retained nudges
    expect(filters).toHaveLength(1);
    release(); await pending;
    expect(seen).toEqual([50, 51]);
    now = 60_000; await poll(owner);
    expect(seen).toEqual([50, 51]); // replay journal does not duplicate settled delivery
    expect(saved).toEqual([49, 100]);
  });

  it('keeps start-driven scans progressing while one callback spans multiple intervals', async () => {
    vi.useFakeTimers();
    const events = [update(160)];
    let head = 200;
    const { adapter, filters } = makeChain({ head: () => head, events });
    const saved: number[] = []; const seen: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: makeHandler(), intervalMs: 12_000,
      cursorPersistence: { loadLane: async () => undefined, saveLane: async (_lane, block) => { saved.push(block); } },
      onCollectionUpdated: async ({ blockNumber }) => { seen.push(blockNumber); if (blockNumber === 160) await gate; },
    });
    try {
      await owner.start(); await vi.advanceTimersByTimeAsync(0);
      expect(seen).toEqual([160]); expect(saved).toEqual([159]);
      events.push(update(220)); head = 240;
      await vi.advanceTimersByTimeAsync(60_000);
      head = 300; await vi.advanceTimersByTimeAsync(60_000);
      expect(filters).toHaveLength(3);
      expect(filters[2].toBlock).toBe(300);
      expect(filters[2].fromBlock).toBeLessThanOrEqual(160);
      expect(saved).toEqual([159, 159, 159]);
      expect(seen).toEqual([160]); // one physical delivery remains owned
      release(); await owner.waitForCurrentPoll();
      expect(seen).toEqual([160, 220]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(saved.at(-1)).toBe(300);
      expect(seen).toEqual([160, 220]);
    } finally { release(); await owner.stop(); vi.useRealTimers(); }
  });

  it('retires an orphaned failed callback before delivering the replacement fork', async () => {
    const events = [update(160)];
    let head = 200; let now = 0;
    const { adapter, filters } = makeChain({ head: () => head, events });
    const seen: string[] = []; const saved: number[] = [];
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: makeHandler(), clock: () => now,
      cursorPersistence: { loadLane: async () => undefined, saveLane: async (_lane, block) => { saved.push(block); } },
      onCollectionUpdated: async ({ txHash }) => {
        seen.push(txHash);
        if (txHash === 'tx-160') throw new Error('orphan cannot refresh');
      },
    });
    await poll(owner); expect(saved).toEqual([159]);
    // Move beyond the normal 64-block overlap while the old callback stays failed.
    head = 300; now = 60_000; await poll(owner);
    events.splice(0, 1, { ...update(160), data: { ...update(160).data, txHash: 'replacement', blockHash: 'fork-160' } });
    now = 120_000; await poll(owner);
    expect(filters[2].fromBlock).toBe(160);
    expect(seen).toEqual(['tx-160', 'tx-160', 'replacement']);
    now = 180_000; await poll(owner);
    expect(saved.at(-1)).toBe(300);
  });

  it.each([
    { source: 'the live head', leased: false, page: 9_000 },
    { source: 'the local log', leased: true, page: 2_000 },
  ])('reads on to the end of $source while one callback keeps failing', async ({ leased, page }) => {
    const oldest = 100_000; const head = oldest + 40_000; const newest = head - 5;
    const { adapter, filters } = makeChain({ head, events: [update(oldest), update(newest)],
      ...(leased ? { eventScanLease: () => ({ throughBlockNumber: head, holds: async () => true }) } : {}) });
    const saved: number[] = []; const seen = new Set<number>(); let now = 0;
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: makeHandler(), clock: () => now,
      cursorPersistence: { loadLane: async () => oldest - 1, saveLane: async (_lane, block) => { saved.push(block); } },
      onCollectionUpdated: async ({ blockNumber }) => {
        seen.add(blockNumber);
        if (blockNumber === oldest) throw new Error('keeps failing');
      },
    });
    // While a lane is behind, the poller takes its next page at once: `true` asks for that.
    let polls = 0; let behind = true;
    while (behind && polls < 100) {
      behind = await (owner as unknown as { poll(): Promise<boolean> }).poll();
      await owner.waitForCurrentPoll();
      polls += 1;
    }
    expect(behind).toBe(false);
    expect(polls).toBeLessThanOrEqual(Math.ceil(40_000 / (page / 2)) + 1);
    expect(filters.at(-1)?.toBlock).toBe(head);
    now = 60_000; await poll(owner);
    expect(seen).toEqual(new Set([oldest, newest]));
    // A restart still finds the update that has not been taken over.
    expect(new Set(saved)).toEqual(new Set([oldest - 1]));
  });

  it('retains a missing callback when a rescan fails or its lease expires', async () => {
    const events = [update(160)]; let now = 0; let leaseValid = true;
    const { adapter } = makeChain({ head: 200, events,
      eventScanLease: () => ({ throughBlockNumber: 200, holds: async () => leaseValid }) });
    const saved: number[] = []; let attempts = 0;
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: makeHandler(), clock: () => now,
      cursorPersistence: { loadLane: async () => undefined, saveLane: async (_lane, block) => { saved.push(block); } },
      onCollectionUpdated: async () => { attempts++; throw new Error('temporarily unavailable'); },
    });
    await poll(owner); events.length = 0; leaseValid = false;
    now = 60_000; await poll(owner);
    expect(attempts).toBe(2); expect(saved).toEqual([159]);
    leaseValid = true;
    const listen = adapter.listenForEvents;
    adapter.listenForEvents = async function* () {
      yield* [];
      throw new Error('incomplete RPC scan');
    };
    now = 180_000; await poll(owner);
    expect(attempts).toBe(3); expect(saved).toEqual([159]);
    adapter.listenForEvents = listen;
    now = 420_000; await poll(owner);
    expect(attempts).toBe(3); expect(saved.at(-1)).toBe(200);
  });

  it('delivers unpositioned updates from distinct blocks while suppressing exact replays', async () => {
    const events: ChainEvent[] = [50, 50, 51, 51].map(blockNumber => ({
      type: 'KnowledgeAssetUpdated', blockNumber,
      updateIdentity: { eventKind: 'legacy-unpositioned' },
      data: { batchId: '42', merkleRoot: root },
    }));
    const { adapter } = makeChain({ head: 55, events });
    let now = 0;
    const seen: number[] = [];
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: makeHandler(), clock: () => now,
      onCollectionUpdated: async ({ blockNumber }) => { seen.push(blockNumber); },
    });
    await poll(owner);
    expect(seen).toEqual([50, 51]);
    now = 60_000;
    await poll(owner); // both blocks remain inside the reorg overlap
    expect(seen).toEqual([50, 51]);
  });

  it('recovers queue overflow through the next scan without losing or repeating a callback', async () => {
    const events = Array.from({ length: 2_049 }, (_, i) => update(i + 1));
    const { adapter, filters } = makeChain({ head: 2_100, events });
    const saved: number[] = [];
    const delivered: number[] = [];
    let now = 0;
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: makeHandler(), clock: () => now,
      cursorPersistence: { loadLane: async () => 1, saveLane: async (_lane, block) => { saved.push(block); } },
      onCollectionUpdated: async ({ blockNumber }) => { delivered.push(blockNumber); },
    });
    await poll(owner);
    expect(delivered).toHaveLength(2_048);
    expect(saved).toEqual([]); // the failed range remains recoverable from its previous cursor
    now = 60_000; await poll(owner);
    expect(filters[1].fromBlock).toBe(1);
    expect(delivered).toEqual(events.map(event => event.blockNumber));
    expect(saved).toEqual([2_048]); // callback 2,049 was still pending when the cursor was saved
    now = 120_000; await poll(owner);
    expect(delivered).toHaveLength(2_049);
    expect(saved).toEqual([2_048, 2_100]);
  });

  it('scans through a full failed orphan queue and delivers all canonical replacements', async () => {
    const events = Array.from({ length: 2_048 }, (_, i) => update(i + 2));
    const { adapter, filters } = makeChain({ head: 2_100, events });
    const saved: number[] = []; const seen: string[] = [];
    let now = 0;
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: makeHandler(), clock: () => now,
      cursorPersistence: { loadLane: async () => 1, saveLane: async (_lane, block) => { saved.push(block); } },
      onCollectionUpdated: async ({ txHash }) => {
        seen.push(txHash!);
        if (txHash === 'tx-2') throw new Error('orphan callback fails');
      },
    });
    await poll(owner);
    expect(seen).toEqual(['tx-2']); expect(saved).toEqual([1]);
    events.splice(0, events.length, ...events.map(event => ({ ...event,
      data: { ...event.data, txHash: `replacement-${event.blockNumber}`, blockHash: 'canonical-fork' },
    })));
    now = 60_000; await poll(owner);
    // Admission is refused for the whole range, but a validated complete scan retires the old fork.
    expect(filters[1]).toMatchObject({ fromBlock: 2, toBlock: 2_100 });
    expect(seen).toEqual(['tx-2']); expect(saved).toEqual([1]);
    now = 120_000; await poll(owner);
    expect(seen).toEqual(['tx-2', ...events.map(event => event.data.txHash)]);
    expect(saved).toEqual([1, 1]);
    now = 180_000; await poll(owner);
    expect(seen).toHaveLength(2_049); expect(saved.at(-1)).toBe(2_100);
  });

  it('retries failed callbacks without rescanning their entire range and retains the external refresh ceiling', async () => {
    const { adapter, filters } = makeChain({ head: 100, events: [update(50)] });
    let now = 0; let attempts = 0;
    const saved: number[] = [];
    const owner = new ChainEventPoller({ chain: adapter, publishHandler: makeHandler(), clock: () => now,
      cursorPersistence: { loadLane: async () => undefined, saveLane: async (_lane, block) => { saved.push(block); } },
      collectionUpdatesPersistCeiling: () => 47,
      onCollectionUpdated: async () => { if (++attempts === 1) throw new Error('background store busy'); },
    });
    await poll(owner); expect(saved).toEqual([47]); expect(attempts).toBe(1);
    now = 59_999; await poll(owner); expect(attempts).toBe(1);
    now = 60_000; await poll(owner); expect(attempts).toBe(2);
    now = 120_000; await poll(owner);
    expect(saved.every(block => block === 47)).toBe(true);
    expect(filters[1].fromBlock).toBe(37); // normal bounded reorg overlap, not the failed callback's page
  });

  it('replays a queued nudge after restart from the held durable cursor', async () => {
    const { adapter } = makeChain({ head: 100, events: [update(50)] });
    let saved: number | undefined;
    const persistence = { loadLane: async () => saved, saveLane: async (_lane: string, block: number) => { saved = block; } };
    const first = new ChainEventPoller({ chain: adapter, publishHandler: makeHandler(), cursorPersistence: persistence,
      onCollectionUpdated: async () => { throw new Error('store unavailable'); } });
    await poll(first); expect(saved).toBe(49);
    const received = vi.fn(async () => {});
    const restarted = new ChainEventPoller({ chain: adapter, publishHandler: makeHandler(), cursorPersistence: persistence,
      onCollectionUpdated: received });
    await poll(restarted); expect(received).toHaveBeenCalledOnce();
    expect(received.mock.calls[0]).toEqual([expect.objectContaining({ blockNumber: 50 })]);
  });
});

describe('bounded retained update nudges', () => {
  it('deduplicates pending identities, refuses overflow, and admits the overflow on a later scan', async () => {
    const queue = new CollectionUpdateDispatchQueue(2);
    record(queue, 50); record(queue, 50); record(queue, 51);
    expect(record(queue, 52)).toBe(false);
    expect(queue.oldestRetainedBlock()).toBe(50);
    const delivered: number[] = [];
    await queue.drain(0, async event => { delivered.push(event.blockNumber); }, vi.fn());
    expect(queue.oldestRetainedBlock()).toBeUndefined();
    record(queue, 52);
    await queue.drain(0, async event => { delivered.push(event.blockNumber); }, vi.fn());
    expect(delivered).toEqual([50, 51, 52]);
  });

  it('reconciles a full queue without dropping an unvisited or newly admitted callback', async () => {
    const queue = new CollectionUpdateDispatchQueue(2);
    record(queue, 50); record(queue, 51);
    const scan = queue.beginReplayScan(50, 50);
    expect(record(queue, 52)).toBe(false);
    scan.complete();
    expect(queue.oldestRetainedBlock()).toBe(51);
    expect(record(queue, 52)).toBe(true);
    const delivered: number[] = [];
    await queue.drain(0, async event => { delivered.push(event.blockNumber); }, vi.fn());
    expect(delivered).toEqual([51, 52]);
  });

  it('continues after an in-flight orphan fails following canonical retirement', async () => {
    const queue = new CollectionUpdateDispatchQueue();
    record(queue, 50);
    let reject!: (error: Error) => void;
    const gate = new Promise<void>((_resolve, fail) => { reject = fail; });
    const seen: number[] = []; const failed = vi.fn();
    const drain = queue.drain(0, async event => { seen.push(event.blockNumber); if (event.blockNumber === 50) await gate; }, failed);
    queue.beginReplayScan(50, 50).complete(); record(queue, 51);
    reject(new Error('removed fork'));
    await drain;
    expect(seen).toEqual([50, 51]); expect(failed).not.toHaveBeenCalled();
    expect(queue.oldestRetainedBlock()).toBeUndefined();
  });

  it('retains failed and subsequent nudges, backs off, and releases the ceiling only after all settle', async () => {
    const queue = new CollectionUpdateDispatchQueue(3, 10);
    record(queue, 50); record(queue, 51);
    const failed = vi.fn(); const deliver = vi.fn(async () => { throw new Error('busy'); });
    await queue.drain(0, deliver, failed);
    await queue.drain(9, deliver, failed);
    expect(deliver).toHaveBeenCalledOnce(); expect(failed).toHaveBeenCalledOnce();
    expect(queue.oldestRetainedBlock()).toBe(50);
    const delivered: number[] = [];
    await queue.drain(10, async event => { delivered.push(event.blockNumber); }, failed);
    expect(delivered).toEqual([50, 51]); expect(queue.oldestRetainedBlock()).toBeUndefined();
  });

  it('refuses invalid cursor evidence instead of letting a pending nudge lose its ceiling', () => {
    const queue = new CollectionUpdateDispatchQueue();
    for (const block of [NaN, Infinity, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => prepareCollectionUpdateEvent({ ...update(50), blockNumber: block })).toThrow('safe block');
    }
    expect(queue.oldestRetainedBlock()).toBeUndefined();
  });

  it('owns the delayed payload even if the adapter reuses its event object', async () => {
    const queue = new CollectionUpdateDispatchQueue();
    const incoming = update(50);
    const bytes = new Uint8Array(32).fill(7);
    incoming.data.merkleRoot = bytes;
    const item = prepareCollectionUpdateEvent(incoming);
    queue.record(item, context);
    incoming.data.batchId = 'wrong'; bytes.fill(9);
    const deliver = vi.fn(async () => {});
    await queue.drain(0, deliver, vi.fn());
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({
      batchId: 50n, merkleRoot: new Uint8Array(32).fill(7),
    }), context);
  });

  it('retains an in-flight nudge if shutdown aborts its callback', async () => {
    const queue = new CollectionUpdateDispatchQueue(); const lifetime = new AbortController();
    record(queue, 50);
    await expect(queue.drain(0, async () => { lifetime.abort(); }, vi.fn(), lifetime.signal)).rejects.toThrow();
    expect(queue.oldestRetainedBlock()).toBe(50);
  });
});
