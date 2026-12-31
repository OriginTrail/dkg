// SPDX-License-Identifier: Apache-2.0

/**
 * A seller's side of large calls (large-calls.ts): which services take them, and the places that bound what they hold
 * in memory.
 *   - A place is given to a peer whose question the seller has checked against its subscription (`answer`), one per
 *     peer and one per subscription, each out of the node's room for large calls (`LargeRoom`). One that no call comes
 *     to within `PLACE_MS`, or that is not read whole by the time a call has, is free again, and its subscription
 *     waits `UNUSED_WAIT_MS` for another. A call that broke off is waited for longer, `LARGE_CALLS.brokenOffMs`: its
 *     buyer has signed it, and asks for the place again once its line is back. The subscription waits, too, after a
 *     call that was not its own: one refused before its signature and its subscription were found right.
 *   - A stream on `serve-large` may send what its peer's place allows, and `STRANGER_BYTES` without one, so nobody
 *     makes the seller read a large message before the seller knows its subscription. One stream of a place is read at
 *     a time: a new one ends the one before, which the peer has given up on though the seller may not have seen it.
 *     Its bytes must all be in within `READ_MS`.
 *   - A place is held until the streams of its call are done with. So the places count a call that is read, that waits,
 *     and that is with its backend alike. A call's time counts from its first stream.
 *   - A question that names no call is for a new one, whatever its numbers: while its peer or its subscription has a
 *     place, a call that runs included, the answer is `busy`.
 *   - A buyer that lost its answer names its call by the request's digest. It gets the place it has, until another
 *     call has taken it. Once the call is served or was tried, it gets a new one without a look at the budget, which
 *     the call has used: sent again, it gets the stored answer. Any other digest is asked for as a new call is.
 *   - A place belongs to the digest its question named, or else to the one that came to it first, and to no other.
 *   - A call is served by the terms its place was given under, whatever the settings say since.
 * A service whose backend counts more input than its stated context and margin has that context set too low: it takes
 * no large calls until the node restarts, and the log says which setting to look at.
 */
import { ethers } from 'ethers';
import type { EpochTimes, MarketplaceChainAdapter, MarketplaceDomain, ServiceBudget } from '@origintrail-official/dkg-chain';
import type { InboundReadGrants } from '@origintrail-official/dkg-core';
import { UpstreamError } from './connector.js';
import { LARGE_CALLS, NODE_LARGE_ROOM, askSigner, largeTermsOf, type LargeRoom } from './large-calls.js';
import type { SubscriptionEntry } from './seller-deps.js';
import { LARGE_CALL_MESSAGES, PEER_LIMITS, type LargeAsk, type LargeTerms, type NotReady } from './wire.js';

/** How long a place waits for its call's first stream. */
export const PLACE_MS = 30_000;
/** How long a subscription waits after a place it did not use. */
export const UNUSED_WAIT_MS = 5 * 60_000;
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
/** The waits kept: the newest this many. */
const KEPT = 1_024;

/** The call a place is for, as its question named it. */
export type LargeCallAsked = Pick<LargeAsk, 'subscriptionId' | 'bytes' | 'messages' | 'maxUnits' | 'call'> & { serviceId: string; peerId: string; signer: string };

/** A place for one large call. */
export interface LargePlace extends LargeCallAsked {
  readonly terms: LargeTerms;
  /** The digest of the request it belongs to: as its question named it, or once a call has taken it. */
  call?: string;
  /** When its call's first stream opened, in ms by this host's clock. */
  openedAt?: number;
  /** Set once its call was read whole and is being served. */
  taken?: true;
  /** Set once that call was found to be its subscription's own, or got its stored answer. */
  used?: true;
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
  /** Whether the seller keeps the answer or the refusal of the call `digest` of `subscriptionId`, as it gave it to this peer. */
  isKept(digest: string, subscriptionId: string): boolean;
}

interface HeldPlace extends LargePlace {
  streams: number;
  /** Its call was asked for again while it ran, and has not come since: the place outlives the first stream. */
  again?: boolean;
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
   * session key signed the question, its grant, and room in its budget for the call's most value. A call the peer's
   * place is for, or whose answer is kept, is asked for by its digest and needs no more of the budget.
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
    const call = { subscriptionId, bytes, messages, maxUnits, serviceId, peerId: from, signer, ...(ask.call ? { call: ask.call } : {}) };
    if (this.giveAgain(call)) return 'ready';
    if (!this.mayGive(from, subscriptionId)) return 'busy';
    try {
      const entry = reads.entryOf(subscriptionId);
      const subscription = await entry?.read;
      if (!entry || !subscription || subscription.epoch !== times.epoch || signer !== ethers.getAddress(subscription.sessionKey)) return 'busy';
      if (ask.call && reads.isKept(ask.call, subscriptionId)) return this.give(call, terms) ? 'ready' : 'busy';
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

  /**
   * Give a call signed already the place its peer has for it: one no other call has taken or was named for. The place
   * is that call's from then on. False when there is none, and for a question that names no call.
   */
  giveAgain(call: LargeCallAsked): boolean {
    const own = this.places.get(call.peerId);
    if (!call.call || !own || !sameCall(own, call) || (own.call ?? call.call) !== call.call) return false;
    own.call = call.call;
    if (own.taken) own.again = true;
    // A call that broke off is waited for again; one that never came is not.
    if (own.streams === 0 && own.openedAt !== undefined && !this.isOver(own)) this.awaitStream(own);
    return true;
  }

  /** Whether a place could be given to `subscriptionId` at `peerId` now: a look, before the chain is read for it. */
  mayGive(peerId: string, subscriptionId: string): boolean {
    if ((this.waits.get(subscriptionId) ?? 0) > Date.now() || this.places.has(peerId) || this.room.free <= 0) return false;
    for (const other of this.places.values()) if (other.subscriptionId === subscriptionId) return false;
    return true;
  }

  /** Give a new place for `call` out of the node's room; false when there is none. */
  give(call: LargeCallAsked, terms: LargeTerms): boolean {
    if (!this.mayGive(call.peerId, call.subscriptionId)) return false;
    const giveBack = this.room.take();
    if (!giveBack) return false;
    const place: HeldPlace = { ...call, terms, streams: 0, giveBack };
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
    place.again = false;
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
        if (place.taken && !place.again) this.drop(place);
        else this.awaitStream(place);
      },
    };
  };

  /** The place of a call `peerId` sent, read whole, to be served in once; `undefined` when it has none for that digest. */
  take(peerId: string, call: { digest: string; subscriptionId: string; serviceId: string; messages: number }): LargePlace | undefined {
    const place = this.places.get(peerId);
    if (!place || place.openedAt === undefined || place.taken || (place.call ?? call.digest) !== call.digest
      || place.subscriptionId !== call.subscriptionId || place.serviceId !== call.serviceId || call.messages > place.messages) return undefined;
    delete place.reading;
    place.call = call.digest;
    place.taken = true;
    return place;
  }

  /** The call `digest` of `peerId` gets its stored answer: the place it was given for that is used. */
  answered(peerId: string, digest: string): void {
    const place = this.places.get(peerId);
    if (place?.call === digest) place.taken = place.used = true;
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
   * holds a refused one until a later call under its nonce lands, or the epoch ends.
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

  /**
   * The backend counted more input than the call's cap held. Past the most its context allows, the service takes no
   * more large calls until a restart; up to that, the call alone was too small for what its backend adds.
   */
  tooLong(place: LargePlace, model: string, counted: number): void {
    if (counted <= place.terms.maxInputUnits || this.off.has(place.serviceId)) return;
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

  /** Keep `place` for its call's next stream, longer once one has come; then its subscription waits. */
  private awaitStream(place: HeldPlace): void {
    clearTimeout(place.unused);
    place.unused = setTimeout(() => this.drop(place), place.openedAt === undefined ? PLACE_MS : LARGE_CALLS.brokenOffMs);
    place.unused.unref?.();
  }

  /** Free `place`; one that was not used has its subscription wait for another. */
  private drop(place: HeldPlace): void {
    clearTimeout(place.unused);
    if (!place.used || place.again) keep(this.waits, place.subscriptionId, Date.now() + UNUSED_WAIT_MS);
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
