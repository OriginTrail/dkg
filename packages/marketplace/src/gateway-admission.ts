// SPDX-License-Identifier: Apache-2.0

/**
 * How the gateway lets a call in beside those it runs already (OT-RFC-27):
 * from a seller to its request, signed and on disk, and sent.
 *   1. the seller the router picks for it, whose price says the most it may
 *      cost;
 *   2. that much of its key's budget, in the key's line;
 *   3. a place on its budget, and one at the seller, as many as its quote says
 *      by then (gateway-turns.ts);
 *   4. its budget's line, where one call at a time reads what the budget has
 *      left, under the soft ceiling and beside every call let in before it, is
 *      signed, and is written to the ledger. That record is its reservation of
 *      the budget: the next call in line counts it, and so does a restart;
 *   5. it is sent, and the next call in line looks while it runs.
 * A call that does not fit, of its key's budget or of the service's, only for
 * what the key's or the budget's other calls hold, waits for one of them to
 * end (gateway-room.ts). One that would not fit without them either is refused,
 * or asked to try again where the chain did not answer what the budget has left.
 * A key short of money waits in its own line and has no place yet, so it is in
 * no other key's way. A call whose seller went out, or quoted something else,
 * while it waited starts again with another, as long as the ledger does not have
 * it (`Router.placesAt`). So none is refused for what it lacked at a price that
 * no longer holds. One that had to `MOST_ROUTES` times is asked to try again
 * later, as it keeps a place of the gateway's all the while.
 *
 * Nothing waits for a call at an earlier step than its own, so no two calls
 * wait for each other: each waits for calls further on, and those sent end
 * within the time a seller has to answer.
 */
import type { ethers } from 'ethers';
import {
  SettlementForked,
  hashServiceRequest,
  signServiceRequest,
  type EpochTimes,
  type MarketplaceChainAdapter,
  type MarketplaceDomain,
  type ServiceBudget,
  type ServiceRequest,
  type Subscription,
} from '@origintrail-official/dkg-chain';
import type { BuyerLedger } from './buyer-ledger.js';
import type { CallShape } from './gateway.js';
import { RETRY_SHORTLY, epochEnding, fail, type PaidAnswer, type Refusal } from './gateway-answers.js';
import { SOFT_CEILING_PERCENT, type OpenReceipt } from './gateway-book.js';
import { Room } from './gateway-room.js';
import { availableForCall, type BudgetAtSettlement, type Known } from './gateway-settlement.js';
import type { SellerAsk, Turns } from './gateway-turns.js';
import type { AccessKeys } from './keys.js';
import { CallerGone, type PlacesNow } from './places.js';
import type { Route, Router } from './router.js';
import { amount } from './views.js';
import { PEER_LIMITS, encodeMessage, requestToWire } from './wire.js';

/** How many routes a call is given, one after the other, as each no longer holds when its turn comes. */
const MOST_ROUTES = 10;
/** How long a request may wait for its seller. */
const REQUEST_LIFETIME_SECONDS = 600;
/**
 * The least time a request is sent with before it expires: as long as the gateway waits for its answer, and half a
 * minute for the chain's clock as each side reads it. A receipt completed after its request's expiry never lands,
 * so a call that cannot have this long before the sellers' stop time waits for the next epoch.
 */
export const MIN_REQUEST_SECONDS = Math.ceil(PEER_LIMITS.serveTimeoutMs / 1_000) + 30;
/** How far a request's `issuedAt` is before the chain's time as read: a seller whose head is behind takes it. */
export const ISSUED_BEFORE_SECONDS = 30;

/** A call with its place in the gateway: what the checks before it found. */
export interface BudgetCall<Output> {
  /** The access key that pays for it. */
  keyId: string;
  shape: CallShape<unknown, Output>;
  serviceId: string;
  times: EpochTimes;
  /** When `times` was read, by the gateway's clock. */
  readAt: number;
  stopAt: number;
  subscriptionId: string;
  subscription: Subscription;
  budget: ServiceBudget;
  budgetIndex: number;
  /**
   * What the reads of its budget showed so far: kept as long as the call is, whatever it waits for and whichever sellers
   * are picked for it, since a later read may be of an older block.
   */
  known: Known;
  /** Aborted when the call's client goes away. */
  signal?: AbortSignal;
}

/** A call let in, to be sent: signed, and on disk. */
export interface AdmittedCall {
  route: Route;
  domain: MarketplaceDomain;
  request: ServiceRequest;
  /** What its seller reads. */
  message: Uint8Array;
  /** Its record, which what comes back takes the place of. */
  kept: OpenReceipt;
  /** What its budget has left by the time it is asked, less what the calls let in so far may still cost. */
  leftNow(): bigint;
}

export interface AdmissionDeps {
  chain: MarketplaceChainAdapter;
  ledger: BuyerLedger;
  keys: AccessKeys;
  router: Router;
  turns: Turns;
  clock: () => number;
  /** The subscription's session key; `null` when this node does not hold it. */
  sessionKeyOf(subscriptionId: string, onChain: string): Promise<ethers.Wallet | null>;
  domainOf(): Promise<MarketplaceDomain>;
  log?: ((line: string) => void) | undefined;
}

export class Admission {
  /** What the calls let in hold: of each key's budget from step 2 on, and of each budget once sent. */
  private readonly room = new Room();
  /** The ids of the calls sent whose answer, or its failing, is not kept yet. */
  private readonly sent = new Set<string>();

  constructor(private readonly deps: AdmissionDeps) {}

  /** Whether a call the ledger holds is running now. */
  isRunning(callId: string): boolean {
    return this.sent.has(callId);
  }

  /**
   * Let a call in, and `send` it: the answer is what `send` answers, or why the call was refused. One whose client goes
   * away before that rejects with `CallerGone`, and one its budget has no room for with `TurnsFull`.
   */
  run<Output>(c: BudgetCall<Output>, send: (call: AdmittedCall) => Promise<PaidAnswer<Output>>): Promise<PaidAnswer<Output>> {
    return this.deps.turns.forBudget(budgetOf(c), c, async () => {
      for (let routes = 0; routes < MOST_ROUTES; routes++) {
        // Its client left while it waited: nothing is done for it.
        if (c.signal?.aborted) throw new CallerGone();
        const picked = await this.deps.router.pickFor(c.serviceId, c.times.epoch, c.budget.maxPricePerUnit, c.shape.needs);
        if (!picked.route) {
          return picked.reason === 'tools_unsupported'
            ? fail(400, 'tools_unsupported', 'no seller of this service takes tool calls now', { serviceId: c.serviceId })
            : fail(503, 'no_seller', 'no seller serves this service now', { serviceId: c.serviceId });
        }
        const answer = await this.onRoute(c, picked.route, send);
        if (answer) return answer;
      }
      return fail(503, 'gateway_busy', "no seller's quote held until the call's turn came; try again shortly", { serviceId: c.serviceId }, RETRY_SHORTLY);
    });
  }

  /** A call with its seller, from its key's budget to the answer: `null` when it needs another route. */
  private async onRoute<Output>(c: BudgetCall<Output>, route: Route, send: (call: AdmittedCall) => Promise<PaidAnswer<Output>>): Promise<PaidAnswer<Output> | null> {
    const { keys, turns } = this.deps;
    const maxValueWei = c.shape.maxUnits * route.pricePerUnit;
    const keyEnds = await this.room.alone(c.keyId, c.signal, async () =>
      (await this.room.has(c.keyId, c.signal, async () => (this.stands(c, route) ? keys.reserveOrLack(c.keyId, maxValueWei, c.times.epoch) : null)))
        && this.room.hold(c.keyId, maxValueWei));
    // What it lacked was at a price that no longer holds: it starts again, as a call that comes now does.
    if (keyEnds === null || (!keyEnds && !this.stands(c, route))) return null;
    if (!keyEnds) return fail(402, 'key_budget', "the call could cost more than the access key's budget has left");
    // The reservation goes unless the call is sent: a sent call settles it, or keeps it while its cost is not known.
    let sent = false;
    try {
      return await turns.onBudget(budgetOf(c), c, () => turns.atSeller(this.askOf(c, route), async (places) => {
        // Its route no longer stood when its turn came: it has no place there.
        if (places === null) return null;
        const admitted = await this.room.alone(budgetOf(c), c.signal, () => this.admit(c, route, places, maxValueWei));
        if (!admitted || 'status' in admitted) return admitted;
        sent = true;
        try {
          return await send(admitted.call);
        } finally {
          admitted.ends();
        }
      }));
    } finally {
      if (!sent) keys.release(c.keyId, maxValueWei);
      keyEnds();
    }
  }

  /**
   * A call at the head of its budget's line, from the ceiling to its record: `null` when it needs another route.
   * `places` is what its seller's quote said as the call got its place there.
   */
  private async admit<Output>(c: BudgetCall<Output>, route: Route, places: PlacesNow, maxValueWei: bigint): Promise<{ call: AdmittedCall; ends: () => void } | Refusal | null> {
    const { ledger } = this.deps;
    let leftNow = () => 0n;
    let left = 0n;
    let fits: boolean | null = false;
    let problem: unknown;
    try {
      fits = await this.room.has(budgetOf(c), c.signal, async () => {
        if (!this.stands(c, route)) return null;
        // No call is added while this one is in line. A call settled during the read counts there at its most value, so
        // what fits by that read fits.
        const read = await availableForCall(this.deps.chain, ledger, c.times.epoch, c.subscriptionId, { index: c.budgetIndex, value: c.budget.value },
          (budget) => underCeiling(budget) >= maxValueWei, c.known);
        ({ availableNow: leftNow, problem } = read);
        left = underCeiling(read);
        return maxValueWei - left;
      });
    } catch (err) {
      if (err instanceof CallerGone) throw err;
      problem = err;
    }
    // As for its key's money, and also where the chain did not answer. Not once it showed a fork: with another route the
    // call would be let in by a new read, which could be at the block that goes.
    if (fits === null || (!fits && !(problem instanceof SettlementForked) && !this.stands(c, route))) return null;
    // There may be more left than the read tells: no reason to refuse the call for good, nor to have the budget topped up.
    if (!fits && problem !== undefined) {
      this.deps.log?.(`[marketplace] could not read what a budget has left: ${problem instanceof Error ? problem.message : String(problem)}`);
      return fail(503, 'gateway_busy', 'the chain did not answer what the budget has left; try again shortly', { serviceId: c.serviceId }, RETRY_SHORTLY);
    }
    if (!fits) {
      return fail(402, 'soft_ceiling', 'the budget is at its soft ceiling', {
        serviceId: c.serviceId, ...amount('left', left > 0n ? left : 0n), fork: { topUp: true, nextEpochAt: c.times.endsAt },
      });
    }
    const sessionKey = await this.deps.sessionKeyOf(c.subscriptionId, c.subscription.sessionKey);
    if (!sessionKey) return fail(500, 'session_key_missing', "this node does not hold the subscription's session key");
    const domain = await this.deps.domainOf();
    if (c.signal?.aborted) throw new CallerGone();
    // The chain's time now, by how long the call has waited since it was read: a turn that came too near the stop
    // time is not sent. `issuedAt` is before the time read, which the chain and the seller have passed.
    const now = c.times.now + Math.floor((this.deps.clock() - c.readAt) / 1_000);
    if (now > c.stopAt - MIN_REQUEST_SECONDS) return epochEnding(c.times.endsAt, now);
    const request: ServiceRequest = {
      subscriptionId: c.subscriptionId, serviceId: c.serviceId, seller: route.seller,
      nonce: await ledger.takeNonce(c.times.epoch, c.subscriptionId, route.seller),
      pricePerUnit: route.pricePerUnit, maxUnits: c.shape.maxUnits, maxValueWei,
      issuedAt: Math.max(c.times.now - ISSUED_BEFORE_SECONDS, c.subscription.startsAt),
      expiry: Math.min(now + REQUEST_LIFETIME_SECONDS, c.stopAt),
    };
    const callId = hashServiceRequest(domain, request);
    const signature = signServiceRequest(sessionKey.privateKey, domain, request);
    const message = encodeMessage({ request: requestToWire(request), signature, body: c.shape.body });
    // A message over the seller's cap would be refused before it is read: that is the caller's, not the seller's.
    if (message.length + PEER_LIMITS.envelopeBytes > PEER_LIMITS.serveRequestBytes) {
      return fail(413, 'request_too_large', 'the call is larger than a seller takes');
    }
    // The last moment its client's leaving stops the call, or its seller's: calls beside it may have ended while it was
    // let in. Its route must stand still, and its seller run as many calls as when it got its place, since one let in
    // beside others must not go to a seller that by now takes one at a time. The nonce it took is then used by none.
    if (c.signal?.aborted) throw new CallerGone();
    if (this.deps.turns.placesAt(this.askOf(c, route)) !== places) return null;
    const kept: OpenReceipt = {
      callId, epoch: c.times.epoch, subscriptionId: c.subscriptionId, budgetIndex: c.budgetIndex, seller: route.seller.toString(), keyId: c.keyId,
      request: requestToWire(request), signature, state: 'open',
    };
    // On disk before it goes, with the key's reservation: a node that stops while it waits still counts it.
    await ledger.recordSent({ ...kept, problem: 'sent' });
    const ends = this.room.hold(budgetOf(c), maxValueWei);
    this.sent.add(callId);
    return {
      call: { route, domain, request, message, kept, leftNow },
      ends: () => {
        this.sent.delete(callId);
        ends();
      },
    };
  }

  /** Whether a call can still go to the seller picked for it, at the price it had then. */
  private stands(c: BudgetCall<unknown>, route: Route): boolean {
    return this.deps.turns.placesAt(this.askOf(c, route)) !== null;
  }

  private askOf(c: BudgetCall<unknown>, route: Route): SellerAsk {
    return { route, subscriptionId: c.subscriptionId, serviceId: c.serviceId, epoch: c.times.epoch, needs: c.shape.needs, keyId: c.keyId, signal: c.signal };
  }
}

const budgetOf = (c: BudgetCall<unknown>): string => `${c.subscriptionId}:${c.budgetIndex}`;

/** What a budget has left under its soft ceiling. */
const underCeiling = ({ funded, available }: BudgetAtSettlement): bigint => (funded * SOFT_CEILING_PERCENT) / 100n - (funded - available);
