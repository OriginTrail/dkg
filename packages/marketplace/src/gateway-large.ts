// SPDX-License-Identifier: Apache-2.0

/**
 * The gateway's side of large calls (large-calls.ts): how large a call is before it is signed, the turns of a
 * subscription's calls at one seller, and a large call sent, and sent again when its answer is lost.
 *
 * A seller serves a subscription's calls one at a time. A call signed while a large one runs there could wait longer
 * than its buyer does, and count at its most value. So a large call has its seller to itself, as far as this
 * subscription goes: it is signed once no other call of the subscription is with that seller, and while it is there
 * the subscription's other calls go to another seller, or wait before they are signed.
 */
import { ethers } from 'ethers';
import type { EpochTimes, MarketplaceDomain, ServiceRequest } from '@origintrail-official/dkg-chain';
import { CallerGone } from './gateway-turns.js';
import { fail, largeBusy, tooLarge, type CallShape, type Refusal } from './gateway-types.js';
import { isLargeCall, signAsk, type CallSize } from './large-calls.js';
import type { Route, RouteNeeds, RoutePick, Router } from './router.js';
import { CALL_MESSAGES, requestToWire, type LargeTerms } from './wire.js';

/** How long the gateway waits before it asks again for a place to send a call a second time. */
export const ASK_AGAIN_MS = 5_000;
/** With less than this left, a call whose answer was lost is not sent again. */
const LEAST_SEND_MS = 10_000;
/** How long it asks: a seller that still runs the call answers at once, one that restarts takes a while. */
const ASK_AGAIN_FOR_MS = 60_000;

/** How long a seller with no place for a large call goes to the back of the order. */
const NO_PLACE_MS = 30_000;

/** A signature's length on the wire: 64 bytes of hex. */
const SIGNATURE = `0x${'0'.repeat(128)}`;
const U64_MAX = (1n << 64n) - 1n;

/** What a request and its signature add to a body's JSON in a `serve` message. */
const requestBytes = (request: ServiceRequest) =>
  Buffer.byteLength(JSON.stringify({ request: requestToWire(request), signature: SIGNATURE, body: 0 })) - 1;

const LEAST_REQUEST_BYTES = requestBytes({
  subscriptionId: ethers.ZeroHash, serviceId: ethers.ZeroHash, seller: 0n, nonce: 0n, pricePerUnit: 0n, maxUnits: 0n, maxValueWei: 0n, issuedAt: 0, expiry: 0,
});

/** A call's size before its seller is known: its body's JSON with the least its request adds. */
export const leastSizeOf = (json: string, messages: number): CallSize => ({ bytes: Buffer.byteLength(json) + LEAST_REQUEST_BYTES, messages });

/** A call's size with the request it will be sent with, its nonce the longest one: never less than what is sent. */
export function signedSizeOf(least: CallSize, request: Omit<ServiceRequest, 'nonce'>): CallSize {
  return { bytes: least.bytes - LEAST_REQUEST_BYTES + requestBytes({ ...request, nonce: U64_MAX }), messages: least.messages };
}

/** A call's size with its request, when it goes to `route` as a large one; `undefined` when it goes as any other. */
export function largeSizeAt(
  shape: Pick<CallShape, 'serviceId' | 'needs' | 'unitsUnder'>, route: Route, at: { subscriptionId: string; stopAt: number },
): CallSize | undefined {
  const { serviceId, needs, unitsUnder } = shape;
  if (!route.large || !needs.size || !unitsUnder) return undefined;
  const maxUnits = unitsUnder(route.large);
  const size = signedSizeOf(needs.size, {
    subscriptionId: at.subscriptionId, serviceId, seller: route.seller, pricePerUnit: route.pricePerUnit, maxUnits,
    maxValueWei: maxUnits * route.pricePerUnit, issuedAt: at.stopAt, expiry: at.stopAt,
  });
  return isLargeCall(size) ? size : undefined;
}

/** A `serve` message whose body is already JSON: the bytes `encodeMessage` gives of the whole. */
export function serveMessage(request: ServiceRequest, signature: string, json: string): Uint8Array {
  const head = JSON.stringify({ request: requestToWire(request), signature });
  return new TextEncoder().encode(`${head.slice(0, -1)},"body":${json}}`);
}

interface Waiter {
  large: boolean;
  start: () => void;
}

/**
 * The turns of subscriptions' calls at sellers, each `subscription:seller` on its own: any number of calls that are not
 * large at once, or one large call alone, in the order they came.
 */
export class SellerTurns {
  private readonly keys = new Map<string, { calls: number; large: boolean; queue: Waiter[] }>();

  /** The sellers a large call of `subscriptionId` is with, or waits for. */
  withLarge(subscriptionId: string): Set<bigint> {
    const sellers = new Set<bigint>();
    for (const [key, at] of this.keys) {
      if (key.startsWith(`${subscriptionId}:`) && (at.large || at.queue.some((w) => w.large))) sellers.add(BigInt(key.slice(subscriptionId.length + 1)));
    }
    return sellers;
  }

  /** Whether a call gets its turn at once. */
  isFree(key: string, large: boolean): boolean {
    const at = this.keys.get(key);
    return !at || (at.queue.length === 0 && !at.large && (!large || at.calls === 0));
  }

  /** Wait for a turn, or throw `CallerGone` when `signal` aborts first; answers what ends it, once. */
  async enter(key: string, large: boolean, signal?: AbortSignal): Promise<() => void> {
    let at = this.keys.get(key);
    if (!at) this.keys.set(key, at = { calls: 0, large: false, queue: [] });
    if (this.isFree(key, large)) {
      at.calls++;
      at.large = large;
    } else {
      const state = at;
      await new Promise<void>((resolve, reject) => {
        const leave = () => {
          const i = state.queue.indexOf(waiter);
          if (i < 0) return;
          state.queue.splice(i, 1);
          this.next(key);
          reject(new CallerGone());
        };
        const waiter: Waiter = {
          large,
          start: () => {
            signal?.removeEventListener('abort', leave);
            resolve();
          },
        };
        state.queue.push(waiter);
        signal?.addEventListener('abort', leave, { once: true });
        if (signal?.aborted) leave();
      });
    }
    let here = true;
    return () => {
      if (!here) return;
      here = false;
      const now = this.keys.get(key)!;
      now.calls--;
      now.large = false;
      this.next(key);
    };
  }

  /** Start the calls at the head of the queue that may run now; a key with none left is forgotten. */
  private next(key: string): void {
    const at = this.keys.get(key);
    if (!at) return;
    while (at.queue.length > 0 && !at.large && (at.calls === 0 || !at.queue[0]!.large)) {
      const waiter = at.queue.shift()!;
      at.calls++;
      at.large = waiter.large;
      waiter.start();
    }
    if (at.calls === 0 && at.queue.length === 0) this.keys.delete(key);
  }
}

/** A call's route with its turn there, which `leave` ends; or the pick that found none. */
export type SellerTurn = { route: Route; large: boolean; leave: () => void } | Exclude<RoutePick, { route: Route }>;

/**
 * The seller for a call, and its turn there: another seller than those a large call of its subscription is with, if one
 * serves it; else the call waits for its turn, and its route is picked again after.
 */
export async function sellerTurn(
  router: Router, turns: SellerTurns,
  call: { subscriptionId: string; serviceId: string; epoch: number; maxPricePerUnit: bigint; needs: RouteNeeds; signal: AbortSignal | undefined },
  isLarge: (route: Route) => boolean,
): Promise<SellerTurn> {
  const pick = (needs: RouteNeeds) => router.pickFor(call.serviceId, call.epoch, call.maxPricePerUnit, needs);
  for (;;) {
    const not = turns.withLarge(call.subscriptionId);
    let picked = await pick(not.size > 0 ? { ...call.needs, not } : call.needs);
    if (!picked.route && not.size > 0) picked = await pick(call.needs);
    if (!picked.route) return picked;
    const large = isLarge(picked.route);
    const key = `${call.subscriptionId}:${picked.route.seller}`;
    const waits = !turns.isFree(key, large);
    const leave = await turns.enter(key, large, call.signal);
    if (!waits) return { route: picked.route, large, leave };
    // The wait may have been minutes: the seller, its price and its terms are read again.
    try {
      const again = await pick(call.needs);
      if (again.route?.seller === picked.route.seller && isLarge(again.route) === large) return { route: again.route, large, leave };
    } catch (err) {
      leave();
      throw err;
    }
    leave();
  }
}

/** The answer to a call no seller takes, before anything of it is reserved or signed. */
export function noRoute(serviceId: string, needs: RouteNeeds, picked: Exclude<RoutePick, { route: Route }>): Refusal {
  if (picked.reason === 'too_large') {
    // Too many messages alone, and no seller takes more: the body is refused as such.
    return !picked.largest && needs.size && !isLargeCall({ ...needs.size, messages: 1 })
      ? fail(400, 'bad_request', `messages must be a list of 1 to ${CALL_MESSAGES} messages`)
      : tooLarge(picked.largest);
  }
  return picked.reason === 'tools_unsupported'
    ? fail(400, 'tools_unsupported', 'no seller of this service takes tool calls now', { serviceId })
    : fail(503, 'no_seller', 'no seller serves this service now', { serviceId });
}

const sameTerms = (a: LargeTerms, b: LargeTerms) =>
  a.contextTokens === b.contextTokens && a.maxBytes === b.maxBytes && a.maxInputUnits === b.maxInputUnits;

/** Ask the seller of `route` for a place for a large call of `size`; the answer that refuses the call without one. */
export async function askForPlace(
  router: Router, route: Route, sessionKey: ethers.Wallet, domain: MarketplaceDomain, peerId: string,
  call: { subscriptionId: string; serviceId: string; times: EpochTimes }, size: CallSize & { maxUnits: string; askedAt: number },
): Promise<Refusal | undefined> {
  const { subscriptionId, serviceId, times } = call;
  const asked = { subscriptionId, bytes: size.bytes, messages: size.messages, maxUnits: size.maxUnits, askedAt: size.askedAt };
  const signature = signAsk(sessionKey, domain, { ...asked, serviceId, seller: route.seller, peerId });
  const answer = await router.askLarge(route, serviceId, times.epoch, { ...asked, signature });
  if ('terms' in answer) {
    if (sameTerms(answer.terms, route.large!)) return undefined;
    // Other terms than the call was counted by: the next call reads them.
    router.requote(route.seller);
  } else if (answer.why === 'too_large') {
    return tooLarge(route.large);
  } else if (answer.why === 'no_budget') {
    return fail(402, 'soft_ceiling', 'the seller counts less left in the budget than the call could cost', {
      serviceId, fork: { topUp: true, nextEpochAt: times.endsAt },
    });
  } else {
    router.demote(route.seller, NO_PLACE_MS);
  }
  return largeBusy('the seller has no place for a large call now; try again shortly');
}

/** What `work` comes to within `ms`, or `undefined`; it goes on after that. */
export async function within<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work.catch(() => undefined), new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Send a large call and read its answer's bytes, within `timeoutMs` for every try of it. A stream that broke, or an
 * answer the messenger kept only a mark of, is followed by one more try each, once the seller keeps a place again
 * (`again`): it then answers with what it stored, or serves the call it never read whole.
 */
export async function sendLargeCall(
  send: (messageId: string, timeoutMs: number) => Promise<Uint8Array>,
  again: () => Promise<boolean>,
  callId: string,
  timeoutMs: number,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): Promise<Uint8Array> {
  const until = Date.now() + timeoutMs;
  let broke = false;
  let gone = 0;
  for (;;) {
    try {
      const bytes = await send(`${callId}:${gone}`, until - Date.now());
      if (gone > 0 || new TextDecoder().decode(bytes) !== 'RESPONSE_GONE') return bytes;
      gone = 1;
    } catch (err) {
      if (broke) throw err;
      broke = true;
    }
    const askUntil = Math.min(until - LEAST_SEND_MS, Date.now() + ASK_AGAIN_FOR_MS);
    while (!(await again())) {
      if (Date.now() + ASK_AGAIN_MS > askUntil) throw new Error('the seller did not answer');
      await wait(ASK_AGAIN_MS);
    }
  }
}

