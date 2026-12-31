// SPDX-License-Identifier: Apache-2.0

/**
 * The pace between two applications of author lists of one graph. Each
 * application holds the graph's fence, and live shares are refused meanwhile,
 * so heads that follow an applied one rest before the next is applied, in the
 * receiver's queue and in the background pull of announced heads alike.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Rfc64CatalogApplyPaceV1 } from '../src/internal/catalog-apply-pace.js';
import {
  Rfc64PublicCatalogReceiverV1,
  type Rfc64PublicCatalogReceiverOptionsV1,
} from '../src/rfc64/public-catalog-receiver-v1.js';
import {
  Rfc64AnnouncedCurrentHeadLaneV1,
} from '../src/rfc64/announced-current-head-retry-v1.js';
import {
  Rfc64ReceiverTaskLifecycleV1,
  rfc64ReceiverSchedulingPolicyV1,
  type Rfc64ReceiverLifecycleTaskV1,
} from '../src/rfc64/public-catalog-receiver-task-lifecycle-v1.js';
import { Rfc64PublicCatalogServiceV1 } from '../src/rfc64/public-catalog-service-v1.js';
import {
  RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_PROTOCOL_V1,
  encodeRfc64PublicCatalogHeadAnnouncementV1,
  type Rfc64PublicCatalogHeadAnnouncementV1,
} from '../src/rfc64/public-catalog-transport-v1.js';
import { RFC64_PUBLIC_CATALOG_CURRENT_HEAD_DISCOVERY_PROTOCOL_V1 } from
  '../src/rfc64/public-catalog-current-head-discovery-v1.js';
import type { Rfc64ControlObjectOperationsV1 } from '../src/rfc64/control-object-store-v1.js';

const CG = '0x1111111111111111111111111111111111111111/busy-graph';
const OTHER_CG = '0x1111111111111111111111111111111111111111/other-graph';
const authorAt = (index: number) => `0x${index.toString(16).padStart(40, '0')}`;
const ANA = authorAt(0xa);
const BEN = authorAt(0xb);

function head(version: number, author = ANA, contextGraphId = CG): Rfc64PublicCatalogHeadAnnouncementV1 {
  return {
    kind: 'rfc64-author-catalog-head-availability-v1',
    networkId: 'otp:20430',
    contextGraphId,
    subGraphName: null,
    authorAddress: author,
    catalogEra: '0',
    catalogVersion: String(version),
    policyDigest: `0x${'71'.repeat(32)}`,
    catalogHeadObjectDigest: `0x${version.toString(16).padStart(64, '0')}`,
    signatureVariantDigest: `0x${'bb'.repeat(32)}`,
  } as Rfc64PublicCatalogHeadAnnouncementV1;
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const newPace = () => new Rfc64CatalogApplyPaceV1({ now: () => Date.now() });

/** A receiver whose reconciler holds the graph's lease for `fenceMs(head)`. */
function pacedReceiver(options: {
  fenceMs?: number | ((version: number, author: string) => number);
  /** From the start of a run until it asks for the lease. */
  fetchMs?: number;
  fails?: (version: number) => boolean;
  /** As on a node: a lease is granted when the one before it was released. */
  oneLeaseAtATime?: boolean;
  /** Before the lease is asked for. */
  before?: (name: string) => void;
  receiver?: Rfc64PublicCatalogReceiverOptionsV1;
} = {}) {
  const startedAt = Date.now();
  const pace = newPace();
  const appliedByScope = new Map<string, number>();
  /** `author@version` and the second at which its lease was asked for. */
  const runs: Array<readonly [string, number]> = [];
  /** The same for the second at which the run began. */
  const starts: Array<readonly [string, number]> = [];
  let leasesBefore = Promise.resolve();
  const nextLease = async () => {
    const before = leasesBefore;
    let release!: () => void;
    leasesBefore = new Promise<void>((resolve) => { release = resolve; });
    await before;
    return { release };
  };
  const nameOf = (h: Rfc64PublicCatalogHeadAnnouncementV1) => (
    h.authorAddress === ANA ? 'ana' : h.authorAddress === BEN ? 'ben' : `author${Number(h.authorAddress)}`);
  const receiver = new Rfc64PublicCatalogReceiverV1({
    isHeadSatisfied: async (h) => (
      Number(h.catalogVersion) <= (appliedByScope.get(`${h.contextGraphId}|${h.authorAddress}`) ?? 0)),
    reconcileHead: async (_peerId, h) => {
      const version = Number(h.catalogVersion);
      options.before?.(`${nameOf(h)}@${version}`);
      starts.push([`${nameOf(h)}@${version}`, (Date.now() - startedAt) / 1_000]);
      if (options.fetchMs !== undefined) await wait(options.fetchMs);
      const lease = await pace.duringLease(h, options.oneLeaseAtATime === true ? nextLease : async () => ({ release: () => undefined }));
      runs.push([`${nameOf(h)}@${version}`, (Date.now() - startedAt) / 1_000]);
      try {
        const fence = options.fenceMs ?? 2_000;
        await wait(typeof fence === 'number' ? fence : fence(version, h.authorAddress));
        if (options.fails?.(version) === true) return 'not-found';
        appliedByScope.set(`${h.contextGraphId}|${h.authorAddress}`, version);
        return 'applied';
      } finally {
        lease.release();
      }
    },
  }, { maxAttempts: 1, retryBackoffMs: 0, ...options.receiver, applyPace: pace });
  return { receiver, pace, runs, starts, appliedByScope };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('one graph rests between two lists: the receiver', () => {
  it('applies the heads of a busy author with a rest of three times the fence, always the newest', async () => {
    const { receiver, runs } = pacedReceiver();
    receiver.schedule(head(1), 'ana-node');
    for (let version = 2; version <= 24; version += 1) {
      await pass(1_000);
      receiver.schedule(head(version), 'ana-node');
    }
    await pass(20_000);

    // Fence up for 2 s, then down for 6 s. Without the rest there is a run every 2 s.
    expect(runs).toEqual([['ana@1', 0], ['ana@8', 8], ['ana@16', 16], ['ana@24', 24]]);
    expect(receiver.stats()).toMatchObject({ queued: 0, inFlight: 0, applied: 4, failed: 0 });
  });

  it('rests briefly in a graph whose lists apply quickly', async () => {
    const { receiver, runs } = pacedReceiver({ fenceMs: 200 });
    receiver.schedule(head(1), 'ana-node');
    await pass(100);
    receiver.schedule(head(2), 'ana-node');
    await pass(5_000);
    expect(runs).toEqual([['ana@1', 0], ['ana@2', 0.8]]);

    // Long after the rest a head runs at once.
    receiver.schedule(head(3), 'ana-node');
    await pass(0);
    expect(runs.at(-1)).toEqual(['ana@3', 5.1]);
  });

  it('never rests longer than 30 s', async () => {
    const { receiver, runs } = pacedReceiver({ fenceMs: 20_000 });
    receiver.schedule(head(1), 'ana-node');
    await pass(19_000);
    receiver.schedule(head(2), 'ana-node');
    await pass(32_000);
    expect(runs).toEqual([['ana@1', 0], ['ana@2', 50]]);
  });

  it('counts two lists that run one behind the other as one time under the fence', async () => {
    const { receiver, runs } = pacedReceiver({ fenceMs: (_version, author) => (author === ANA ? 1_000 : 3_000) });
    receiver.schedule(head(1, ANA), 'ana-node');
    receiver.schedule(head(1, BEN), 'ben-node');
    await pass(500);
    receiver.schedule(head(2, ANA), 'ana-node');
    receiver.schedule(head(2, BEN), 'ben-node');
    await pass(30_000);
    // The fence was up for 3 s in all, not for 1 s: the rest lasts 9 s. Then ana has a turn, and ben after the 3 s that follow it.
    expect(runs).toEqual([['ana@1', 0], ['ben@1', 0], ['ana@2', 12], ['ben@2', 16]]);
  });

  it('gives the authors that wait one turn after the other, each with a rest behind it', async () => {
    const { receiver, runs } = pacedReceiver({ fenceMs: 1_000 });
    for (let author = 1; author <= 5; author += 1) receiver.schedule(head(1, authorAt(author)), 'node');
    await pass(5_000);
    for (let author = 1; author <= 5; author += 1) receiver.schedule(head(2, authorAt(author)), 'node');
    await pass(25_000);
    expect(runs.slice(5)).toEqual([
      ['author1@2', 8], ['author2@2', 12], ['author3@2', 16], ['author4@2', 20], ['author5@2', 24],
    ]);
  });

  it.each([
    // Turns every 12 s, and all that still wait after 60 s: they get the four slots, and each slot that is free again.
    ['60 s', 3_000, 100, [100, 112, 124, 136, 148, 160, 160, 160, 160, ...Array.from({ length: 11 }, (_, index) => 163 + 3 * index)]],
    // Turns every 4 s, and after 20 s all the others.
    ['20 s for lists that are quick to apply', 1_000, 60, [60, 64, 68, 72, 76, 80, 80, 80, 80, ...Array.from({ length: 11 }, (_, index) => 81 + index)]],
  ])('ends every wait when a graph has more authors than turns in that time: after %s', async (_limit, fenceMs, from, expected) => {
    const { receiver, starts } = pacedReceiver({ fenceMs, oneLeaseAtATime: true });
    for (let author = 101; author <= 120; author += 1) receiver.schedule(head(1, authorAt(author)), 'node');
    await pass(from * 1_000);
    for (let author = 101; author <= 120; author += 1) receiver.schedule(head(2, authorAt(author)), 'node');
    await pass(150_000);
    expect(starts.slice(20).map(([, at]) => Math.floor(at))).toEqual(expected);
    expect(receiver.stats()).toMatchObject({ queued: 0, inFlight: 0, applied: 40 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('never runs follow-up heads of two busy authors side by side', async () => {
    const { receiver, runs } = pacedReceiver();
    for (let version = 1; version <= 48; version += 1) {
      receiver.schedule(head(version, ANA), 'ana-node');
      receiver.schedule(head(version, BEN), 'ben-node');
      await pass(1_000);
    }
    expect(runs.slice(2).map(([name, at]) => [name.split('@')[0], at])).toEqual([
      ['ana', 8], ['ben', 16], ['ana', 24], ['ben', 32], ['ana', 40], ['ben', 48],
    ]);
  });

  it('gives the turn to the author that has waited longest, not to the head that was queued first', async () => {
    const { receiver, runs } = pacedReceiver();
    receiver.schedule(head(1, ANA), 'ana-node');
    receiver.schedule(head(1, BEN), 'ben-node');
    await pass(3_000);
    receiver.schedule(head(2, ANA), 'ana-node');
    await pass(5_500);
    // Ana's next head comes while hers runs, before ben's.
    receiver.schedule(head(3, ANA), 'ana-node');
    await pass(500);
    receiver.schedule(head(2, BEN), 'ben-node');
    await pass(20_000);
    expect(runs.slice(2)).toEqual([['ana@2', 8], ['ben@2', 16], ['ana@3', 24]]);
  });

  it('does not let a head run early because another one had waited long before it was gone', async () => {
    const { receiver, runs } = pacedReceiver({ fenceMs: 3_000 });
    receiver.schedule(head(1, ANA), 'ana-node');
    receiver.schedule(head(1, BEN), 'ben-node');
    await pass(3_000);
    receiver.schedule(head(2, ANA), 'ana-node');
    await pass(1_000);
    const pulled = receiver.scheduleVerifiedCurrentHeadAndWait([{ announcement: head(3, ANA), remotePeerId: 'ana-node' }]);
    // First heads of other authors keep the fence up all the time.
    for (let second = 4; second < 110; second += 2.5) {
      receiver.schedule(head(1, authorAt(100 + 2 * second)), 'node');
      if (second === 39) receiver.schedule(head(2, BEN), 'ben-node');
      await pass(2_500);
    }
    await expect(pulled).resolves.toMatchObject({ outcome: 'applied' });
    // Ana's head had waited since second 3; ben's has waited 60 s at second 99, not at second 63.
    expect(runs.filter(([name]) => /^(ana|ben)@[23]$/u.test(name))).toEqual([['ana@3', 4], ['ben@2', 99]]);
  });

  it.each([
    ['fails', { maxAttempts: 1 }, 8, []],
    ['is deferred', { isDeferrableError: () => true, admissionDeferralMs: 5_000 }, 8, [['ana@2', 13]]],
  ] as const)('gives the turn back when a run %s before it has a lease', async (_what, options, benAt, later) => {
    let refused = 0;
    const { receiver, runs } = pacedReceiver({
      before: (name) => {
        if (name !== 'ana@2' || refused > 0) return;
        refused += 1;
        throw new Error('the chain is busy');
      },
      receiver: options,
    });
    receiver.schedule(head(1, ANA), 'ana-node');
    receiver.schedule(head(1, BEN), 'ben-node');
    await pass(3_000);
    receiver.schedule(head(2, ANA), 'ana-node');
    receiver.schedule(head(2, BEN), 'ben-node');
    await pass(30_000);
    expect(refused).toBe(1);
    expect(runs.slice(2)).toEqual([['ben@2', benAt], ...later]);
    expect(receiver.stats()).toMatchObject({ queued: 0, inFlight: 0, deferred: 0 });
  });

  it('gives the turn back when a run fails under its lease, after the rest that the lease costs', async () => {
    const { receiver, runs } = pacedReceiver({ fails: (version) => version === 2 });
    receiver.schedule(head(1, ANA), 'ana-node');
    receiver.schedule(head(1, BEN), 'ben-node');
    await pass(3_000);
    receiver.schedule(head(2, ANA), 'ana-node');
    receiver.schedule(head(3, BEN), 'ben-node');
    await pass(30_000);
    expect(runs.slice(2)).toEqual([['ana@2', 8], ['ben@3', 16]]);
  });

  it('never lets the first head of an author wait, and carries on with what was left of the rest', async () => {
    const { receiver, runs } = pacedReceiver();
    receiver.schedule(head(1, ANA), 'ana-node');
    await pass(3_000);
    receiver.schedule(head(2, ANA), 'ana-node');
    receiver.schedule(head(7, BEN), 'ben-node');
    await pass(20_000);
    // 5 s were left at second 3; ben's 2 s add 6 s from second 5 on.
    expect(runs).toEqual([['ana@1', 0], ['ben@7', 3], ['ana@2', 16]]);
  });

  it('ends a wait after 60 s although first heads keep the fence up', async () => {
    const { receiver, runs } = pacedReceiver({ fenceMs: 3_000 });
    receiver.schedule(head(1, ANA), 'ana-node');
    await pass(3_000);
    receiver.schedule(head(2, ANA), 'ana-node');
    for (let author = 101; author <= 135; author += 1) {
      receiver.schedule(head(1, authorAt(author)), 'node');
      await pass(2_000);
    }
    expect(runs.find(([name]) => name === 'ana@2')).toEqual(['ana@2', 63]);
  });

  it('never lets an awaited or a verified current head wait', async () => {
    const { receiver, runs } = pacedReceiver();
    receiver.schedule(head(1), 'ana-node');
    await pass(3_000);
    receiver.schedule(head(2), 'ana-node');
    const awaited = receiver.scheduleManyAndWait([{ announcement: head(3), remotePeerId: 'ana-node' }]);
    await pass(2_000);
    await expect(awaited).resolves.toMatchObject({ outcome: 'applied' });
    const verified = receiver.scheduleVerifiedCurrentHeadAndWait([{ announcement: head(4), remotePeerId: 'ana-node' }]);
    await pass(2_000);
    await expect(verified).resolves.toMatchObject({ outcome: 'applied' });
    expect(runs).toEqual([['ana@1', 0], ['ana@3', 3], ['ana@4', 5]]);
    // The head they overtook needs no run and no rest any more.
    expect(receiver.stats()).toMatchObject({ queued: 0, dedupedAlreadyApplied: 1 });
  });

  it('runs the older heads at once when the newest cannot be applied', async () => {
    const { receiver, runs } = pacedReceiver({ fails: (version) => version === 4 });
    receiver.schedule(head(1), 'ana-node');
    await pass(1_000);
    for (const version of [2, 3, 4]) receiver.schedule(head(version), 'ana-node');
    await pass(12_000);
    expect(runs).toEqual([['ana@1', 0], ['ana@4', 8], ['ana@2', 10], ['ana@3', 12]]);
  });

  it('holds up no other graph', async () => {
    const { receiver, runs } = pacedReceiver();
    receiver.schedule(head(1), 'ana-node');
    receiver.schedule(head(1, BEN, OTHER_CG), 'ben-node');
    await pass(1_000);
    await pass(8_000);
    receiver.schedule(head(2), 'ana-node');
    await pass(3_000);
    // `busy-graph` rests from second 11 on, the other graph's rest was over at second 8.
    receiver.schedule(head(3), 'ana-node');
    receiver.schedule(head(2, BEN, OTHER_CG), 'ben-node');
    await pass(0);
    expect(runs.slice(2)).toEqual([['ana@2', 9], ['ben@2', 12]]);
  });

  it('raises no rest for a sub-graph list, which raises no fence', async () => {
    const pace = newPace();
    const lease = { release: vi.fn() };
    await expect(pace.duringLease({ contextGraphId: CG, subGraphName: 'part', authorAddress: ANA }, async () => lease)).resolves.toBe(lease);
    expect(pace.rests(CG, ANA)).toBe(false);
  });

  it('rests as well after a lease that was not granted', async () => {
    const pace = newPace();
    const refused = pace.duringLease({ contextGraphId: CG, subGraphName: null, authorAddress: ANA }, async () => {
      await wait(1_000);
      throw new Error('not acquired in time');
    });
    const outcome = expect(refused).rejects.toThrow('not acquired in time');
    await pass(1_000);
    await outcome;
    expect(pace.rests(CG, ANA)).toBe(true);
    await pass(3_000);
    expect(pace.rests(CG, ANA)).toBe(false);
  });

  it('leaves no timer behind when the graph is left, and starts anew when it is joined again', async () => {
    const { receiver, runs } = pacedReceiver();
    receiver.schedule(head(1), 'ana-node');
    await pass(3_000);
    receiver.schedule(head(2), 'ana-node');
    expect(vi.getTimerCount()).toBe(1);
    receiver.cancelContextGraph(CG);
    expect(vi.getTimerCount()).toBe(0);
    expect(receiver.stats().queued).toBe(0);

    receiver.schedule(head(3), 'ana-node');
    receiver.schedule(head(4), 'ana-node');
    await pass(0);
    expect(runs).toEqual([['ana@1', 0], ['ana@3', 3]]);
  });

  it('starts anew when the graph is left and joined again in the middle of a turn', async () => {
    const { receiver, pace, runs } = pacedReceiver();
    receiver.schedule(head(1, ANA), 'ana-node');
    receiver.schedule(head(1, BEN), 'ben-node');
    await pass(3_000);
    receiver.schedule(head(2, ANA), 'ana-node');
    receiver.schedule(head(2, BEN), 'ben-node');
    await pass(6_000);
    expect(runs.at(-1)).toEqual(['ana@2', 8]);
    receiver.cancelContextGraph(CG);
    expect(pace.rests(CG, ANA)).toBe(false);
    // What is left of the old run, and its lease, count no more.
    receiver.schedule(head(3, BEN), 'ben-node');
    await pass(1_500);
    receiver.schedule(head(4, BEN), 'ben-node');
    await pass(30_000);
    expect(runs.slice(3)).toEqual([['ben@3', 9], ['ben@4', 17]]);
    expect(pace.rests(CG, ANA)).toBe(false);
    expect(receiver.stats()).toMatchObject({ queued: 0, inFlight: 0 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('closes while a head rests, without a timer and without a run', async () => {
    const { receiver, runs } = pacedReceiver();
    receiver.schedule(head(1), 'ana-node');
    await pass(3_000);
    receiver.schedule(head(2), 'ana-node');
    await receiver.close();
    expect(vi.getTimerCount()).toBe(0);
    await pass(60_000);
    expect(runs).toEqual([['ana@1', 0]]);
    expect(receiver.stats()).toMatchObject({ queued: 0, inFlight: 0 });
  });

  it('stops resting once the queue is half full, so that no new hint is dropped', async () => {
    const { receiver, runs } = pacedReceiver({ receiver: { maxQueue: 8 } });
    receiver.schedule(head(1), 'ana-node');
    await pass(3_000);
    for (const version of [2, 3, 4, 5]) receiver.schedule(head(version), 'ana-node');
    await pass(0);
    expect(runs).toHaveLength(1);
    receiver.schedule(head(6), 'ana-node');
    await pass(0);
    expect(runs).toEqual([['ana@1', 0], ['ana@6', 3]]);
    expect(receiver.stats().droppedQueueFull).toBe(0);
  });
});

describe('lists of one graph that are quick to apply run side by side', () => {
  const authors = (count: number) => Array.from({ length: count }, (_, index) => authorAt(index + 1));
  const announce = (receiver: Rfc64PublicCatalogReceiverV1, version: number, of: readonly string[]) => {
    for (const author of of) receiver.schedule(head(version, author), 'node');
  };
  /** Fences that follow each other without a pause: [first second, last second]. */
  const fences = (runs: ReadonlyArray<readonly [string, number]>, seconds: (name: string) => number) => {
    const spans: Array<[number, number]> = [];
    for (const [name, at] of runs) {
      const last = spans.at(-1);
      const end = Math.round((at + seconds(name)) * 10) / 10;
      if (last !== undefined && at <= last[1]) last[1] = Math.max(last[1], end);
      else spans.push([at, end]);
    }
    return spans;
  };

  it('fetches four at a time where each takes 0.3 s', async () => {
    const { receiver, starts } = pacedReceiver({ fetchMs: 3_000, fenceMs: 300, oneLeaseAtATime: true });
    announce(receiver, 1, authors(10));
    await pass(30_000);
    announce(receiver, 2, authors(10));
    await pass(30_000);
    // Four fences of 0.3 s, then a rest of 3.6 s.
    expect(starts.slice(10).map(([, at]) => at)).toEqual([30, 30, 30, 30, 37.8, 37.8, 37.8, 37.8, 45.6, 45.6]);
  });

  it.each([[600, 3], [900, 2], [1_000, 1]])('lets lists of %i ms run together as long as they stay below 2 s: %i', async (fenceMs, together) => {
    const { receiver, starts } = pacedReceiver({ fetchMs: 3_000, fenceMs, oneLeaseAtATime: true });
    announce(receiver, 1, authors(4));
    await pass(30_000);
    announce(receiver, 2, authors(4));
    await pass(0);
    expect(starts.slice(4)).toHaveLength(together);
  });

  it('gives every slow list a turn of its own, also with quick ones before and after it', async () => {
    const slow = [ANA, BEN];
    const seconds = (name: string) => (/^(ana|ben)@/u.test(name) ? 5 : 0.3);
    const { receiver, runs } = pacedReceiver({
      fetchMs: 3_000, fenceMs: (_version, author) => (slow.includes(author) ? 5_000 : 300), oneLeaseAtATime: true,
    });
    announce(receiver, 1, [...slow, ...authors(6)]);
    await pass(60_000);
    const first = runs.length;
    for (let round = 2; round <= 5; round += 1) {
      announce(receiver, round, [...authors(3), ANA, ...authors(6).slice(3), BEN]);
      await pass(60_000);
    }
    await pass(60_000);
    const spans = fences(runs.slice(first), seconds);
    // The two slow lists of a round never share a fence, and none has quick ones beside it.
    expect(spans.filter(([from, to]) => to - from > 2)).toHaveLength(8);
    expect(Math.max(...spans.map(([from, to]) => to - from))).toBeCloseTo(5);
    expect(receiver.stats()).toMatchObject({ queued: 0, inFlight: 0 });
  });

  it('lets no quick list overtake a slow one that has waited longer', async () => {
    const { receiver, starts } = pacedReceiver({
      fetchMs: 3_000, fenceMs: (_version, author) => (author === ANA ? 5_000 : 300), oneLeaseAtATime: true,
    });
    announce(receiver, 1, [ANA, ...authors(4)]);
    await pass(40_000);
    announce(receiver, 2, authors(2));
    await pass(1_000);
    announce(receiver, 2, [ANA]);
    // Quick lists keep coming.
    for (let version = 3; version <= 30; version += 1) {
      announce(receiver, version, authors(4));
      await pass(1_000);
    }
    const slowAt = starts.find(([name]) => name === 'ana@2')![1];
    expect(slowAt).toBeLessThan(47);
    expect(starts.filter(([name, at]) => name !== 'ana@2' && at > 41 && at < slowAt)).toEqual([]);
  });

  it('learns from one round that a node turned slow, and from the next one that it is quick again', async () => {
    let fenceMs = 300;
    const { receiver, starts } = pacedReceiver({ fetchMs: 3_000, fenceMs: () => fenceMs, oneLeaseAtATime: true });
    const startedAtOnce = async (version: number) => {
      const before = starts.length;
      announce(receiver, version, authors(8));
      await pass(0);
      const count = starts.length - before;
      await pass(300_000);
      return count;
    };
    expect(await startedAtOnce(1)).toBe(4);
    fenceMs = 5_000;
    // The first four were expected to be quick. After them each one runs alone, although its author's last list was quick.
    expect(await startedAtOnce(2)).toBe(4);
    expect(new Set(starts.slice(8).map(([, at]) => at)).size).toBe(5);
    fenceMs = 300;
    expect(await startedAtOnce(3)).toBe(1);
    expect(await startedAtOnce(4)).toBe(4);
  });

  it('keeps the fence down most of the time while quick lists come all the time', async () => {
    const { receiver, runs } = pacedReceiver({ fetchMs: 200, fenceMs: 300, oneLeaseAtATime: true });
    announce(receiver, 1, authors(10));
    await pass(20_000);
    const first = runs.length;
    const from = 20;
    for (let step = 0; step < 100; step += 1) {
      announce(receiver, 2 + Math.floor(step / 10), [authors(10)[step % 10]!]);
      announce(receiver, 102 + Math.floor(step / 10), [authors(10)[(step + 5) % 10]!]);
      await pass(1_000);
    }
    const spans = fences(runs.slice(first), () => 0.3).filter(([at]) => at < from + 100);
    const up = spans.reduce((sum, [start, end]) => sum + end - start, 0);
    expect(up / 100).toBeLessThan(0.3);
    expect(Math.max(...spans.map(([start, end]) => end - start))).toBeLessThan(2);
  });

  it('runs a list alone while nothing is known of its author and its graph', async () => {
    // As after a restart: the lists were there already, so none has had a lease.
    const { receiver, starts, appliedByScope } = pacedReceiver({ fetchMs: 3_000, fenceMs: 300, oneLeaseAtATime: true });
    for (const author of authors(6)) appliedByScope.set(`${CG}|${author}`, 1);
    announce(receiver, 1, authors(6));
    await pass(1_000);
    expect(receiver.stats()).toMatchObject({ applied: 0, dedupedAlreadyApplied: 6 });
    announce(receiver, 2, authors(6));
    await pass(30_000);
    // The first one says what a list of this graph takes. That goes for the authors nothing is known of, too.
    expect(starts.map(([, at]) => at)).toEqual([1, 5.2, 5.2, 5.2, 5.2, 13]);
  });

  it('gives back what a run without a lease was expected to take, and starts the next one', async () => {
    const { receiver, starts, runs } = pacedReceiver({
      fetchMs: 3_000,
      fenceMs: 5_000,
      oneLeaseAtATime: true,
      before: (name) => { if (name === 'ana@2') throw new Error('the peer is gone'); },
    });
    announce(receiver, 1, [ANA, BEN]);
    await pass(60_000);
    announce(receiver, 2, [ANA, BEN]);
    await pass(0);
    expect(starts.at(-1)).toEqual(['ben@2', 60]);
    await pass(20_000);
    expect(runs.slice(2)).toEqual([['ben@2', 63]]);
    expect(receiver.stats()).toMatchObject({ queued: 0, inFlight: 0 });
  });

  it('lets no head wait for one whose author is running', async () => {
    const { receiver, starts } = pacedReceiver({
      fetchMs: 3_000, fenceMs: (_version, author) => (author === ANA ? 5_000 : 300), oneLeaseAtATime: true,
    });
    announce(receiver, 1, [ANA, ...authors(3)]);
    await pass(60_000);
    announce(receiver, 2, authors(1));
    await pass(1_000);
    // Ana's list doesn't fit beside the one that runs. Then somebody asks for her next one, which takes no turn.
    announce(receiver, 2, [ANA]);
    void receiver.scheduleVerifiedCurrentHeadAndWait([{ announcement: head(3, ANA), remotePeerId: 'node' }]);
    announce(receiver, 2, [authorAt(2)]);
    await pass(0);
    expect(starts.slice(4)).toEqual([['author1@2', 60], ['ana@3', 61], ['author2@2', 61]]);
    await pass(60_000);
    expect(receiver.stats()).toMatchObject({ queued: 0, inFlight: 0 });
  });

  it('goes by the last list that was applied, not by one that failed quickly', async () => {
    const { receiver, starts } = pacedReceiver({
      fetchMs: 3_000, fenceMs: (version) => (version === 2 ? 100 : 5_000), fails: (version) => version === 2, oneLeaseAtATime: true,
    });
    announce(receiver, 1, [ANA, BEN]);
    await pass(60_000);
    announce(receiver, 2, [ANA, BEN]);
    await pass(60_000);
    announce(receiver, 3, [ANA, BEN]);
    await pass(0);
    expect(starts.slice(4)).toEqual([['ana@3', 120]]);
  });

  const listOf = (pace: Rfc64CatalogApplyPaceV1) => async (author: string, ms: number) => {
    const dropped = pace.fenceRaised(CG, author);
    await pass(ms);
    dropped();
    pace.listSettled(CG, author, true);
    await pass(3 * ms);
  };

  it('wakes a head that does not fit when a run ends or its own limit is over, not for a rest that is over', async () => {
    const pace = newPace();
    const woken: number[] = [];
    const startedAt = Date.now();
    pace.onRestOver(() => { woken.push((Date.now() - startedAt) / 1_000); });
    await listOf(pace)(ANA, 5_000);
    const ended = pace.takeTurn(CG, ANA);
    expect(pace.rests(CG, BEN)).toBe(true);
    pace.hold(CG, BEN, Date.now());
    await pass(30_000);
    expect(woken).toEqual([]);
    ended();
    await pass(0);
    expect(woken).toEqual([50]);

    pace.takeTurn(CG, ANA);
    pace.hold(CG, BEN, Date.now());
    await pass(200_000);
    expect(woken).toEqual([50, 110]);
  });

  it('looks for the head that has waited longest once per pass, however many wait', async () => {
    const pace = newPace();
    const tasks = new Rfc64ReceiverTaskLifecycleV1<Rfc64ReceiverLifecycleTaskV1>(() => {}, pace);
    let looks = 0;
    const queue = (author: string, version: bigint) => {
      let heldAt: number | undefined;
      const task: Rfc64ReceiverLifecycleTaskV1 = {
        key: `${author}@${version}`,
        scopeKey: author,
        contextGraphId: CG,
        authorAddress: author,
        catalogVersion: version,
        schedulingPolicy: rfc64ReceiverSchedulingPolicyV1('ambient'),
        cancellation: new AbortController(),
        providers: new Map([['node', {}]]),
        get heldAt() { looks += 1; return heldAt; },
        set heldAt(at) { heldAt = at; },
      };
      tasks.schedule(task);
      return task;
    };
    const waiting = Array.from({ length: 300 }, (_, index) => authorAt(1_000 + index));
    for (const author of [ANA, BEN, ...waiting]) {
      const first = queue(author, 1n);
      tasks.finalize(first, { outcome: 'applied', providerAttempts: 1 } as never, () => {});
    }
    await listOf(pace)(ANA, 5_000);
    await listOf(pace)(BEN, 300);
    const running = queue(BEN, 2n);
    expect(tasks.takeNextRunnable()).toBe(running);
    tasks.begin(running);
    // Ana's list doesn't fit beside ben's. The others would, but she has waited longer.
    queue(ANA, 2n);
    expect(tasks.takeNextRunnable()).toBeUndefined();
    await pass(1_000);
    for (const author of waiting) queue(author, 2n);

    looks = 0;
    expect(tasks.takeNextRunnable()).toBeUndefined();
    expect(looks).toBeGreaterThanOrEqual(waiting.length);
    expect(looks).toBeLessThan(10 * waiting.length);
    pace.close();
  });

  it('counts neither the wait for leases of other graphs nor a lease that was not granted', async () => {
    const pace = newPace();
    await listOf(pace)(ANA, 300);
    await listOf(pace)(BEN, 300);
    const other = pace.fenceRaised(OTHER_CG, ANA);
    const waiting = pace.fenceRaised(CG, ANA);
    await pass(20_000);
    other();
    await pass(300);
    waiting();
    pace.listSettled(CG, ANA, true);
    const refused = pace.fenceRaised(CG, BEN);
    await pass(20_000);
    refused(false);
    pace.listSettled(CG, BEN, true);
    await pass(60_000);
    pace.takeTurn(CG, ANA);
    expect(pace.rests(CG, BEN)).toBe(false);
  });

  it('forgets what it knows of a graph that is left, and of the authors beyond the last 1024', async () => {
    const pace = newPace();
    const restsBeside = (author: string) => {
      const ended = pace.takeTurn(CG, author);
      try { return pace.rests(CG, authorAt(9_999)); } finally { ended(); }
    };
    await listOf(pace)(ANA, 5_000);
    for (let author = 101; author <= 1_123; author += 1) await listOf(pace)(authorAt(author), 10);
    expect(restsBeside(authorAt(101))).toBe(false);
    expect(restsBeside(ANA)).toBe(true);
    await listOf(pace)(authorAt(1_124), 10);
    expect(restsBeside(ANA)).toBe(false);
    pace.forget(CG);
    // Nothing is known of the graph: the first list runs alone.
    expect(restsBeside(authorAt(101))).toBe(true);
  });
});

describe('one graph rests between two lists: somebody waits for the receiver to be idle', () => {
  it.each([
    ['the graph', (receiver: Rfc64PublicCatalogReceiverV1) => receiver.whenIdleForContextGraph(CG)],
    ['the node', (receiver: Rfc64PublicCatalogReceiverV1) => receiver.whenIdle()],
  ])('runs the heads accepted so far at once and does not wait for later ones: %s', async (_name, idle) => {
    const { receiver, runs, appliedByScope } = pacedReceiver();
    receiver.schedule(head(1), 'ana-node');
    await pass(3_000);
    receiver.schedule(head(2), 'ana-node');
    await pass(1_000);
    expect(runs).toHaveLength(1);

    const versionWhenIdle = idle(receiver).then(() => appliedByScope.get(`${CG}|${ANA}`));
    await pass(1_000);
    receiver.schedule(head(3), 'ana-node');
    await pass(1_000);
    // Head 2 was there when the wait began, so it is applied when the wait ends; head 3 rests.
    await expect(versionWhenIdle).resolves.toBe(2);
    expect(runs).toEqual([['ana@1', 0], ['ana@2', 4]]);
    expect(receiver.stats()).toMatchObject({ queued: 1, restsEndedForWaiter: 1 });

    await pass(20_000);
    expect(runs.at(-1)?.[0]).toBe('ana@3');
  });
});

describe('one graph rests between two lists: the pull of announced heads', () => {
  it('applies a follow-up head through neither way while the graph rests, and pulls for others', async () => {
    const { receiver, runs } = pacedReceiver();
    const pulls: string[] = [];
    const lane = new Rfc64AnnouncedCurrentHeadLaneV1({
      intervalMs: 5_000, maxAttempts: 12, maxScopes: 16, maxProviders: 8,
      holds: (scope) => receiver.holdsBackgroundPull(scope),
    });
    const announce = (announcement: Rfc64PublicCatalogHeadAnnouncementV1) => {
      receiver.schedule(announcement, 'node');
      lane.request(announcement, 'node');
    };
    const failure = vi.fn();
    const runPass = () => lane.runPass({
      concurrency: 4,
      progress: () => undefined,
      failure,
      pull: async ({ announcement, heldBack }) => {
        pulls.push(`${announcement.contextGraphId === CG ? 'busy' : 'other'}@${announcement.catalogVersion}${heldBack ? ' held' : ''}`);
        await receiver.scheduleVerifiedCurrentHeadAndWait([{ announcement, remotePeerId: 'node' }]);
      },
    });

    // The first head of a scope is pulled at once, beside the delivered one.
    announce(head(1));
    const first = runPass();
    await pass(2_000);
    await first;
    expect(pulls).toEqual(['busy@1']);

    await pass(1_000);
    announce(head(2));
    announce(head(1, BEN, OTHER_CG));
    const second = runPass();
    await pass(2_000);
    await expect(second).resolves.toBe('rearm');
    expect(pulls).toEqual(['busy@1', 'other@1']);
    expect(lane.outstanding(CG)).toEqual([]);
    expect(runs.map(([name]) => name)).toEqual(['ana@1', 'ben@1']);

    // The rest is over: the receiver has its turn first, and the pull stays back for it.
    await pass(3_000);
    expect(runs.at(-1)).toEqual(['ana@2', 8]);
    await runPass();
    expect(pulls).toHaveLength(2);
    // The receiver has no head of the scope left, so the pull is free again, also while the graph
    // rests; the service finds the head applied and asks nobody. No attempt was counted for the wait.
    await pass(2_000);
    await runPass();
    expect(pulls.at(-1)).toBe('busy@2 held');
    expect(failure).not.toHaveBeenCalled();
    expect(lane.size).toBe(0);
  });

  it('pulls beside a head that rested and is still not applied after 30 s', async () => {
    const slow = head(2);
    const pace = newPace();
    let applied = 0;
    const stuck = new Rfc64PublicCatalogReceiverV1({
      isHeadSatisfied: async () => false,
      reconcileHead: async (_peerId, h, signal) => {
        if (h.catalogVersion !== '1') {
          return new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); });
        }
        const dropped = pace.fenceRaised(CG, ANA);
        await wait(1_000);
        dropped();
        applied += 1;
        return 'applied';
      },
    }, { applyPace: pace });
    stuck.schedule(head(1), 'ana-node');
    await pass(1_500);
    expect(applied).toBe(1);
    stuck.schedule(slow, 'ana-node');
    expect(stuck.holdsBackgroundPull(slow)).toBe(true);
    await pass(2_500);
    expect(stuck.stats().inFlight).toBe(1);
    expect(stuck.holdsBackgroundPull(slow)).toBe(true);
    await pass(30_000);
    expect(stuck.holdsBackgroundPull(slow)).toBe(false);
    await stuck.close();
  });

  it('pulls a head that failed although other authors keep the graph resting', async () => {
    const { receiver, pace, appliedByScope } = pacedReceiver({ fails: (version) => version === 2 });
    receiver.schedule(head(1), 'ana-node');
    await pass(2_000);
    receiver.schedule(head(2), 'ana-node');
    expect(receiver.holdsBackgroundPull(head(2))).toBe(true);
    await pass(8_000);
    expect(appliedByScope.get(`${CG}|${ANA}`)).toBe(1);
    // Nothing of Ana's waits in the receiver any more: only a pull brings the head again.
    expect(pace.rests(CG, ANA)).toBe(true);
    expect(receiver.holdsBackgroundPull(head(2))).toBe(false);
    await receiver.close();
  });

  it('pulls a failed follow-up head in the next pass while another author shares all the time, and not before it failed', async () => {
    const failing = new Set([2]);
    const { receiver, pace, runs, appliedByScope } = pacedReceiver({ fails: (version) => failing.has(version) });
    const pulls: string[] = [];
    const lane = new Rfc64AnnouncedCurrentHeadLaneV1({
      intervalMs: 5_000, maxAttempts: 12, maxScopes: 16, maxProviders: 8,
      holds: (scope) => receiver.holdsBackgroundPull(scope),
    });
    const runPass = () => lane.runPass({
      concurrency: 4,
      progress: () => undefined,
      failure: () => undefined,
      pull: async ({ announcement }) => {
        pulls.push(`ana@${announcement.catalogVersion} at ${Date.now() - startedAt}`);
        await receiver.scheduleVerifiedCurrentHeadAndWait([{ announcement, remotePeerId: 'node' }]);
      },
    });
    const startedAt = Date.now();
    receiver.schedule(head(1), 'ana-node');
    receiver.schedule(head(101, BEN), 'ben-node');
    await pass(2_000);
    receiver.schedule(head(2), 'ana-node');
    lane.request(head(2), 'ana-node');
    // Ben shares every second. Ana's head rests until second 8 and fails at second 10.
    for (let second = 3; second <= 10; second += 1) {
      await runPass();
      expect(pulls).toEqual([]);
      await pass(1_000);
      receiver.schedule(head(99 + second, BEN), 'ben-node');
    }
    expect(runs.filter(([name]) => name.startsWith('ana'))).toEqual([['ana@1', 0], ['ana@2', 8]]);
    expect(pace.rests(CG, ANA)).toBe(true);

    failing.clear();
    const pulled = runPass();
    await pass(2_000);
    await pulled;
    expect(pulls).toEqual(['ana@2 at 10000']);
    expect(appliedByScope.get(`${CG}|${ANA}`)).toBe(2);
    expect(lane.size).toBe(0);
    await receiver.close();
  });

  it('holds the pull while the applied head runs once more, and no longer', async () => {
    const pace = newPace();
    // The applied head is announced again while the graph has late shares to clear: it isn't satisfied yet.
    const receiver = new Rfc64PublicCatalogReceiverV1({
      isHeadSatisfied: async () => false,
      reconcileHead: async () => {
        const dropped = pace.fenceRaised(CG, ANA);
        await wait(1_000);
        dropped();
        return 'applied';
      },
    }, { applyPace: pace });
    receiver.schedule(head(1), 'ana-node');
    await pass(1_000);
    expect(receiver.holdsBackgroundPull(head(1))).toBe(false);
    receiver.schedule(head(1), 'ben-node');
    await pass(500);
    expect(receiver.stats().inFlight).toBe(1);
    expect(receiver.holdsBackgroundPull(head(1))).toBe(true);
    await pass(500);
    expect(receiver.holdsBackgroundPull(head(1))).toBe(false);
    await receiver.close();
  });

  it('takes a pull that was requested before a wait began, also when its graph begins to rest just afterwards', async () => {
    let rests = false;
    const lane = new Rfc64AnnouncedCurrentHeadLaneV1({
      intervalMs: 5_000, maxAttempts: 12, maxScopes: 16, maxProviders: 8, holds: () => rests,
    });
    const pulls: string[] = [];
    const runPass = () => lane.runPass({
      concurrency: 4,
      progress: () => undefined,
      failure: () => undefined,
      pull: async ({ announcement }) => { pulls.push(`${announcement.contextGraphId === CG ? 'busy' : 'other'}@${announcement.catalogVersion}`); },
    });
    lane.request(head(1), 'node');
    lane.request(head(1, ANA, OTHER_CG), 'node');
    expect(lane.endHolds(CG)).toBe(false);
    rests = true;
    // Whoever waits for the graph still counts this pull; nobody waits for the other graph.
    expect(lane.outstanding(CG)).toEqual([head(1)]);
    expect(lane.outstanding(OTHER_CG)).toEqual([]);
    await runPass();
    expect(pulls).toEqual(['busy@1']);

    // It holds for that wait only.
    lane.request(head(2), 'node');
    expect(lane.outstanding(CG)).toEqual([]);
    await runPass();
    expect(pulls).toEqual(['busy@1']);
  });

  it('is wired in the service: a delivered follow-up starts neither a run nor a pull until the rest is over', async () => {
    const discoveries: number[] = [];
    const applied: number[] = [];
    type Handler = (data: Uint8Array, peerId: { toString(): string }) => Promise<Uint8Array>;
    const handlers = new Map<string, Handler>();
    const router = {
      register: (protocolId: string, handler: Handler) => { handlers.set(protocolId, handler); },
      unregister: (protocolId: string) => { handlers.delete(protocolId); },
      send: async (_peerId: string, protocolId: string) => {
        if (protocolId === RFC64_PUBLIC_CATALOG_CURRENT_HEAD_DISCOVERY_PROTOCOL_V1) {
          discoveries.push(Date.now());
          throw new Error('provider unreachable');
        }
        return Uint8Array.of(1);
      },
    };
    const service = new Rfc64PublicCatalogServiceV1({
      router: router as never,
      controlObjects: {
        namespaceDurability: 'posix-hardlink-no-replace-directory-fsync-v1',
        getVerifiedObject: async () => null,
        getVerifiedObjectByDigest: async () => null,
        stageVerifiedObjects: async () => { throw new Error('nothing is staged here'); },
      } as unknown as Rfc64ControlObjectOperationsV1,
      native: {
        readCatalogObjectByDigest: async () => null,
        readKaBundleByDigest: async () => null,
        createReconciler: ({ duringReceiverLease }) => ({
          isHeadSatisfied: async (h) => Number(h.catalogVersion) <= (applied.at(-1) ?? 0),
          reconcileHead: async (_peerId, h) => {
            const lease = await duringReceiverLease(h, async () => ({ release: () => undefined }));
            await wait(2_000);
            applied.push(Number(h.catalogVersion));
            lease.release();
            return 'applied';
          },
        }),
      },
      currentHeadDiscovery: { readCurrentAppliedCatalogHeadDigest: async () => null },
      receiver: { applyPace: newPace() },
    });
    const { policyDigest } = service.acceptOpenPolicy({
      networkId: 'otp:20430', contextGraphId: CG, ownerAddress: ANA,
    } as never);
    service.start();
    const deliver = (version: number) => handlers.get(RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_PROTOCOL_V1)!(
      encodeRfc64PublicCatalogHeadAnnouncementV1({ ...head(version), policyDigest }),
      { toString: () => 'ana-node' },
    );

    await deliver(1);
    await pass(2_500);
    expect(applied).toEqual([1]);
    const pullsOfFirst = discoveries.length;
    expect(pullsOfFirst).toBeGreaterThan(0);

    await deliver(2);
    await pass(1_000);
    await deliver(3);
    await pass(4_000);
    expect(applied).toEqual([1]);
    expect(discoveries).toHaveLength(pullsOfFirst);

    // The newest runs after the rest, and the held pull finds it applied and asks nobody.
    await pass(3_000);
    expect(applied).toEqual([1, 3]);
    await pass(60_000);
    expect(applied).toEqual([1, 3]);
    expect(discoveries).toHaveLength(pullsOfFirst);

    // A wait for the graph ends the rest in both.
    await deliver(4);
    await pass(2_000);
    expect(applied.at(-1)).toBe(4);
    await deliver(5);
    await pass(500);
    const idle = service.whenReceiverIdleForContextGraph(CG);
    await pass(2_000);
    await idle;
    expect(applied.at(-1)).toBe(5);
    await service.close();
    expect(vi.getTimerCount()).toBe(0);
  });
});
