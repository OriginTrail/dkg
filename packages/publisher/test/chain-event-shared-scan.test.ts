import { describe, expect, it } from 'vitest';
import type { ChainAdapter, ChainEvent, EventFilter } from '@origintrail-official/dkg-chain';
import type { Logger } from '@origintrail-official/dkg-core';
import { chainEventReplayIdentity } from '../src/chain-event-boundary.js';
import { liveTailCursorPolicy } from '../src/chain-event-cursor-policy.js';
import { ChainEventLaneRunner, type ChainEventPollerLane, type ChainEventPollerLaneSpec } from '../src/chain-event-lane-runner.js';

function fixture(options: { failSecond?: boolean; events?: number; lease?: boolean; legacy?: boolean } = {}) {
  const saved = new Map<ChainEventPollerLane, number>([['publish', 100], ['allocatorReconcile', 100]]);
  const scans: EventFilter[] = [];
  const delivered: string[] = [];
  let failSecond = options.failSecond;
  let now = 0;
  let head = 110;
  const chain = {
    getBlockNumber: async () => head,
    getEventScanSourceId: () => 'source-1',
    ...(options.lease ? { acquireEventScanHorizonLease: async () => ({ throughBlockNumber: head, holds: async () => true }) } : {}),
    async *listenForEvents(filter: EventFilter): AsyncIterable<ChainEvent> {
      scans.push(filter);
      for (let i = 0; i < (options.events ?? 1); i++) {
        yield { type: 'KCCreated', blockNumber: filter.fromBlock!, data: { index: i, value: 'original' } };
      }
    },
  } as unknown as ChainAdapter;
  const lanes: ChainEventPollerLaneSpec[] = (['publish', 'allocatorReconcile'] as const).map(name => ({
    name, enabled: () => true, eventTypes: () => ['KCCreated'], cadenceMs: 20,
    cursorPolicy: () => liveTailCursorPolicy({ legacyAggregateCursor: true }),
    async dispatch(event) {
      if (name === 'allocatorReconcile' && failSecond) throw new Error('dispatch failed');
      delivered.push(`${name}:${event.data.value}`);
      event.data.value = 'changed by this lane';
    },
  }));
  const makeRunner = () => new ChainEventLaneRunner({
    chain, lanes, maxRange: 100, clock: () => now,
    log: { info() {}, warn() {}, error() {} } as unknown as Logger,
    cursorPersistence: options.legacy
      ? { load: async () => Math.min(...saved.values()), save: async (block) => { saved.set('publish', block); saved.set('allocatorReconcile', block); } }
      : { loadLane: async lane => saved.get(lane), saveLane: async (lane, block) => { saved.set(lane, block); } },
  });
  return { makeRunner, saved, scans, delivered, lanes, chain,
    advance() { now += 60_000; head += 10; }, tick() { now += 60_000; }, recover() { failSecond = false; } };
}

describe('compatible chain event scans', () => {
  it('reads a common live range once, while giving each lane its own event and cursor', async () => {
    const f = fixture();
    await f.makeRunner().poll();
    expect(f.scans).toEqual([{ eventTypes: ['KCCreated'], fromBlock: 101, toBlock: 110 }]);
    expect(f.delivered).toEqual(['publish:original', 'allocatorReconcile:original']);
    expect([...f.saved.values()]).toEqual([110, 110]);
  });

  it('keeps the successful lane durable when its sibling fails, then resumes only the failed range', async () => {
    const f = fixture({ failSecond: true });
    await f.makeRunner().poll();
    expect(f.scans).toHaveLength(1);
    expect([...f.saved.values()]).toEqual([110, 100]);
    f.recover();
    await f.makeRunner().poll();
    expect(f.scans).toHaveLength(2);
    expect(f.delivered).toEqual(['publish:original', 'allocatorReconcile:original']);
    expect([...f.saved.values()]).toEqual([110, 110]);
  });

  it('re-reads identical replay bounds after a reorg instead of retaining a scan across polls', async () => {
    const f = fixture();
    let blockHash = '0xold';
    const seen: string[] = [];
    const scan = f.chain.listenForEvents;
    f.chain.listenForEvents = async function* (filter) {
      for await (const event of scan(filter)) {
        event.data.blockHash = blockHash;
        yield event;
      }
    };
    for (const lane of f.lanes) {
      f.saved.set(lane.name, 110);
      lane.replay = { lookbackBlocks: 10, identity: chainEventReplayIdentity };
      lane.dispatch = async event => { seen.push(`${lane.name}:${event.data.blockHash}`); };
    }
    const runner = f.makeRunner();
    await runner.poll();
    blockHash = '0xreplacement';
    f.tick(); // Same head and exact filter/range; only time and upstream evidence change.
    await runner.poll();
    expect(f.scans).toEqual(Array.from({ length: 2 }, () => ({ eventTypes: ['KCCreated'], fromBlock: 101, toBlock: 110 })));
    expect(seen).toEqual(['publish:0xold', 'allocatorReconcile:0xold', 'publish:0xreplacement', 'allocatorReconcile:0xreplacement']);
    expect([...f.saved.values()]).toEqual([110, 110]);
  });

  it('keeps distinct cadences, ranges and filters independent', async () => {
    for (const difference of ['cadence', 'range', 'filter'] as const) {
      const f = fixture();
      if (difference === 'cadence') f.lanes[1]!.cadenceMs = 40;
      if (difference === 'range') f.saved.set('allocatorReconcile', 105);
      if (difference === 'filter') f.lanes[1]!.eventTypes = () => ['ProfileCreated'];
      await f.makeRunner().poll();
      expect(f.scans, difference).toHaveLength(2);
    }
  });

  it('never shares observations between independently issued index leases', async () => {
    const f = fixture({ lease: true });
    await f.makeRunner().poll();
    expect(f.scans).toHaveLength(2);
  });

  it('keeps the legacy aggregate cursor at a failed sibling across restart', async () => {
    const f = fixture({ legacy: true, failSecond: true });
    await f.makeRunner().poll();
    expect([...f.saved.values()]).toEqual([100, 100]);
    f.recover();
    await f.makeRunner().poll();
    expect([...f.saved.values()]).toEqual([110, 110]);
  });

  it('re-reads when dispatch retires the contract source', async () => {
    const f = fixture();
    const dispatch = f.lanes[0]!.dispatch;
    f.lanes[0]!.dispatch = async (...args) => {
      await dispatch(...args);
      f.chain.getEventScanSourceId = () => 'source-2';
    };
    await f.makeRunner().poll();
    expect(f.scans).toHaveLength(2);
    expect([...f.saved.values()]).toEqual([110, 110]);
  });

  it('does not reuse a partial scan after the first consumer fails', async () => {
    const f = fixture();
    f.lanes[0]!.dispatch = async () => { throw new Error('first consumer failed'); };
    await f.makeRunner().poll();
    expect(f.scans).toHaveLength(2);
    expect([...f.saved.values()]).toEqual([100, 110]);
  });

  it('keeps adapters without source identity on independent scans', async () => {
    const f = fixture();
    delete f.chain.getEventScanSourceId;
    await f.makeRunner().poll();
    expect(f.scans).toHaveLength(2);
  });

  it('never reuses an upstream scan that throws after emitting a prefix', async () => {
    const f = fixture();
    const scan = f.chain.listenForEvents;
    let first = true;
    f.chain.listenForEvents = async function* (filter) {
      yield* scan(filter);
      if (first) { first = false; throw new Error('RPC lost after prefix'); }
    };
    await f.makeRunner().poll();
    expect(f.scans).toHaveLength(2);
    expect([...f.saved.values()]).toEqual([100, 110]);
  });

  it('retries a cached consumer whose source changes during its dispatch', async () => {
    const f = fixture();
    f.lanes[1]!.dispatch = async () => { f.chain.getEventScanSourceId = () => 'retired'; };
    await f.makeRunner().poll();
    expect(f.scans).toHaveLength(1);
    expect([...f.saved.values()]).toEqual([110, 100]);
  });

  it('streams oversized or uncloneable event values independently', async () => {
    for (const value of ['x'.repeat(600_000), () => undefined]) {
      const f = fixture();
      const scan = f.chain.listenForEvents;
      f.chain.listenForEvents = async function* (filter) {
        for await (const event of scan(filter)) { event.data.extra = value; yield event; }
      };
      await f.makeRunner().poll();
      expect(f.scans).toHaveLength(2);
      expect(f.delivered).toEqual(['publish:original', 'allocatorReconcile:original']);
      expect([...f.saved.values()]).toEqual([110, 110]);
    }
  });

  it('falls back to independent streaming for a dense range without truncating delivery', async () => {
    const f = fixture({ events: 300 });
    await f.makeRunner().poll();
    expect(f.scans).toHaveLength(2);
    expect(f.delivered).toHaveLength(600);
    expect([...f.saved.values()]).toEqual([110, 110]);
  });
});
