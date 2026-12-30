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
  fails?: (version: number) => boolean;
  /** Before the lease is asked for. */
  before?: (name: string) => void;
  receiver?: Rfc64PublicCatalogReceiverOptionsV1;
} = {}) {
  const startedAt = Date.now();
  const pace = newPace();
  const appliedByScope = new Map<string, number>();
  /** `author@version` and the second at which its lease was asked for. */
  const runs: Array<readonly [string, number]> = [];
  const nameOf = (h: Rfc64PublicCatalogHeadAnnouncementV1) => (
    h.authorAddress === ANA ? 'ana' : h.authorAddress === BEN ? 'ben' : `author${Number(h.authorAddress)}`);
  const receiver = new Rfc64PublicCatalogReceiverV1({
    isHeadSatisfied: async (h) => (
      Number(h.catalogVersion) <= (appliedByScope.get(`${h.contextGraphId}|${h.authorAddress}`) ?? 0)),
    reconcileHead: async (_peerId, h) => {
      const version = Number(h.catalogVersion);
      options.before?.(`${nameOf(h)}@${version}`);
      const lease = await pace.duringLease(h, async () => ({ release: () => undefined }));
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
  return { receiver, pace, runs, appliedByScope };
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

  it('ends every wait after 60 s when a graph has more authors than turns in that time', async () => {
    const { receiver, runs } = pacedReceiver({ fenceMs: 1_000 });
    for (let author = 101; author <= 120; author += 1) receiver.schedule(head(1, authorAt(author)), 'node');
    await pass(5_000);
    for (let author = 101; author <= 120; author += 1) receiver.schedule(head(2, authorAt(author)), 'node');
    await pass(65_000);
    // Twelve turns from second 20 to 64. The others have waited since second 5 and get the four slots at second 65.
    const turns = Array.from({ length: 12 }, (_, turn) => 20 + 4 * turn);
    expect(runs.slice(20).map(([, at]) => Math.floor(at))).toEqual([...turns, 65, 65, 65, 65, 66, 66, 66, 66]);
    expect(receiver.stats()).toMatchObject({ queued: 0, inFlight: 0, applied: 40, restsEnded: 20 });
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
    for (let second = 4; second < 110; second += 2) {
      receiver.schedule(head(1, authorAt(100 + second)), 'node');
      if (second === 40) receiver.schedule(head(2, BEN), 'ben-node');
      await pass(2_000);
    }
    await expect(pulled).resolves.toMatchObject({ outcome: 'applied' });
    // Ana's head had waited since second 3; ben's has waited 60 s at second 100, not at second 63.
    expect(runs.filter(([name]) => /^(ana|ben)@[23]$/u.test(name))).toEqual([['ana@3', 4], ['ben@2', 100]]);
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
    await expect(pace.duringLease({ contextGraphId: CG, subGraphName: 'part' }, async () => lease)).resolves.toBe(lease);
    expect(pace.rests(CG)).toBe(false);
  });

  it('rests as well after a lease that was not granted', async () => {
    const pace = newPace();
    const refused = pace.duringLease({ contextGraphId: CG, subGraphName: null }, async () => {
      await wait(1_000);
      throw new Error('not acquired in time');
    });
    const outcome = expect(refused).rejects.toThrow('not acquired in time');
    await pass(1_000);
    await outcome;
    expect(pace.rests(CG)).toBe(true);
    await pass(3_000);
    expect(pace.rests(CG)).toBe(false);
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
    expect(pace.rests(CG)).toBe(false);
    // What is left of the old run, and its lease, count no more.
    receiver.schedule(head(3, BEN), 'ben-node');
    await pass(1_500);
    receiver.schedule(head(4, BEN), 'ben-node');
    await pass(30_000);
    expect(runs.slice(3)).toEqual([['ben@3', 9], ['ben@4', 17]]);
    expect(pace.rests(CG)).toBe(false);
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
        const dropped = pace.fenceRaised(CG);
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
    expect(pace.rests(CG)).toBe(true);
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
    expect(pace.rests(CG)).toBe(true);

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
        const dropped = pace.fenceRaised(CG);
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
