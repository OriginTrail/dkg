// SPDX-License-Identifier: Apache-2.0

/**
 * Automatic top-ups (OT-RFC-27): the plan pays each service's monthly amount
 * up front, as it always has, and when a service spends faster than that, the
 * node adds to its budget before it runs out, so its calls go on to the end
 * of the epoch instead of waiting for the next one. Unused budget is not
 * refunded, so the plan's amount is best set to what a month needs; the
 * top-ups are for a month that needs more. This module decides, from what the
 * chain and the node's own calls show, and sends nothing.
 *
 * - **When.** A budget is due when what is left of it would last less than
 *   the lead time at its rate, or would not let its largest call through.
 *   What is left is its soft ceiling, as the gateway's, less what its calls
 *   cost: what the chain shows landed, and each nonce the gateway has not
 *   seen land, at the most its calls may cost (nonce-costs.ts), however many
 *   calls the seller refused under it. The decision reads what landed, then
 *   has the gateway look which calls landed: one that landed by the read
 *   counts once, as the chain shows it, not the most it could have cost, and
 *   one that lands between the two counts from the next decision on.
 *   The rate is the higher of the subscription's so far and the last lead
 *   time's, so a burst is seen at once. The lead time is a thirtieth of the
 *   epoch (a day of a 30-day epoch), and at least 15 minutes.
 * - **How much.** Enough for the rest of the epoch at that rate, and for one
 *   lead time more (less near the end), less what is left. At least a tenth
 *   of the budget's own amount, so it is never a trickle, unless the rest of
 *   the epoch could not use that much at its rate (unused budget is not
 *   refunded); and at least what lets its largest call through. Budgets due
 *   within two lead times join a top-up that goes anyway, so one transaction
 *   serves them all.
 * - **Up to a limit.** A budget's automatic top-ups add at most `topUpLimit`
 *   times its own amount in an epoch: what it held before the first of them,
 *   so the limit does not grow with them. A top-up whose outcome is not known
 *   counts against it. By default a budget can get its own amount once more;
 *   0 turns automatic top-ups off.
 * - **Not at the end.** Nothing is added within 15 minutes of the sellers'
 *   stop time, when little could use it.
 */
import type { EpochTimes, MarketplaceChainAdapter, ServiceBudget } from '@origintrail-official/dkg-chain';
import { SOFT_CEILING_PERCENT, type HeldReceipt } from './gateway-book.js';
import { byNonce, costOf, nonceCost, nonceOf } from './nonce-costs.js';

/** By default, a budget's automatic top-ups add at most its own amount once more in an epoch. */
export const DEFAULT_TOP_UP_LIMIT = 1;
/** The most a plan's `topUpLimit` can be. */
export const MAX_TOP_UP_LIMIT = 10;
/** The lead time is this share of the epoch: a day of a 30-day epoch. */
export const TOP_UP_LEAD_SHARE = 1 / 30;
/** The least lead time, and the least time before the sellers' stop that a top-up is sent with. */
export const TOP_UP_MIN_SECONDS = 900;
/** The least top-up of a budget, in basis points of its own amount, unless the rest of the epoch could not use it. */
export const TOP_UP_MIN_BPS = 1_000n;
/** Budgets due within this many lead times join a top-up that goes anyway. */
export const TOP_UP_JOIN_LEADS = 2;

/** One budget of the running epoch's subscription as the decision reads it. Amounts are TRAC wei. */
export interface BudgetUse {
  serviceId: string;
  /** What it holds on chain, every top-up's included. */
  value: bigint;
  /** What landed against it on chain: its value less what the chain says is left. */
  used: bigint;
  /**
   * What this node's calls on it may cost beyond `used`: those the gateway has not seen land, each at its most when
   * the gateway looked once `used` was read (`budgetUses`).
   */
  held: bigint;
  /**
   * What this node's calls on it issued within the last lead time cost or may cost: those seen landed without a checked
   * receipt together no more than the chain shows landed beyond the receipts; all of them at most `used` and `held`.
   */
  recent: bigint;
  /** The most one of this node's calls on it this epoch could cost; 0 when it had none. */
  largestCall: bigint;
  /** What it held of its own: before this node's first automatic top-up of it this epoch, or all of it without one. */
  own: bigint;
  /** What this node's automatic top-ups added to it this epoch, one whose outcome is not known included. */
  toppedUp: bigint;
}

/** The chain's times a decision is made at, in seconds. */
export interface TopUpTimes {
  now: number;
  /** When the epoch began. */
  epochStartsAt: number;
  /** When the epoch ends. */
  endsAt: number;
  /** When the subscription began: when it was funded, or its epoch's start for one funded before. */
  startsAt: number;
  /** When the sellers stop serving the subscription's calls: at the epoch's end, or its grant's if sooner. */
  stopAt: number;
}

export interface TopUpDecision {
  /** What to add to each budget, in one top-up; empty when none is due. */
  additions: { serviceId: string; value: bigint }[];
  /** The services whose budgets are due but have nothing left of the limit. */
  capped: string[];
}

/**
 * When a budget is expected to run out at its rate, at once when its largest call does not fit, and to be topped up;
 * `null` when it lasts the epoch.
 */
export interface TopUpOutlook {
  runsOutAt: number;
  /** `null` when the limit has nothing left for it. */
  topUpAt: number | null;
}

/** A plan's `topUpLimit`, as basis points of a budget's own amount: exact, as a plan's has at most four decimals. */
export function topUpLimitBps(limit: number | undefined): bigint {
  return BigInt(Math.round((limit ?? DEFAULT_TOP_UP_LIMIT) * 10_000));
}

/** The lead time of an epoch `epochSeconds` long. */
export function topUpLeadSeconds(epochSeconds: number): number {
  return Math.max(TOP_UP_MIN_SECONDS, Math.round(epochSeconds * TOP_UP_LEAD_SHARE));
}

/** What its calls can still use: its soft ceiling, less what landed and what its calls not seen landed may cost. */
export function roomOf(use: BudgetUse): bigint {
  const left = (use.value * SOFT_CEILING_PERCENT) / 100n - use.used - use.held;
  return left > 0n ? left : 0n;
}

/** What the limit still allows it: `limitBps` of its own amount, less the automatic top-ups it had. */
export function limitLeft(use: BudgetUse, limitBps: bigint): bigint {
  const most = (use.own * limitBps) / 10_000n;
  return most > use.toppedUp ? most - use.toppedUp : 0n;
}

/** Its rate in wei a second: the higher of the subscription's so far, over at least a lead time, and the last lead time's. */
export function rateOf(use: BudgetUse, times: TopUpTimes, lead: number): bigint {
  const average = ceilDiv(use.used + use.held, BigInt(Math.max(times.now - times.startsAt, lead)));
  const recent = ceilDiv(use.recent, BigInt(lead));
  return average > recent ? average : recent;
}

/**
 * Which budgets to top up now, by how much, in one top-up (the module comment). `limit` is the plan's `topUpLimit`;
 * 0 adds nothing.
 */
export function decideTopUps(uses: readonly BudgetUse[], times: TopUpTimes, limit: number | undefined): TopUpDecision {
  const limitBps = topUpLimitBps(limit);
  const toStop = times.stopAt - times.now;
  if (limitBps <= 0n || toStop < TOP_UP_MIN_SECONDS) return { additions: [], capped: [] };
  const lead = topUpLeadSeconds(times.endsAt - times.epochStartsAt);
  const sized = uses.map((use) => {
    const rate = rateOf(use, times, lead);
    const joins = dueWithin(use, rate, lead * TOP_UP_JOIN_LEADS, toStop);
    return { use, due: dueWithin(use, rate, lead, toStop), value: joins ? sizeOf(use, rate, lead, toStop, limitBps) : 0n };
  });
  // Due, with nothing left of the limit.
  const capped = sized.filter((s) => s.due && s.value === 0n).map((s) => s.use.serviceId);
  // A top-up goes for a budget due now that the limit lets grow: one the limit stops sends none for the others.
  if (!sized.some((s) => s.due && s.value > 0n)) return { additions: [], capped };
  return { additions: sized.filter((s) => s.value > 0n).map((s) => ({ serviceId: s.use.serviceId, value: s.value })), capped };
}

/** When a budget is expected to run out at its rate, and when it would be topped up (`TopUpOutlook`). */
export function topUpOutlook(use: BudgetUse, times: TopUpTimes, limit: number | undefined): TopUpOutlook | null {
  const lead = topUpLeadSeconds(times.endsAt - times.epochStartsAt);
  const rate = rateOf(use, times, lead);
  const room = roomOf(use);
  // As the decision sees it: out now for a largest call that does not fit, otherwise when the rate uses what is left.
  const runsOutAt = room < use.largestCall ? times.now : rate === 0n ? null : times.now + Number(room / rate);
  if (runsOutAt === null || runsOutAt >= times.stopAt) return null;
  // Due a lead time before it runs out; near the end, at once. A lead time is never shorter than the last top-up's margin.
  const tops = limitLeft(use, topUpLimitBps(limit)) > 0n && times.now <= times.stopAt - TOP_UP_MIN_SECONDS;
  return { runsOutAt, topUpAt: tops ? Math.max(times.now, runsOutAt - lead) : null };
}

/** Whether what is left of a budget would last less than `window` at `rate`, before the stop, or not take its largest call. */
function dueWithin(use: BudgetUse, rate: bigint, window: number, toStop: number): boolean {
  const room = roomOf(use);
  return room < rate * BigInt(Math.min(window, toStop)) || room < use.largestCall;
}

/**
 * What to add to a due budget: the rest of the epoch and some headroom, within the least and the limit. The least is
 * a tenth of its own amount, or what the rest of the epoch could use at its rate when that is less.
 */
function sizeOf(use: BudgetUse, rate: bigint, lead: number, toStop: number, limitBps: bigint): bigint {
  const room = roomOf(use);
  const target = rate * BigInt(toStop + Math.min(lead, toStop));
  let value = target > room ? grossOf(target - room) : 0n;
  const tenth = ceilDiv(use.own * TOP_UP_MIN_BPS, 10_000n);
  const rest = grossOf(rate * BigInt(toStop));
  const least = tenth < rest ? tenth : rest;
  if (value < least) value = least;
  if (use.largestCall > room && value < grossOf(use.largestCall - room)) value = grossOf(use.largestCall - room);
  const left = limitLeft(use, limitBps);
  return value < left ? value : left;
}

/** What the buyer reads of its node's calls: the gateway's ledger. */
export interface BuyerCalls {
  /** An epoch's calls not made final, those that landed included. */
  callsOf(epoch: number): readonly HeldReceipt[];
  /** An epoch's calls the gateway has not seen land. */
  unlandedOf(epoch: number): readonly HeldReceipt[];
}

/** This node's automatic top-ups of a subscription, by service: what they added, and what each held before the first. */
export interface AutoTopUps {
  added: ReadonlyMap<string, bigint>;
  before: ReadonlyMap<string, bigint>;
}

/**
 * A decision's times from the chain's and the subscription's start. The epoch's end stands for the sellers' stop,
 * a few minutes before it: within the 15 minutes no top-up is sent in. A subscription paid from an account stops
 * sooner when the grant it was funded under ends (`grantEnd`): its sellers refuse calls from then.
 */
export function topUpTimesOf(times: EpochTimes, startsAt: number, grantEnd?: number): TopUpTimes {
  const stopAt = grantEnd !== undefined && grantEnd < times.endsAt ? grantEnd : times.endsAt;
  return { now: times.now, epochStartsAt: times.startsAt, endsAt: times.endsAt, startsAt, stopAt };
}

/**
 * The budgets of a subscription of `epoch` as the decision reads them: what landed, as the chain says; what this
 * node's calls may cost beyond it, cost since `since`, and the most one could, as its ledger says; and its automatic
 * top-ups. One the gateway has seen land counts as the chain shows it, which can be less than its most: a call without
 * an answer is charged what it used. `look`, the gateway's look which calls landed, as a top-up's decision has it: run
 * once what landed is read, so each call it has not seen land then had not landed by the read, and holds its whole
 * most, whatever else the chain counts; one that lands between the two counts in neither, until the next decision.
 * Looked at before the read, one landing between them would count twice. Without it (the plan view), one may have
 * landed since the gateway last looked: those not seen land then count no more than all the calls less what landed,
 * so a call that landed counts once, and the gateway's own count holds it until it looks.
 */
export async function budgetUses(
  chain: Pick<MarketplaceChainAdapter, 'budgetLeft'>,
  calls: BuyerCalls,
  subscription: { id: string; epoch: number },
  budgets: readonly ServiceBudget[],
  topUps: AutoTopUps,
  since: number,
  look?: () => Promise<void>,
): Promise<BudgetUse[]> {
  const id = subscription.id.toLowerCase();
  // What landed, read before the gateway looks (the doc comment).
  const spent = await Promise.all(budgets.map(async (b, index) => b.value - await chain.budgetLeft(id, index)));
  if (look) await look();
  const own = calls.callsOf(subscription.epoch).filter((c) => c.subscriptionId.toLowerCase() === id);
  // By nonce, as the gateway holds them: the calls under one cost no more than the most one of them can.
  const unseen = new Set(calls.unlandedOf(subscription.epoch).map(nonceOf));
  const noncesOf = (list: readonly HeldReceipt[]) => byNonce(list).map((same) => {
    const landed = !unseen.has(nonceOf(same[0]!));
    const cost = nonceCost(same);
    return { landed, blind: landed && cost.charged === undefined, value: costOf(cost, landed) };
  });
  const sumOf = (list: ReturnType<typeof noncesOf>) => list.reduce((v, n) => v + n.value, 0n);
  return budgets.map((b, index): BudgetUse => {
    const mine = own.filter((c) => c.budgetIndex === index);
    const serviceId = b.serviceId.toLowerCase();
    const used = spent[index]!;
    const nonces = noncesOf(mine);
    const made = sumOf(nonces);
    const waiting = sumOf(nonces.filter((n) => !n.landed));
    // Looked at once what landed was read, a call not seen land had not landed by the read. Otherwise all of them less
    // what landed, and never more than those the gateway has not seen land.
    const held = look ? waiting : made <= used ? 0n : made - used < waiting ? made - used : waiting;
    // A call seen landed without a checked receipt cost what the chain does not say: the last lead time's count
    // together no more than what landed beyond the receipts of the calls seen landed.
    const beyond = used - sumOf(nonces.filter((n) => n.landed && !n.blind));
    const window = noncesOf(mine.filter((c) => c.request.issuedAt >= since));
    const windowBlind = sumOf(window.filter((n) => n.blind));
    const recent = sumOf(window.filter((n) => !n.blind)) + (beyond <= 0n ? 0n : windowBlind < beyond ? windowBlind : beyond);
    return {
      serviceId,
      value: b.value,
      used,
      held,
      recent: recent < used + held ? recent : used + held,
      largestCall: mine.reduce((most, c) => (BigInt(c.request.maxValueWei) > most ? BigInt(c.request.maxValueWei) : most), 0n),
      own: topUps.before.get(serviceId) ?? b.value,
      toppedUp: topUps.added.get(serviceId) ?? 0n,
    };
  });
}

/** What adding to a budget's value gives its calls `room` more: the soft ceiling keeps the rest. */
function grossOf(room: bigint): bigint {
  return ceilDiv(room * 100n, SOFT_CEILING_PERCENT);
}

function ceilDiv(a: bigint, b: bigint): bigint {
  return a <= 0n ? 0n : (a + b - 1n) / b;
}
