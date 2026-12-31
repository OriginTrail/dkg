import type { EventFilter, EventScanHorizonLease } from '@origintrail-official/dkg-chain';
import { Logger, type LogRecord } from '@origintrail-official/dkg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChainEventLaneCatchUp } from '../src/chain-event-lane-catch-up.js';
import { ChainEventPoller, type ChainEventPollerLane } from '../src/chain-event-poller.js';
import { makeChain, makeHandler } from './helpers/chain-event-lane-fixture.js';

/** A node that was off reads page after page until it is at the head again, without waiting for the poll timer. */

const INTERVAL_MS = 12_000;
/** Well before the first timer tick, and time enough for every page there is. */
const SOON_MS = 1_000;
const PAGE = 9_000;
/** The page of a lane that reads the local log under a scan lease. */
const LEASED_PAGE = 2_000;
/** Where the node stopped, a day of blocks on Base ago. */
const STOPPED_AT = 1_000_000;
const HEAD = STOPPED_AT + 432_000;
const PAGES = 432_000 / PAGE;
const DISCOVERY = 'ContextGraphCreated';
const REGISTERED = 'KnowledgeAssetRegisteredToContextGraph';

const activePollers = new Set<ChainEventPoller>();
const logged: LogRecord[] = [];

/** The cursor after each of the first `count` pages. */
const cursorAfter = (page: number) => STOPPED_AT + page * PAGE;
const cursorsOf = (count: number) => Array.from({ length: count }, (_, page) => cursorAfter(page + 1));

function pollerFrom(cursor: number, options: {
  head?: () => number;
  eventScanLease?: () => EventScanHorizonLease;
  /** Runs before a page is served; a throw fails the page, a promise holds it open. */
  onPage?: (filter: EventFilter) => void | Promise<void>;
  lanes?: readonly ('discovery' | 'registered' | 'updated')[];
  legacyCursor?: boolean;
}) {
  const pages: Array<{ type: string; from: number; to: number; atMs: number }> = [];
  const saved: Partial<Record<ChainEventPollerLane | 'aggregate', number[]>> = {};
  const save = (lane: ChainEventPollerLane | 'aggregate', block: number) => { (saved[lane] ??= []).push(block); };
  let headReads = 0;
  const { adapter } = makeChain({
    head: options.head ?? (() => HEAD),
    onHead: () => { headReads += 1; },
    ...(options.eventScanLease === undefined ? {} : { eventScanLease: options.eventScanLease }),
    onListen: (filter) => {
      pages.push({ type: filter.eventTypes.at(-1)!, from: filter.fromBlock!, to: filter.toBlock!, atMs: Date.now() - startedAtMs });
      return options.onPage?.(filter);
    },
  });
  const lanes = options.lanes ?? ['discovery', 'registered'];
  const poller = new ChainEventPoller({
    chain: adapter,
    publishHandler: makeHandler(),
    intervalMs: INTERVAL_MS,
    cursorPersistence: options.legacyCursor === true
      ? { async load() { return cursor; }, async save(block) { save('aggregate', block); } }
      : { async loadLane() { return cursor; }, async saveLane(lane, block) { save(lane, block); } },
    ...(lanes.includes('discovery') ? { onContextGraphCreated: async () => { /* sink */ } } : {}),
    ...(lanes.includes('registered') ? { onKARegisteredToContextGraph: async () => { /* sink */ } } : {}),
    ...(lanes.includes('updated') ? { onCollectionUpdated: async () => { /* sink */ } } : {}),
  });
  activePollers.add(poller);
  const startedAtMs = Date.now();
  return {
    poller,
    pages,
    saved,
    headReads: () => headReads,
    pagesOf: (type: string) => pages.filter((page) => page.type === type),
  };
}

const lines = (text: string) => logged.filter((record) => record.message.includes(text));

describe('ChainEventPoller of a node that was off', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    logged.length = 0;
    Logger.setSink((record) => { logged.push(record); });
  });
  afterEach(async () => {
    await Promise.all([...activePollers].map((poller) => poller.stop()));
    activePollers.clear();
    Logger.setSink(null);
    vi.useRealTimers();
  });

  it('reads every lane up to the head before the first timer tick, one page per lane in turn', async () => {
    const node = pollerFrom(STOPPED_AT, {});

    await node.poller.start();
    await vi.advanceTimersByTimeAsync(SOON_MS);

    // One page of each lane after the other, and each page saved on its own.
    expect(node.pages.map((page) => page.type)).toEqual(
      Array.from({ length: PAGES }, () => [DISCOVERY, REGISTERED]).flat(),
    );
    expect(node.saved).toEqual({ contextGraphDiscovery: cursorsOf(PAGES), vmReconcile: cursorsOf(PAGES) });
    // One head read serves all lanes of a round.
    expect(node.headReads()).toBe(PAGES);
  });

  it('gives the event loop a turn between two pages', async () => {
    vi.useRealTimers();
    let turns = 0;
    let counting = true;
    const count = () => { turns += 1; if (counting) setImmediate(count); };
    const turnsAtPage: number[] = [];
    const node = pollerFrom(STOPPED_AT, { lanes: ['discovery'], onPage: () => { turnsAtPage.push(turns); } });

    setImmediate(count);
    await node.poller.start();
    await vi.waitFor(() => { expect(node.saved.contextGraphDiscovery?.at(-1)).toBe(HEAD); });
    counting = false;

    expect(turnsAtPage).toHaveLength(PAGES);
    expect(turnsAtPage.slice(1).every((turn, page) => turn > turnsAtPage[page]!)).toBe(true);
  });

  it('lets a lane with a failed page wait out its backoff while the other lane reads on', async () => {
    let refused = 0;
    const node = pollerFrom(STOPPED_AT, {
      onPage: ({ eventTypes, fromBlock }) => {
        if (eventTypes.at(-1) !== REGISTERED || fromBlock !== cursorAfter(3) + 1 || refused > 0) return;
        refused += 1;
        throw new Error('HTTP 429 Too Many Requests');
      },
    });

    await node.poller.start();
    await vi.advanceTimersByTimeAsync(SOON_MS);
    expect(node.saved.contextGraphDiscovery?.at(-1)).toBe(HEAD);
    expect(node.saved.vmReconcile).toEqual(cursorsOf(3));

    // Not one more request for the refused page before its minute is over.
    await vi.advanceTimersByTimeAsync(60_000 - SOON_MS);
    expect(node.pagesOf(REGISTERED)).toHaveLength(4);

    // The next tick after that minute takes it up again, and the lane reads on.
    await vi.advanceTimersByTimeAsync(INTERVAL_MS + SOON_MS);
    expect(node.pagesOf(REGISTERED)[4]).toMatchObject({ from: cursorAfter(3) + 1, atMs: 60_000 + INTERVAL_MS });
    expect(node.saved.vmReconcile?.at(-1)).toBe(HEAD);
  });

  it('does not turn an endpoint that refuses every page into a stream of retries', async () => {
    const node = pollerFrom(STOPPED_AT, { onPage: () => { throw new Error('HTTP 429 Too Many Requests'); } });

    await node.poller.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    // The first page of each lane, then again after 1, 2, 4 and at most 5 minutes more.
    const attempts = [0, 60_000, 180_000, 420_000];
    expect(node.pagesOf(DISCOVERY).map((page) => page.atMs)).toEqual(attempts);
    expect(node.pagesOf(REGISTERED).map((page) => page.atMs)).toEqual(attempts);
    expect(node.saved).toEqual({});
  });

  it('leaves a page alone that is still open when the timer ticks, and reads on right after it', async () => {
    let serve!: () => void;
    const open = new Promise<void>((resolve) => { serve = resolve; });
    const node = pollerFrom(STOPPED_AT, {
      lanes: ['discovery'],
      onPage: ({ fromBlock }) => (fromBlock === cursorAfter(2) + 1 ? open : undefined),
    });

    await node.poller.start();
    await vi.advanceTimersByTimeAsync(2 * INTERVAL_MS + SOON_MS);
    expect(node.pages).toHaveLength(3);
    expect(node.saved.contextGraphDiscovery).toEqual(cursorsOf(2));

    serve();
    await vi.advanceTimersByTimeAsync(SOON_MS);
    expect(node.pages[3]).toMatchObject({ from: cursorAfter(3) + 1, atMs: 2 * INTERVAL_MS + SOON_MS });
    // Every page once, and every save once.
    expect(node.pages).toHaveLength(PAGES);
    expect(node.saved.contextGraphDiscovery).toEqual(cursorsOf(PAGES));
  });

  it('stops in the middle, keeps the pages it has saved and reads on after the next start', async () => {
    let stopped: Promise<void> | undefined;
    const node = pollerFrom(STOPPED_AT, {
      lanes: ['discovery'],
      onPage: ({ fromBlock }) => {
        if (fromBlock === cursorAfter(2) + 1) stopped ??= node.poller.stop();
      },
    });

    await node.poller.start();
    await vi.advanceTimersByTimeAsync(10 * INTERVAL_MS);
    await stopped;

    expect(stopped).toBeDefined();
    expect(node.pages).toHaveLength(3);
    expect(node.saved.contextGraphDiscovery).toEqual(cursorsOf(2));
    // A node that is asked to stop has not failed.
    expect(lines('Poll failed')).toEqual([]);

    await node.poller.start();
    await vi.advanceTimersByTimeAsync(SOON_MS);
    expect(node.pages[3]).toMatchObject({ from: cursorAfter(2) + 1 });
    expect(node.saved.contextGraphDiscovery?.at(-1)).toBe(HEAD);
  });

  it('starts no further page once stopped between two of them', async () => {
    const node = pollerFrom(STOPPED_AT, { lanes: ['discovery'] });
    await node.poller.start();
    await node.poller.waitForCurrentPoll();
    expect(node.pages).toHaveLength(1);

    await node.poller.stop();
    await vi.advanceTimersByTimeAsync(10 * INTERVAL_MS);

    expect(node.pages).toHaveLength(1);
  });

  it('makes one head read and one page per lane and interval at the head', async () => {
    // 60 blocks an interval, as on Base.
    const startMs = Date.now();
    const node = pollerFrom(HEAD, { head: () => HEAD + Math.floor((Date.now() - startMs) / INTERVAL_MS) * 60 });

    await node.poller.start();
    await vi.advanceTimersByTimeAsync(20 * INTERVAL_MS);

    expect(node.headReads()).toBe(21);
    for (const type of [DISCOVERY, REGISTERED]) {
      expect(node.pagesOf(type)).toEqual(Array.from({ length: 20 }, (_, i) => ({
        type, from: HEAD + i * 60 + 1, to: HEAD + (i + 1) * 60, atMs: (i + 1) * INTERVAL_MS,
      })));
    }
  });

  it('goes back to one page per lane and interval once it has caught up', async () => {
    const startMs = Date.now();
    const node = pollerFrom(HEAD - 2 * PAGE, { head: () => HEAD + Math.floor((Date.now() - startMs) / INTERVAL_MS) * 60 });

    await node.poller.start();
    await vi.advanceTimersByTimeAsync(SOON_MS);
    expect([node.pages.length, node.headReads()]).toEqual([4, 2]);

    await vi.advanceTimersByTimeAsync(20 * INTERVAL_MS);
    expect([node.pages.length, node.headReads()]).toEqual([4 + 2 * 20, 2 + 20]);
  });

  it('logs a first poll that fails, and polls again at the next tick', async () => {
    const node = pollerFrom(HEAD - 60, { lanes: ['discovery'] });
    const { publishHandler } = node.poller as unknown as { publishHandler: ReturnType<typeof makeHandler> };
    // The first call is the start itself, the second one the first poll.
    vi.spyOn(publishHandler, 'initializePendingConfirmationRecovery')
      .mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('store not ready'));

    await node.poller.start();
    await vi.advanceTimersByTimeAsync(SOON_MS);
    expect(lines('Poll failed: store not ready')).toHaveLength(1);
    expect(node.pages).toEqual([]);

    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(node.saved.contextGraphDiscovery).toEqual([HEAD]);
  });

  it('keeps an adapter without a chain head on the timer', async () => {
    const node = pollerFrom(STOPPED_AT, { lanes: ['discovery'] });
    delete (node.poller as unknown as { chain: { getBlockNumber?: unknown } }).chain.getBlockNumber;

    await node.poller.start();
    await vi.advanceTimersByTimeAsync(3 * INTERVAL_MS);

    expect(node.pages.map((page) => page.atMs)).toEqual([0, INTERVAL_MS, 2 * INTERVAL_MS, 3 * INTERVAL_MS]);
  });

  it('reads on with one shared cursor as well, of which one leased lane may move per poll', async () => {
    const node = pollerFrom(STOPPED_AT, {
      legacyCursor: true,
      eventScanLease: () => ({ throughBlockNumber: HEAD, holds: async () => true }),
    });

    await node.poller.start();
    await vi.advanceTimersByTimeAsync(SOON_MS);

    expect(node.saved.aggregate?.at(-1)).toBe(HEAD);
    expect(node.pages).toHaveLength(432_000 / LEASED_PAGE + PAGES);
  });

  it('stays at the boundary of a scan lease and asks again at its own cadence', async () => {
    let through = STOPPED_AT + 3 * LEASED_PAGE;
    const node = pollerFrom(STOPPED_AT, {
      lanes: ['registered'],
      eventScanLease: () => ({ throughBlockNumber: through, blocksBehindHead: HEAD - through, holds: async () => true }),
    });

    await node.poller.start();
    await vi.advanceTimersByTimeAsync(INTERVAL_MS);
    expect(node.pages).toHaveLength(3);

    through = HEAD;
    await vi.advanceTimersByTimeAsync(INTERVAL_MS + SOON_MS);
    expect(node.saved.vmReconcile?.at(-1)).toBe(HEAD);
    expect(node.pages).toHaveLength(432_000 / LEASED_PAGE);
    expect(node.headReads()).toBe(0);
  });

  it('says once per lane how far behind it is, and once that it has caught up', async () => {
    // Every page takes 6 seconds, so each lane gains one page in 12 seconds.
    const node = pollerFrom(STOPPED_AT, { onPage: () => { vi.setSystemTime(Date.now() + 6_000); } });

    await node.poller.start();
    await vi.advanceTimersByTimeAsync(SOON_MS);

    // Told after the fourth page, 36 seconds after the first: 44 pages are left.
    expect(lines('blocks behind the chain').map((record) => record.message)).toEqual([
      `Poll lane contextGraphDiscovery is ${44 * PAGE} blocks behind the chain and catches up in about 9 min; `
        + 'until then it learns of new events late',
      `Poll lane vmReconcile is ${44 * PAGE} blocks behind the chain and catches up in about 9 min; `
        + 'until then it learns of new events late',
    ]);
    expect(lines('has caught up').map((record) => record.message)).toEqual([
      'Poll lane contextGraphDiscovery has caught up with the chain',
      'Poll lane vmReconcile has caught up with the chain',
    ]);
  });

  it('goes by the speed of the local log when it reads from there', async () => {
    // The log gains 108,000 blocks a minute. The update lane comes by at the
    // first timer tick after a minute and takes all of them.
    const startMs = Date.now();
    const through = () => Math.min(HEAD, cursorAfter(1) + Math.floor((Date.now() - startMs) / 5_000) * PAGE);
    const node = pollerFrom(STOPPED_AT, {
      lanes: ['updated'],
      eventScanLease: () => ({
        throughBlockNumber: through(), blocksBehindHead: HEAD - through(), holds: async () => true,
      }),
    });

    await node.poller.start();
    await vi.advanceTimersByTimeAsync(6 * INTERVAL_MS + SOON_MS);
    expect(node.saved.collectionUpdates?.at(-1)).toBe(cursorAfter(15));
    expect(lines('blocks behind the chain').map((record) => record.message)).toEqual([
      `Poll lane collectionUpdates is ${33 * PAGE} blocks behind the chain and catches up in about 3 min; `
        + 'until then it learns of new events late',
    ]);

    // The log reaches the head after four minutes, and the lane on its next turn.
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(lines('has caught up')).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(lines('has caught up')).toHaveLength(1);
    expect(node.saved.collectionUpdates?.at(-1)).toBe(HEAD);
  });
});

describe('ChainEventLaneCatchUp', () => {
  it('says nothing about a lane that is back at the head within half a minute', () => {
    const lane = new ChainEventLaneCatchUp();
    expect(lane.afterPage(20_000, 0)).toBeUndefined();
    expect(lane.afterPage(11_000, 29_999)).toBeUndefined();
    expect(lane.afterPage(0, 40_000)).toBeUndefined();
  });

  it('starts over after it has caught up', () => {
    const lane = new ChainEventLaneCatchUp();
    lane.afterPage(400_000, 0);
    expect(lane.afterPage(300_000, 30_000)).toContain('is 300000 blocks behind the chain and catches up in about 2 min');
    expect(lane.afterPage(200_000, 60_000)).toBeUndefined();
    expect(lane.afterPage(0, 120_000)).toBe('has caught up with the chain');
    expect(lane.afterPage(0, 130_000)).toBeUndefined();
    lane.afterPage(400_000, 1_000_000);
    expect(lane.afterPage(399_000, 1_030_000)).toContain('is 399000 blocks behind the chain and catches up in about 200 min');
  });

  it('waits for a gain before it names a speed', () => {
    const lane = new ChainEventLaneCatchUp();
    lane.afterPage(50_000, 0);
    expect(lane.afterPage(50_100, 30_000)).toBeUndefined();
    expect(lane.afterPage(45_000, 60_000)).toContain('about 9 min');
  });
});
