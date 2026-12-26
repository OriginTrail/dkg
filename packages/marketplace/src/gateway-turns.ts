// SPDX-License-Identifier: Apache-2.0

/**
 * The gateway's turns (OT-RFC-27): the places (places.ts) a call takes, one
 * after the other, before it is sent.
 * - **In the gateway.** It takes a bounded number of calls at once, from their
 *   first chain read, running or waiting. One too many is refused at once.
 * - **For its budget.** So are the calls of one budget: as many as run at once,
 *   and a few more that wait.
 * - **On its budget.** So many of those run at once
 *   (`marketplace.parallelCalls`), and the others wait. A call asks for its
 *   place only once its key's budget has what it may cost (gateway-admission.ts),
 *   so a key short of money keeps no place that others could use.
 * - **At its seller.** As many of a subscription's calls for a service go to a
 *   seller at once as its quote says, read from the router as each place is
 *   given (`Router.placesAt`). A quote that does not say comes from a seller
 *   that runs a subscription's calls one at a time, whatever service they are
 *   for. While a seller changes release, one service's quote may say so and
 *   another's not: a call under the second goes alone, once every other call of
 *   the subscription there has ended. The others wait here, not signed yet.
 * One access key never holds the last of several places, of any of the four.
 * A call whose client goes away while it waits leaves its place in line.
 *
 * Every call that waits holds one of the daemon's in-flight request slots,
 * which loopback clients share with every other route: the bounds keep the
 * gateway's share of them small, whatever its clients send.
 */
import { DEFAULT_PARALLEL_CALLS, Places, shareOf, type PlaceAsk, type PlaceRule, type PlacesNow } from './places.js';
import type { Route, RouteNeeds } from './router.js';

/** A call refused because its budget, or the gateway, has as many calls as it takes. */
export class TurnsFull extends Error {
  constructor(readonly scope: 'budget' | 'gateway') {
    super(scope === 'budget' ? 'too many calls wait on this budget' : 'the gateway takes no more calls now');
    this.name = 'TurnsFull';
  }
}

export interface TurnLimits {
  /** Calls on one budget that run at once. */
  parallelCalls: number;
  /** Calls on one budget that may wait beside those: the key is the budget's, whatever access keys they are for. */
  waitingPerKey: number;
  /**
   * Calls the gateway takes at once, running or waiting, over every budget. They may all go to one seller, and libp2p
   * takes 32 requests of one protocol on a connection by default: as many as this is at the highest setting.
   */
  calls: number;
}

/** The limits given, and the defaults of the others. */
export function turnLimitsOf(given: Partial<TurnLimits> = {}): TurnLimits {
  const parallelCalls = given.parallelCalls ?? DEFAULT_PARALLEL_CALLS;
  return { parallelCalls, waitingPerKey: given.waitingPerKey ?? 5, calls: given.calls ?? Math.max(16, 2 * parallelCalls) };
}

/** Whose call asks for a place. */
export interface TurnAsk {
  /** The access key that pays for it. */
  keyId: string;
  /** Aborted when its client goes away. */
  signal?: AbortSignal;
}

/** A call that asks for a place at its route's seller. */
export interface SellerAsk extends TurnAsk {
  route: Route;
  subscriptionId: string;
  serviceId: string;
  epoch: number;
  needs: RouteNeeds;
}

export class Turns {
  readonly limits: TurnLimits;
  private readonly gateway: Places;
  /** The calls of each budget, running or waiting. */
  private readonly taken: Places;
  private readonly budgets: Places;
  /** The calls of each subscription at each seller, of every service. */
  private readonly sellers: Places<PlaceAsk & SellerAsk>;

  /** @param placesAt how many calls run at once at a call's seller now, or `null` when its route no longer stands (`Router.placesAt`) */
  constructor(limits: Partial<TurnLimits> | undefined, readonly placesAt: PlaceRule<SellerAsk>) {
    this.limits = turnLimitsOf(limits);
    const { calls, parallelCalls, waitingPerKey } = this.limits;
    this.gateway = new Places(() => calls, () => new TurnsFull('gateway'));
    this.taken = new Places(() => parallelCalls + waitingPerKey, () => new TurnsFull('budget'));
    this.budgets = new Places(() => parallelCalls);
    this.sellers = new Places(placesAt);
  }

  /** Calls with a place in the gateway, reading the chain, waiting or running. */
  get size(): number {
    return this.gateway.running;
  }

  /** Calls waiting for a place on their budget, or at their seller. */
  get waiting(): number {
    return this.budgets.waiting + this.sellers.waiting;
  }

  /**
   * Run `fn` with a place in the gateway, refused with `TurnsFull('gateway')`
   * when it has as many calls as it takes. A call takes this place before its
   * first chain read, so a slow chain holds no more calls than that.
   */
  inGateway<R>({ keyId }: TurnAsk, fn: () => Promise<R>): Promise<R> {
    return this.gateway.run('gateway', { asker: keyId, waits: false }, fn);
  }

  /**
   * Run `fn` as one of `budget`'s calls, running or waiting: refused with `TurnsFull('budget')` when there are as many
   * as may be. One key's are at most as many as it may have running and, of those that may wait, all but one.
   */
  forBudget<R>(budget: string, { keyId }: TurnAsk, fn: () => Promise<R>): Promise<R> {
    const { parallelCalls, waitingPerKey } = this.limits;
    const share = Math.min(shareOf(parallelCalls + waitingPerKey), shareOf(parallelCalls) + shareOf(waitingPerKey));
    return this.taken.run(budget, { share, asker: keyId, waits: false }, fn);
  }

  /** Run `fn` with a place on `budget`, once one comes free for it. */
  onBudget<R>(budget: string, { keyId, signal }: TurnAsk, fn: () => Promise<R>): Promise<R> {
    return this.budgets.run(budget, { asker: keyId, signal }, fn);
  }

  /**
   * Run `fn` with a place at the route's seller, telling it how many calls run there as it got it. With `null` it has
   * none: the route no longer stands, and the call needs another.
   */
  atSeller<R>(call: SellerAsk, fn: (places: PlacesNow) => Promise<R>): Promise<R> {
    return this.sellers.run(`${call.subscriptionId}:${call.route.seller}`, { ...call, kind: call.serviceId, asker: call.keyId }, fn);
  }
}
