// SPDX-License-Identifier: Apache-2.0

/**
 * A seller's side of large calls (large-calls.ts): which services take them, and the places that bound what they hold
 * in memory.
 *   - A place is given to a peer whose question the seller has checked against its subscription (`answer`), one per
 *     peer and one per subscription, each out of the node's room for large calls (`LargeRoom`). One that no call comes
 *     to within `PLACE_MS`, or that is not read whole by the time a call has, is free again, and its subscription
 *     waits `UNUSED_WAIT_MS` for another. Asking again does not keep it longer.
 *   - A stream on `serve-large` may send what its peer's place allows, and `STRANGER_BYTES` without one, so nobody
 *     makes the seller read a large message before the seller knows its subscription. One stream of a place is read at
 *     a time: a new one ends the one before, which the peer has given up on though the seller may not have seen it.
 *     Its bytes must all be in within `READ_MS`.
 *   - A place is held until the streams of its call are done with. So the places count a call that is read, that waits,
 *     and that is with its backend alike. A call's time counts from its first stream.
 *   - A buyer that lost its answer asks again for the same call: it gets the same place while the call runs, and
 *     another for `REPEAT_MS` after, though its budget is used by then. The call sent again gets the stored answer.
 *   - A call is served by the terms its place was given under, whatever the settings say since.
 * A service whose backend counts more input than a call's cap holds has a context set too low: it takes no large calls
 * until the node restarts, and the log says which setting to look at.
 */
import { ethers } from 'ethers';
import type { EpochTimes, MarketplaceChainAdapter, MarketplaceDomain, ServiceBudget } from '@origintrail-official/dkg-chain';
import type { InboundReadGrants } from '@origintrail-official/dkg-core';
import { UpstreamError } from './connector.js';
import { LARGE_CALLS, NODE_LARGE_ROOM, askSigner, largeTermsOf, type LargeRoom } from './large-calls.js';
import type { SubscriptionEntry } from './seller-deps.js';
import { LARGE_CALL_MESSAGES, PEER_LIMITS, type LargeAsk, type LargeTerms, type NotReady } from './wire.js';

/** How long a place waits for its call, and for its next try once one broke off. */
export const PLACE_MS = 30_000;
/** How long a subscription waits after a place it did not use. */
export const UNUSED_WAIT_MS = 5 * 60_000;
/** How long after a call was served its buyer may ask for a place to send it again. */
export const REPEAT_MS = 5 * 60_000;
/** How long a large call's bytes may take to come in. */
export const READ_MS = 60_000;
/** What a stream without a place may send: enough for the message that is then refused. */
export const STRANGER_BYTES = 64 * 1024;
/** A question checked later than this gets no place: its buyer has stopped waiting for the quote, and would not use it. */
export const ANSWER_MS = 8_000;
/** How old, or how far ahead, a question's time may be, in chain seconds. */
export const ASK_AGE_SECONDS = 120;
/** A backend's answers that it is busy, which cost the seller nothing, and how long each next try waits. */
const BACKEND_BUSY: ReadonlySet<number> = new Set([429, 503, 529]);
export const BUSY_WAITS_MS: readonly number[] = [10_000, 20_000, 40_000];
/** The streams of one call at once: the first, and those of a buyer that tries again while it still runs. */
const STREAMS_PER_PLACE = 4;
/** The served calls and the waits kept: the newest this many. */
const KEPT = 1_024;

/** The call a place is for, as its question named it. */
export type LargeCallAsked = Pick<LargeAsk, 'subscriptionId' | 'bytes' | 'messages' | 'maxUnits'> & { serviceId: string; peerId: string; signer: string };

/** A place for one large call. */
export interface LargePlace extends LargeCallAsked {
  readonly terms: LargeTerms;
  /** When its call's first stream opened, in ms by this host's clock. */
  openedAt?: number;
  /** Set once its call was read whole and is being served. */
  taken?: true;
}

/** What the seller reads to check a question from the peer `from`, each as it reads it for a call (seller.ts). */
export interface AskReads {
  from: string;
  chain: Pick<MarketplaceChainAdapter, 'grantEnd' | 'budgetLeft'>;
  domain: MarketplaceDomain | undefined;
  /** The seller's identity. */
  seller: bigint;
  times: EpochTimes | undefined;
  /** Whether the peer's allowance of new reads has one more. */
  mayRead(): boolean;
  entryOf(subscriptionId: string): SubscriptionEntry | undefined;
  isCurrent(entry: SubscriptionEntry): boolean;
  budgetsOf(entry: SubscriptionEntry, serviceId: string): Promise<ServiceBudget[]>;
  /** The value of a budget's receipts not landed. */
  unlanded(subscriptionId: string, budgetIndex: number): bigint;
}

interface HeldPlace extends LargePlace {
  streams: number;
  /** For a call sent again: served already, or being served. Its place is free as its stream ends. */
  repeat: boolean;
  /** Ends the stream being read, if one is. */
  reading?: (reason: Error) => void;
  /** Runs out while no stream of the place is open. */
  unused?: ReturnType<typeof setTimeout>;
  giveBack: () => void;
}

const sameCall = (a: LargeCallAsked, b: LargeCallAsked) =>
  a.peerId === b.peerId && a.signer === b.signer && a.subscriptionId === b.subscriptionId && a.serviceId === b.serviceId
  && a.bytes === b.bytes && a.messages === b.messages && a.maxUnits === b.maxUnits;

export class LargeCalls {
  /** peer => its place. */
  private readonly places = new Map<string, HeldPlace>();
  /** peer => its last call served in a place, and until when it may ask for it again. */
  private readonly served = new Map<string, { call: LargePlace; until: number }>();
  /** subscription => until when it gets no place, after one it did not use. */
  private readonly waits = new Map<string, number>();
  private readonly off = new Set<string>();
  private readonly terms: ReadonlyMap<string, LargeTerms>;

  constructor(
    services: readonly { serviceId: string; contextTokens?: number }[],
    private readonly log?: (message: string) => void,
    private readonly room: LargeRoom = NODE_LARGE_ROOM,
  ) {
    this.terms = new Map(services.flatMap((s) => (s.contextTokens ? [[s.serviceId.toLowerCase(), largeTermsOf(s.contextTokens)] as const] : [])));
  }

  /** Whether any service takes large calls, as its settings say. */
  get enabled(): boolean {
    return this.terms.size > 0;
  }

  /** What a service states of large calls now; `undefined` when it takes none. */
  termsOf(serviceId: string): LargeTerms | undefined {
    return this.off.has(serviceId.toLowerCase()) ? undefined : this.terms.get(serviceId.toLowerCase());
  }

  /**
   * Answer a question before a large call to `serviceId` at `price`: `ready` once a place is kept for it, or why not.
   * What a call would be refused for is checked here, before its buyer signs it: its size, the subscription whose
   * session key signed the question, its grant, and room in its budget for the call's most value. A call sent again
   * has its budget used, and needs none.
   */
  async answer(ask: LargeAsk, serviceId: string, price: bigint, reads: AskReads): Promise<'ready' | NotReady> {
    const { from, chain, domain, times } = reads;
    const since = Date.now();
    const terms = this.termsOf(serviceId);
    if (!terms || !times || !domain) return 'busy';
    if (ask.bytes + PEER_LIMITS.envelopeBytes > terms.maxBytes || ask.messages > LARGE_CALL_MESSAGES) return 'too_large';
    if (Math.abs(ask.askedAt - times.now) > ASK_AGE_SECONDS) return 'busy';
    const signer = askSigner(domain, { ...ask, serviceId, seller: reads.seller, peerId: from }, ask.signature);
    if (!signer) return 'busy';
    const { subscriptionId, bytes, messages, maxUnits } = ask;
    const call = { subscriptionId, bytes, messages, maxUnits, serviceId, peerId: from, signer };
    if (this.isRepeat(call)) return this.give(call, terms) ? 'ready' : 'busy';
    if (!this.mayGive(from, subscriptionId)) return 'busy';
    try {
      const entry = reads.entryOf(subscriptionId);
      const subscription = await entry?.read;
      if (!entry || !subscription || subscription.epoch !== times.epoch || signer !== ethers.getAddress(subscription.sessionKey)) return 'busy';
      if (!reads.mayRead()) return 'busy';
      if (subscription.accountId !== 0n
        && times.now >= await chain.grantEnd(subscription.accountId, subscription.buyer, subscription.grantNonce)) return 'busy';
      const budgets = await reads.budgetsOf(entry, serviceId);
      const index = budgets.findIndex((b) => b.serviceId.toLowerCase() === serviceId);
      if (index < 0 || price > budgets[index]!.maxPricePerUnit) return 'no_budget';
      const left = await chain.budgetLeft(subscriptionId, index) - reads.unlanded(subscriptionId, index);
      if (left < BigInt(maxUnits) * price) return 'no_budget';
      return reads.isCurrent(entry) && Date.now() - since < ANSWER_MS && this.give(call, terms) ? 'ready' : 'busy';
    } catch (err) {
      this.log?.(`[marketplace] a question before a large call could not be checked: ${err instanceof Error ? err.message : String(err)}`);
      return 'busy';
    }
  }

  /** Whether `call` is one its peer already has a place for, or was served in one lately: its next try needs no new budget. */
  isRepeat(call: LargeCallAsked): boolean {
    const own = this.places.get(call.peerId);
    if (own && sameCall(own, call)) return true;
    const served = this.served.get(call.peerId);
    return served !== undefined && served.until > Date.now() && sameCall(served.call, call);
  }

  /** Whether a place could be given to `subscriptionId` at `peerId` now: a look, before the chain is read for it. */
  mayGive(peerId: string, subscriptionId: string): boolean {
    if ((this.waits.get(subscriptionId) ?? 0) > Date.now() || this.places.has(peerId) || this.room.free <= 0) return false;
    for (const other of this.places.values()) if (other.subscriptionId === subscriptionId) return false;
    return true;
  }

  /** Give a place for `call`: the one it has, or a new one out of the node's room; false when there is none. */
  give(call: LargeCallAsked, terms: LargeTerms): boolean {
    const own = this.places.get(call.peerId);
    if (own && sameCall(own, call)) {
      // A call that broke off is waited for again; one that never came is not.
      if (own.streams === 0 && own.openedAt !== undefined && !this.isOver(own)) this.awaitStream(own);
      return true;
    }
    if (!this.mayGive(call.peerId, call.subscriptionId)) return false;
    const giveBack = this.room.take();
    if (!giveBack) return false;
    const before = this.served.get(call.peerId);
    const repeat = before !== undefined && sameCall(before.call, call);
    const place: HeldPlace = { ...call, terms: repeat ? before!.call.terms : terms, streams: 0, repeat, giveBack };
    this.places.set(call.peerId, place);
    this.awaitStream(place);
    return true;
  }

  /** What a stream on `serve-large` may send, as it opens. */
  readonly grants: InboundReadGrants = (peerId, abort) => {
    const place = this.places.get(peerId);
    if (!place || place.streams >= STREAMS_PER_PLACE || (!place.taken && this.isOver(place))) return { maxBytes: STRANGER_BYTES };
    clearTimeout(place.unused);
    place.reading?.(new Error('the peer sends the call again'));
    place.reading = abort;
    place.openedAt ??= Date.now();
    place.streams++;
    const late = setTimeout(() => {
      if (place.reading === abort) abort(new Error('the call took too long to come in'));
    }, READ_MS);
    late.unref?.();
    let open = true;
    return {
      maxBytes: place.bytes + PEER_LIMITS.envelopeBytes,
      release: () => {
        if (!open) return;
        open = false;
        clearTimeout(late);
        if (place.reading === abort) delete place.reading;
        place.streams--;
        if (place.streams > 0) return;
        if (place.taken || place.repeat) this.drop(place);
        else this.awaitStream(place);
      },
    };
  };

  /** The place of a call `peerId` sent, read whole, to be served in once; `undefined` when it has none for it. */
  take(peerId: string, call: { subscriptionId: string; serviceId: string; messages: number }): LargePlace | undefined {
    const place = this.places.get(peerId);
    if (!place || place.openedAt === undefined || place.taken || place.subscriptionId !== call.subscriptionId
      || place.serviceId !== call.serviceId || call.messages > place.messages) return undefined;
    delete place.reading;
    place.taken = true;
    if (!place.repeat) keep(this.served, peerId, { call: place, until: Date.now() + REPEAT_MS });
    return place;
  }

  /**
   * What is left for the backend of the call in `place`, in ms, when its request expires in `expiresInMs`; 0 when that
   * is too little to begin.
   */
  backendMsFor(place: LargePlace, expiresInMs: number): number {
    const answerIn = Math.min(LARGE_CALLS.answeredByMs - (Date.now() - place.openedAt!), expiresInMs - LARGE_CALLS.beforeExpiryMs);
    const left = Math.min(LARGE_CALLS.backendMs, answerIn);
    return left < LARGE_CALLS.leastBackendMs ? 0 : left;
  }

  /**
   * The backend's answer to a call, from `complete`, which is given the call's time limit in ms. A large call its
   * backend is too busy for is tried again after a wait, while enough of the call's time is left: its buyer's budget
   * holds a refused one until the epoch ends.
   */
  async complete<R>(place: LargePlace, expiresInMs: number, complete: (timeoutMs: number) => Promise<R>): Promise<R> {
    const expiresAt = Date.now() + expiresInMs;
    for (let attempt = 0; ; attempt++) {
      try {
        return await complete(this.backendMsFor(place, expiresAt - Date.now()));
      } catch (err) {
        const wait = BUSY_WAITS_MS[attempt];
        const busy = err instanceof UpstreamError && err.status !== undefined && BACKEND_BUSY.has(err.status);
        if (!busy || wait === undefined || this.backendMsFor(place, expiresAt - Date.now() - wait) === 0
          || LARGE_CALLS.answeredByMs - (Date.now() + wait - place.openedAt!) < LARGE_CALLS.leastBackendMs) throw err;
        this.log?.(`[marketplace] the backend is busy (${err.status}); a large call is tried again in ${wait / 1_000} s`);
        await new Promise((resolve) => setTimeout(resolve, wait));
      }
    }
  }

  /** The backend counted more input than the call's cap held: the service takes no more large calls until a restart. */
  tooLong(place: LargePlace, model: string, counted: number): void {
    if (this.off.has(place.serviceId)) return;
    this.off.add(place.serviceId);
    this.log?.(`[marketplace] ${model} takes no large calls until the node restarts: its backend counted ${counted} input tokens, more than a contextTokens of ${place.terms.contextTokens} allows for. Set contextTokens to the context the model really has`);
  }

  /** Free the places no call has come to; for a seller that stops. */
  stop(): void {
    for (const place of this.places.values()) if (place.streams === 0) this.drop(place);
  }

  /** Whether the time of the place's call has run out, counted from its first stream. */
  private isOver(place: HeldPlace): boolean {
    return place.openedAt !== undefined && Date.now() - place.openedAt > LARGE_CALLS.answeredByMs;
  }

  /** Keep `place` for its call's next stream, for `PLACE_MS`; then its subscription waits. */
  private awaitStream(place: HeldPlace): void {
    clearTimeout(place.unused);
    place.unused = setTimeout(() => {
      this.drop(place);
      if (!place.repeat) keep(this.waits, place.subscriptionId, Date.now() + UNUSED_WAIT_MS);
    }, PLACE_MS);
    place.unused.unref?.();
  }

  private drop(place: HeldPlace): void {
    clearTimeout(place.unused);
    if (this.places.get(place.peerId) === place) this.places.delete(place.peerId);
    place.giveBack();
  }
}

/** Set `key`, the newest, and drop the oldest past `KEPT`. */
function keep<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  if (map.size > KEPT) map.delete(map.keys().next().value!);
}
