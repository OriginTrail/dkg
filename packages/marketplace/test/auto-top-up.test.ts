// SPDX-License-Identifier: Apache-2.0
/**
 * The automatic top-up's decision, as pure functions: when a budget is due,
 * how much is added, which budgets join one top-up, and the limit per epoch,
 * which does not grow with the top-ups it allows.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TOP_UP_LIMIT,
  TOP_UP_MIN_SECONDS,
  decideTopUps,
  limitLeft,
  rateOf,
  roomOf,
  topUpLeadSeconds,
  topUpLimitBps,
  topUpOutlook,
  budgetUses,
  type BudgetUse,
  type TopUpTimes,
} from '../src/auto-top-up.js';
import type { HeldReceipt } from '../src/gateway-book.js';

const TRAC = 10n ** 18n;
const DAY = 86_400;
const A = `0x${'0a'.repeat(32)}`;
const B = `0x${'0b'.repeat(32)}`;
const C = `0x${'0c'.repeat(32)}`;
/** A wei-a-second rate: 86.4 TRAC a day. */
const RATE = 10n ** 15n;

/** A 30-day epoch, 18 days in, the subscription funded at its start; the sellers stop 4 minutes before its end. */
const times = (over: Partial<TopUpTimes> = {}): TopUpTimes =>
  ({ now: 18 * DAY, epochStartsAt: 0, endsAt: 30 * DAY, startsAt: 0, stopAt: 30 * DAY - 240, ...over });

/** A budget of `value` that spent `RATE` a second since its subscription began, all landed, no top-up yet. */
const use = (over: Partial<BudgetUse> = {}): BudgetUse => ({
  serviceId: A,
  value: 1_700n * TRAC,
  used: RATE * BigInt(18 * DAY),
  held: 0n,
  recent: 0n,
  largestCall: TRAC,
  own: over.value ?? 1_700n * TRAC,
  toppedUp: 0n,
  ...over,
});

const gross = (room: bigint) => (room * 100n + 94n) / 95n;

describe('the automatic top-up decision', () => {
  it('reads the limit as a share of the own amount, one by default, and scales the lead time to the epoch', () => {
    expect(topUpLimitBps(undefined)).toBe(BigInt(DEFAULT_TOP_UP_LIMIT * 10_000));
    expect(topUpLimitBps(0)).toBe(0n);
    expect(topUpLimitBps(2.5)).toBe(25_000n);
    // Exact for a plan's limit, which has at most four decimals.
    expect(topUpLimitBps(0.0001)).toBe(1n);
    expect(topUpLimitBps(0.29)).toBe(2_900n);
    expect(topUpLimitBps(10)).toBe(100_000n);
    expect(topUpLeadSeconds(30 * DAY)).toBe(DAY);
    expect(topUpLeadSeconds(DAY)).toBe(2_880);
    expect(topUpLeadSeconds(3_600)).toBe(TOP_UP_MIN_SECONDS);
  });

  it('counts what is left as the gateway does, and the limit from the own amount', () => {
    expect(roomOf(use({ value: 100n * TRAC, used: 50n * TRAC, held: 20n * TRAC }))).toBe(25n * TRAC);
    expect(roomOf(use({ value: 100n * TRAC, used: 90n * TRAC, held: 20n * TRAC }))).toBe(0n);
    const topped = use({ value: 1_500n * TRAC, own: 1_000n * TRAC, toppedUp: 500n * TRAC });
    expect(limitLeft(topped, 10_000n)).toBe(500n * TRAC);
    expect(limitLeft(topped, 5_000n)).toBe(0n);
    // One whose outcome is not known counts, though the value does not show it.
    expect(limitLeft(use({ value: 1_001n * TRAC, own: 1_000n * TRAC, toppedUp: 600n * TRAC }), 10_000n)).toBe(400n * TRAC);
  });

  it('takes the higher of the rate so far and the last lead time’s, over at least a lead time', () => {
    expect(rateOf(use(), times(), DAY)).toBe(RATE);
    expect(rateOf(use({ recent: 3n * RATE * BigInt(DAY) }), times(), DAY)).toBe(3n * RATE);
    // An hour into the subscription: its spend counts over a lead time, not the hour.
    expect(rateOf(use({ used: RATE * 3_600n }), times({ now: 3_600 }), DAY)).toBe((RATE * 3_600n + BigInt(DAY) - 1n) / BigInt(DAY));
  });

  it('adds nothing to a budget that lasts the epoch at its rate', () => {
    expect(decideTopUps([use({ value: 2_800n * TRAC })], times(), undefined)).toEqual({ additions: [], capped: [] });
    // One with no calls, even empty.
    expect(decideTopUps([use({ used: 0n, largestCall: 0n, value: TRAC })], times(), undefined).additions).toEqual([]);
  });

  it('tops up a budget that would run out within the lead time: the rest of the epoch and a lead time more', () => {
    const b = use();
    const room = roomOf(b);
    expect(room).toBeLessThan(RATE * BigInt(DAY));
    const toStop = BigInt(times().stopAt - times().now);
    const target = RATE * (toStop + BigInt(DAY));
    const { additions, capped } = decideTopUps([b], times(), undefined);
    expect(capped).toEqual([]);
    expect(additions).toEqual([{ serviceId: A, value: gross(target - room) }]);
    // What its calls can use then lasts to the stop, at that rate, with a lead time to spare.
    expect(roomOf({ ...b, value: b.value + additions[0]!.value })).toBeGreaterThanOrEqual(target);
  });

  it('sees a burst at once through the last lead time’s rate', () => {
    const calm = use({ value: 2_000n * TRAC });
    expect(decideTopUps([calm], times(), undefined).additions).toEqual([]);
    const burst = { ...calm, recent: 400n * TRAC };
    expect(decideTopUps([burst], times(), undefined).additions).toHaveLength(1);
  });

  it('never adds a trickle: at least a tenth of the own amount, where the rest of the epoch can use it', () => {
    // Room for the rest of the epoch at its rate, but not for a call that large: what lets it through is a trickle.
    const b = use({ value: 3_000n * TRAC, largestCall: 1_300n * TRAC });
    expect(roomOf(b)).toBeGreaterThan(RATE * BigInt(13 * DAY));
    expect(gross(b.largestCall - roomOf(b))).toBeLessThan(6n * TRAC);
    expect(decideTopUps([b], times(), undefined).additions).toEqual([{ serviceId: A, value: 300n * TRAC }]);
  });

  it('adds no more than the rest of the epoch can use near its end, where a tenth would go unused', () => {
    // Two hours before the stop, short by a little.
    const late = times({ now: 30 * DAY - 240 - 7_200 });
    const b = use({ value: 3_000n * TRAC, used: 3_000n * TRAC * 95n / 100n - RATE * 3_600n });
    const { additions } = decideTopUps([b], late, undefined);
    // The rest of the epoch and a lead time more, which near the end is the rest of the epoch again.
    const elapsed = BigInt(late.now - late.startsAt);
    const rate = (b.used + elapsed - 1n) / elapsed;
    expect(additions).toEqual([{ serviceId: A, value: gross(rate * 2n * 7_200n - roomOf(b)) }]);
    expect(additions[0]!.value).toBeLessThan(15n * TRAC);
  });

  it('lets the largest call through', () => {
    // A slow budget with a large call: the rest of the epoch needs far less than the call.
    const b = use({ value: 100n * TRAC, used: 94n * TRAC, largestCall: 400n * TRAC });
    const { additions } = decideTopUps([b], times(), 10);
    expect(additions).toEqual([{ serviceId: A, value: 420n * TRAC }]);
    expect(roomOf({ ...b, value: b.value + additions[0]!.value })).toBe(400n * TRAC);
  });

  it('sends one top-up for every budget due, those due within two lead times joining it', () => {
    const due = use({ serviceId: A });
    // A day and a half left at its rate: not due alone, but it joins.
    const used = RATE * BigInt(18 * DAY);
    const soon = use({ serviceId: B, value: ((used + (RATE * BigInt(DAY) * 3n) / 2n) * 100n) / 95n });
    expect(roomOf(soon)).toBeGreaterThan(RATE * BigInt(DAY));
    const later = use({ serviceId: C, value: 3_000n * TRAC });
    expect(decideTopUps([soon, later], times(), undefined).additions).toEqual([]);
    const { additions } = decideTopUps([due, soon, later], times(), undefined);
    expect(additions.map((a) => a.serviceId)).toEqual([A, B]);
  });

  it('stays within the limit, which does not grow with the top-ups it allows', () => {
    const b = use({ value: 1_000n * TRAC, used: 910n * TRAC, recent: 0n });
    const first = decideTopUps([b], times(), undefined).additions[0]!.value;
    expect(first).toBeLessThanOrEqual(1_000n * TRAC);
    // Spending then runs at ten times the rate: the second top-up is what the limit leaves.
    const after: BudgetUse = { ...b, value: b.value + first, own: b.value, toppedUp: first, used: b.value + first - TRAC, recent: 10n * RATE * BigInt(DAY) };
    const second = decideTopUps([after], times(), undefined);
    expect(second.additions).toEqual([{ serviceId: A, value: 1_000n * TRAC - first }]);
    const spent: BudgetUse = { ...after, value: after.value + (1_000n * TRAC - first), toppedUp: 1_000n * TRAC };
    expect(decideTopUps([spent], times(), undefined)).toEqual({ additions: [], capped: [A] });
    // A limit of two leaves room for more of the same budget.
    expect(decideTopUps([spent], times(), 2).additions).toHaveLength(1);
  });

  it('adds nothing with the limit at 0, nor within 15 minutes of the stop', () => {
    expect(decideTopUps([use()], times(), 0)).toEqual({ additions: [], capped: [] });
    const nearlyOut = use({ used: 1_615n * TRAC - TRAC / 10n });
    expect(decideTopUps([nearlyOut], times({ now: 30 * DAY - 240 - TOP_UP_MIN_SECONDS + 1 }), undefined)).toEqual({ additions: [], capped: [] });
    expect(decideTopUps([nearlyOut], times({ now: 30 * DAY - 240 - TOP_UP_MIN_SECONDS }), undefined).additions).toHaveLength(1);
  });

  it('says when a budget runs out at its rate, and when it is topped up', () => {
    expect(topUpOutlook(use({ used: 0n, recent: 0n }), times(), undefined)).toBeNull();
    expect(topUpOutlook(use({ value: 2_800n * TRAC }), times(), undefined)).toBeNull();
    const b = use({ value: 1_800n * TRAC });
    const runsOutAt = times().now + Number(roomOf(b) / RATE);
    expect(topUpOutlook(b, times(), undefined)).toEqual({ runsOutAt, topUpAt: runsOutAt - DAY });
    expect(topUpOutlook(use(), times(), undefined)?.topUpAt).toBe(times().now);
    expect(topUpOutlook(use({ own: 850n * TRAC, toppedUp: 850n * TRAC }), times(), undefined)?.topUpAt).toBeNull();
    expect(topUpOutlook(use(), times(), 0)?.topUpAt).toBeNull();
    const nearlyOut = use({ used: 1_615n * TRAC - TRAC / 10n });
    expect(topUpOutlook(nearlyOut, times({ now: 30 * DAY - 600 }), undefined)).toEqual({ runsOutAt: expect.any(Number), topUpAt: null });
  });

  it('joins no budget to a top-up that the limit stops', () => {
    // A is due, with nothing left of its limit; B would last more than a lead time, less than two.
    const a = use({ value: 200n * TRAC, own: 100n * TRAC, toppedUp: 100n * TRAC, used: 186n * TRAC });
    const b = use({ serviceId: B, value: 100n * TRAC, used: 87n * TRAC });
    expect(decideTopUps([b], times(), undefined).additions).toEqual([]);
    expect(decideTopUps([a, b], times(), undefined)).toEqual({ additions: [], capped: [A] });
    // With a top-up that goes, B joins it.
    const c = use({ serviceId: C, value: 100n * TRAC, used: 94n * TRAC });
    const { additions, capped } = decideTopUps([a, b, c], times(), undefined);
    expect([additions.map((x) => x.serviceId), capped]).toEqual([[B, C], [A]]);
  });

  it('says a budget is topped up now when its largest call does not fit, as the decision has it', () => {
    // Room for the rest of the epoch at its rate, but not for its largest call.
    const b = use({ value: 3_000n * TRAC, largestCall: 1_300n * TRAC });
    expect(decideTopUps([b], times(), undefined).additions).toEqual([{ serviceId: A, value: 300n * TRAC }]);
    expect(topUpOutlook(b, times(), undefined)).toEqual({ runsOutAt: times().now, topUpAt: times().now });
    // With nothing left of the limit, none comes.
    const capped = { ...b, toppedUp: 3_000n * TRAC };
    expect(decideTopUps([capped], times(), undefined)).toEqual({ additions: [], capped: [A] });
    expect(topUpOutlook(capped, times(), undefined)).toEqual({ runsOutAt: times().now, topUpAt: null });
    // Nor does a budget with no rate yet last, when its largest call does not fit.
    const idle = use({ value: 100n * TRAC, used: 0n, largestCall: 200n * TRAC });
    expect(decideTopUps([idle], times(), undefined).additions).toHaveLength(1);
    expect(topUpOutlook(idle, times(), undefined)).toEqual({ runsOutAt: times().now, topUpAt: times().now });
  });
});

describe('what the decision reads of a budget', () => {
  const id = `0x${'1d'.repeat(32)}`;
  const budget = { serviceId: A, serviceClass: 0, value: 100n * TRAC, maxPricePerUnit: 1n };
  /** One of this node's calls on the budget, at most `value`. */
  const call = (n: number, value: bigint) => ({
    callId: `c${n}`, epoch: 1, subscriptionId: id, budgetIndex: 0, seller: '1', keyId: 'k',
    request: { nonce: String(n), issuedAt: n, maxValueWei: value.toString() }, signature: '0x', state: 'open',
  }) as unknown as HeldReceipt;
  /** One of this node's calls answered, at most `most`, its checked receipt at `value`. */
  const kept = (n: number, most: bigint, value: bigint) =>
    ({ ...call(n, most), state: 'held', receipt: { valueWei: value.toString() } }) as unknown as HeldReceipt;
  /**
   * The budget as the decision reads it, with `landed` landed on chain, the node's calls `made`, those the gateway saw
   * land, and whether it looked just before.
   */
  const read = async (landed: bigint, made: readonly HeldReceipt[], seen: readonly HeldReceipt[] = [], looked = false) => (await budgetUses(
    { budgetLeft: async () => budget.value - landed },
    { callsOf: () => made, unlandedOf: () => made.filter((c) => !seen.includes(c)) },
    { id, epoch: 1 },
    [budget],
    { added: new Map(), before: new Map() },
    DAY,
    looked ? async () => undefined : undefined,
  ))[0]!;

  it('counts a call once, landed or not, and what the chain shows landed beyond this node’s calls', async () => {
    const calls = Array.from({ length: 91 }, (_, n) => call(n, TRAC));
    // 80 of the 91 landed: still held by a gateway that has not looked, they count once.
    expect(await read(80n * TRAC, calls)).toMatchObject({ used: 80n * TRAC, held: 11n * TRAC });
    expect(await read(0n, calls)).toMatchObject({ used: 0n, held: 91n * TRAC });
    expect(await read(91n * TRAC, calls)).toMatchObject({ used: 91n * TRAC, held: 0n });
    // More landed than this node's calls come to, as with a ledger that lost some: what the chain shows.
    expect(await read(91n * TRAC, calls.slice(0, 50))).toMatchObject({ used: 91n * TRAC, held: 0n });
  });

  it('counts an answered call at its receipt, and at its request’s most only as the largest call', async () => {
    // Nine answered calls in the last lead time, each up to 10 TRAC, charged 1 TRAC.
    const calls = Array.from({ length: 9 }, (_, n) => kept(DAY + n, 10n * TRAC, TRAC));
    const before = await read(0n, calls);
    expect(before).toMatchObject({ used: 0n, held: 9n * TRAC, recent: 9n * TRAC, largestCall: 10n * TRAC });
    // 9 TRAC a day on a 100 TRAC budget lasts the epoch; at their most it would be due.
    expect(decideTopUps([before], times(), undefined).additions).toEqual([]);
    expect(decideTopUps([{ ...before, held: 90n * TRAC }], times(), undefined).additions).toHaveLength(1);
    // Landed and seen: the chain's 9 TRAC, nothing held.
    expect(await read(9n * TRAC, calls, calls)).toMatchObject({ used: 9n * TRAC, held: 0n, recent: 9n * TRAC, largestCall: 10n * TRAC });
  });

  it('counts the calls under one nonce once, at the most one of them could cost, and at the served one’s receipt once it landed', async () => {
    const under = (r: HeldReceipt, nonce: string) => ({ ...r, request: { ...r.request, nonce } }) as HeldReceipt;
    // Three refused calls under one nonce, each up to 30 TRAC.
    const refused = [0, 1, 2].map((n) => under(call(DAY + n, 30n * TRAC), '7'));
    for (const looked of [false, true]) {
      const use = await read(0n, refused, [], looked);
      expect(use).toMatchObject({ used: 0n, held: 30n * TRAC, recent: 30n * TRAC, largestCall: 30n * TRAC });
      // Counted one by one they would leave 5 TRAC of the budget's 95, and a top-up would go.
      expect(topUpOutlook({ ...use, recent: 0n }, times(), undefined)?.runsOutAt).not.toBe(times().now);
      expect(topUpOutlook({ ...use, held: 90n * TRAC, recent: 0n }, times(), undefined)?.runsOutAt).toBe(times().now);
    }
    // The next one served at 1 TRAC: still the most of them until it landed, then its receipt alone.
    const calls = [...refused, under(kept(DAY + 3, 20n * TRAC, TRAC), '7')];
    expect(await read(0n, calls, [], true)).toMatchObject({ used: 0n, held: 30n * TRAC, recent: 30n * TRAC });
    expect(await read(TRAC, calls)).toMatchObject({ used: TRAC, held: 29n * TRAC });
    expect(await read(TRAC, calls, calls, true)).toMatchObject({ used: TRAC, held: 0n, recent: TRAC });
    // One that landed without an answer: what the chain shows.
    expect(await read(2n * TRAC, refused, refused, true)).toMatchObject({ used: 2n * TRAC, held: 0n, recent: 2n * TRAC });
  });

  it('counts the last lead time’s calls seen landed without a receipt at no more than landed beyond the receipts', async () => {
    // 50 TRAC answered and landed before the last lead time; then two calls without an answer, each up to 30 TRAC,
    // that landed for 0.1 TRAC each.
    const calls = [...Array.from({ length: 50 }, (_, n) => kept(n, 10n * TRAC, TRAC)), call(DAY, 30n * TRAC), call(DAY + 1, 30n * TRAC)];
    const landed = 50n * TRAC + TRAC / 5n;
    const seen = await read(landed, calls, calls);
    expect(seen).toMatchObject({ used: landed, held: 0n, recent: TRAC / 5n, largestCall: 30n * TRAC });
    // It lasts the epoch at that rate: nothing to add.
    expect(decideTopUps([seen], times(), undefined).additions).toEqual([]);
  });

  it('reads what landed before the gateway looks, so a call landing between the two is never counted twice', async () => {
    // One call of this node's, up to 46 TRAC, lands right after the first of the two steps, whichever it is.
    const calls = [call(DAY + 1, 46n * TRAC)];
    const steps: string[] = [];
    let seen = false;
    const landedNow = () => steps.length > 0;
    const [use] = await budgetUses(
      { budgetLeft: async () => { const left = budget.value - (landedNow() ? 47n : 1n) * TRAC; steps.push('read'); return left; } },
      { callsOf: () => calls, unlandedOf: () => (seen ? [] : calls) },
      { id, epoch: 1 }, [budget], { added: new Map(), before: new Map() }, DAY,
      async () => { seen = landedNow(); steps.push('look'); },
    );
    expect(steps).toEqual(['read', 'look']);
    // Landed after the read: not in what it read, and seen land, so not held either; the next decision reads it.
    expect(use).toMatchObject({ used: 1n * TRAC, held: 0n });
    expect(decideTopUps([use!], times(), undefined).additions).toEqual([]);
  });

  it('holds each call the gateway has not seen land at its most once it looked, whatever else landed', async () => {
    // 89 TRAC landed that this node's ledger does not hold, and one call of its own, up to 5 TRAC, not landed.
    const calls = [call(DAY + 1, 5n * TRAC)];
    const looked = await read(89n * TRAC, calls, [], true);
    expect(looked).toMatchObject({ used: 89n * TRAC, held: 5n * TRAC });
    // 1 TRAC of room, less than the call may cost: a top-up goes.
    expect(decideTopUps([looked], times(), undefined).additions).toHaveLength(1);
    // Read without that look, as the plan view reads it, the call may have landed since: the chain's count stands for it.
    expect(await read(89n * TRAC, calls)).toMatchObject({ used: 89n * TRAC, held: 0n });
  });

  it('counts a call the gateway saw land as the chain shows it, not at the most it could have cost', async () => {
    // Two calls without an answer in the last lead time, each up to 45.5 TRAC, that landed for 4.55 TRAC each.
    const most = 455n * TRAC / 10n;
    const calls = [call(DAY, most), call(DAY + 1, most)];
    const landed = 91n * TRAC / 10n;
    // Before the gateway sees them land: each at its most, what landed counted once.
    expect(await read(landed, calls)).toMatchObject({ used: landed, held: 2n * most - landed, recent: 2n * most });
    // Once it has: what landed, and nothing more.
    expect(await read(landed, calls, calls)).toMatchObject({ used: landed, held: 0n, recent: landed });
    // One seen, the other not yet: that one at its most.
    expect(await read(landed, calls, calls.slice(0, 1))).toMatchObject({ used: landed, held: most, recent: landed + most });
  });
});
