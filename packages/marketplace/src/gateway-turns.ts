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
 *   seller at once as its quote says. A quote that does not say comes from a
 *   seller that runs a subscription's calls one at a time, whatever service
 *   they are for: it gets one, and the others wait here, not signed yet.
 * One access key never holds the last of several places, of any of the four.
 * A call whose client goes away while it waits leaves its place in line.
 *
 * Every call that waits holds one of the daemon's in-flight request slots,
 * which loopback clients share with every other route: the bounds keep the
 * gateway's share of them small, whatever its clients send.
 */
import { DEFAULT_PARALLEL_CALLS, Places, shareOf } from './places.js';
import type { Route } from './router.js';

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
  /** Calls on one budget that may wait beside those. */
  waitingPerBudget: number;
  /**
   * Calls the gateway takes at once, running or waiting, over every budget. They may all go to one seller, and libp2p
   * takes 32 requests of one protocol on a connection by default: as many as this is at the highest setting.
   */
  calls: number;
}

/** The limits given, and the defaults of the others. */
export function turnLimitsOf(given: Partial<TurnLimits> = {}): TurnLimits {
  const parallelCalls = given.parallelCalls ?? DEFAULT_PARALLEL_CALLS;
  return { parallelCalls, waitingPerBudget: given.waitingPerBudget ?? 5, calls: given.calls ?? Math.max(16, 2 * parallelCalls) };
}

/** Whose call asks for a place. */
export interface TurnAsk {
  /** The access key that pays for it. */
  keyId: string;
  /** Aborted when its client goes away. */
  signal?: AbortSignal;
}

export class Turns {
  readonly limits: TurnLimits;
  private readonly gateway = new Places(() => new TurnsFull('gateway'));
  /** The calls of each budget, running or waiting. */
  private readonly taken = new Places(() => new TurnsFull('budget'));
  private readonly budgets = new Places();
  private readonly sellers = new Places();

  constructor(limits?: Partial<TurnLimits>) {
    this.limits = turnLimitsOf(limits);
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
    return this.gateway.run('gateway', { places: this.limits.calls, asker: keyId, waits: false }, fn);
  }

  /**
   * Run `fn` as one of `budget`'s calls, running or waiting: refused with `TurnsFull('budget')` when there are as many
   * as may be. One key's are at most as many as it may have running and, of those that may wait, all but one.
   */
  forBudget<R>(budget: string, { keyId }: TurnAsk, fn: () => Promise<R>): Promise<R> {
    const { parallelCalls, waitingPerBudget } = this.limits;
    const places = parallelCalls + waitingPerBudget;
    const share = Math.min(shareOf(places), shareOf(parallelCalls) + shareOf(waitingPerBudget));
    return this.taken.run(budget, { places, share, asker: keyId, waits: false }, fn);
  }

  /** Run `fn` with a place on `budget`, once one comes free for it. */
  onBudget<R>(budget: string, { keyId, signal }: TurnAsk, fn: () => Promise<R>): Promise<R> {
    return this.budgets.run(budget, { places: this.limits.parallelCalls, asker: keyId, signal }, fn);
  }

  /** Run `fn` with a place at the route's seller for a call of `subscriptionId` to `serviceId`. */
  atSeller<R>({ seller, parallelCalls }: Route, subscriptionId: string, serviceId: string, { keyId, signal }: TurnAsk, fn: () => Promise<R>): Promise<R> {
    const all = `${subscriptionId}:${seller}`;
    return parallelCalls === undefined
      ? this.sellers.run(all, { places: 1, asker: keyId, signal }, fn)
      : this.sellers.run(`${all}:${serviceId}`, { places: parallelCalls, asker: keyId, signal }, fn);
  }
}
