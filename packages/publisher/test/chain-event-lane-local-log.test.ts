import type { ChainEvent, EventScanHorizonLease } from '@origintrail-official/dkg-chain';
import { describe, expect, it } from 'vitest';
import { ChainEventPoller, type ChainEventPollerLane } from '../src/chain-event-poller.js';
import { makeChain, makeHandler } from './helpers/chain-event-lane-fixture.js';

const POLL_MS = 12_000;
/** One block every 5 seconds. */
const headAt = (ms: number) => 1_000 + Math.floor(ms / 5_000);
const update = (blockNumber: number): ChainEvent => ({ type: 'KnowledgeAssetUpdated', blockNumber,
  data: { batchId: String(blockNumber), merkleRoot: '0x' + '44'.repeat(32), txHash: `0x${blockNumber}` } });

interface LogState { readonly through?: number; readonly coveredFromBlock?: number; readonly blocksBehindHead?: number; readonly holds?: () => boolean }

/**
 * The update lane of a node with a local log. `log` says what the log can lend at a time, or that it lends nothing.
 * A page read under a lease comes from the log; every other page and each head read is a request.
 */
function nodeWith(log: (nowMs: number) => LogState | undefined, options: { events?: ChainEvent[]; legacyCursor?: boolean } = {}) {
  const clock = { now: 0 };
  const requests: { readonly kind: 'head' | 'logs'; readonly atMs: number }[] = [];
  let leased = false;
  const { adapter, filters } = makeChain({
    head: () => headAt(clock.now), events: options.events ?? [],
    onHead: () => { requests.push({ kind: 'head', atMs: clock.now }); },
    onListen: () => { if (!leased) requests.push({ kind: 'logs', atMs: clock.now }); },
    eventScanLease: (): EventScanHorizonLease | undefined => {
      const state = log(clock.now);
      leased = state !== undefined;
      return state && { throughBlockNumber: state.through ?? headAt(clock.now), coveredFromBlock: state.coveredFromBlock ?? 0,
        blocksBehindHead: state.blocksBehindHead ?? 0, holds: async () => state.holds?.() ?? true };
    },
  });
  const seen: { readonly block: number; readonly atMs: number }[] = [];
  const saved: [ChainEventPollerLane | 'all', number][] = [];
  const poller = new ChainEventPoller({
    chain: adapter, publishHandler: makeHandler(), intervalMs: POLL_MS, clock: () => clock.now,
    cursorPersistence: options.legacyCursor
      ? { async load() { return undefined; }, async save(block) { saved.push(['all', block]); } }
      : { async loadLane() { return undefined; }, async saveLane(lane, block) { saved.push([lane, block]); } },
    onCollectionUpdated: async ({ blockNumber }) => { seen.push({ block: blockNumber, atMs: clock.now }); },
  });
  const poll = async () => {
    await (poller as unknown as { poll(): Promise<boolean> }).poll();
    await new Promise((resolve) => setImmediate(resolve));
  };
  /** Every poll from the present time until `untilMs`. */
  const runUntil = async (untilMs: number) => { for (; clock.now <= untilMs; clock.now += POLL_MS) await poll(); };
  return { runUntil, requests, filters, seen, saved };
}

describe('the lane of updates on a node with a local log', () => {
  it('reads an update from the log within one poll, and sends no request in an hour', async () => {
    const node = nodeWith(() => ({}), { events: [update(1_005), update(1_300)] });
    await node.runUntil(3_600_000);
    // Block 1,005 comes after 25 seconds, block 1,300 after 1,500.
    expect(node.seen).toEqual([{ block: 1_005, atMs: 36_000 }, { block: 1_300, atMs: 1_500_000 }]);
    expect(node.requests).toEqual([]);
    expect(node.saved.at(-1)).toEqual(['collectionUpdates', headAt(3_600_000)]);
  });

  it('asks an endpoint once a minute, as before, when the log lends nothing', async () => {
    const node = nodeWith(() => undefined, { events: [update(1_005)] });
    await node.runUntil(3_599_000);
    expect(node.requests.filter(({ kind }) => kind === 'head')).toHaveLength(60);
    expect(node.requests.filter(({ kind }) => kind === 'logs')).toHaveLength(60);
    expect(node.seen).toEqual([{ block: 1_005, atMs: 60_000 }]);
  });

  it('asks an endpoint only after a minute without the log', async () => {
    // The log is too old for two minutes, from 120 to 240 seconds.
    const node = nodeWith((now) => now > 120_000 && now <= 240_000 ? undefined : {});
    await node.runUntil(600_000);
    expect(node.requests.filter(({ kind }) => kind === 'head').map(({ atMs }) => atMs)).toEqual([180_000, 240_000]);
  });

  it.each<[string, (now: number) => LogState]>([
    ['is behind the chain', (now) => ({ through: headAt(now) - 1, blocksBehindHead: 1 })],
    ['is behind what the lane has read', (now) => now === 0 ? {} : { through: 990 }],
    ['does not hold the blocks to scan', (now) => ({ coveredFromBlock: now === 0 ? 0 : headAt(now) })],
  ])('keeps to the minute while the log %s', async (_, log) => {
    const node = nodeWith(log);
    await node.runUntil(48_000);
    expect(node.filters).toHaveLength(1);
    expect(node.requests).toEqual([]);
  });

  it('comes back at the next poll, without a failure, when the log moves on during such a turn', async () => {
    let moved = false;
    const node = nodeWith((now) => ({ holds: () => !(now === 12_000 && (moved = true)) }), { events: [update(1_001)] });
    await node.runUntil(24_000);
    expect(moved).toBe(true);
    expect(node.seen).toEqual([{ block: 1_001, atMs: 24_000 }]);
    expect(node.requests).toEqual([]);
  });

  it('comes back at the next poll when the log moves on before the position is saved', async () => {
    let looks = 0;
    // The first look ends the scan, the second one is for the save.
    const node = nodeWith((now) => ({ holds: () => now !== 12_000 || ++looks !== 2 }));
    await node.runUntil(24_000);
    expect(looks).toBe(2);
    expect(node.saved.map(([, block]) => block)).toEqual([headAt(0), headAt(24_000)]);
    expect(node.requests).toEqual([]);
  });

  it('keeps to the minute after a failure', async () => {
    const events = [update(1_001)];
    const node = nodeWith(() => ({}), { events });
    await node.runUntil(0);
    // A row that can't be read fails the scan.
    events.push({ type: 'KnowledgeAssetUpdated', blockNumber: 1_002, data: { merkleRoot: 'unreadable' } });
    await node.runUntil(60_000);
    expect(node.filters).toHaveLength(2);
    events.pop();
    await node.runUntil(84_000);
    expect(node.filters.length).toBeGreaterThan(2);
    expect(node.requests).toEqual([]);
  });

  it('works the same with one saved position for all lanes', async () => {
    const node = nodeWith(() => ({}), { events: [update(1_005)], legacyCursor: true });
    await node.runUntil(60_000);
    expect(node.seen).toEqual([{ block: 1_005, atMs: 36_000 }]);
    expect(node.saved.at(-1)).toEqual(['all', headAt(60_000)]);
    expect(node.requests).toEqual([]);
  });
});
