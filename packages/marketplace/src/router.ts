// SPDX-License-Identifier: Apache-2.0

/**
 * The buyer's router (OT-RFC-27): which seller serves a call, per service.
 *   1. Candidates: the epoch's offers at or under the budget's price cap, from
 *      sellers in the sharding table.
 *   2. Order: demoted sellers last, then pins, the previous seller, price and measured latency.
 *   3. Quotes from the first three, kept five minutes, and only for their own
 *      epoch, each from the peer its offer names, which must answer as the
 *      offer's seller. A quote that does not read as one
 *      (`quoteResponseFromWire`) counts as no answer.
 *   A call with tools goes only to a seller whose quote says it takes tool
 *   calls for the service. A pick knows of each seller whether it can serve
 *   now and whether it takes tools, each yes, no or not known (`Outcome`):
 *   a seller whose kept quote says it takes none is known so and not searched;
 *   one that answers that it serves but takes none uses up no place of the
 *   three; and the pick asks at most `QUOTES_PER_PICK` new quotes. With no
 *   route, it says none takes tools (`tools_unsupported`) only when a seller
 *   serves but takes none and every seller is known to take none; a seller it
 *   did not read, or one that cannot serve now but may take them (unreachable,
 *   now or in the ten minutes after, or saying it takes them), makes it a pick
 *   with no route for now (`no_seller`).
 *   A large call (large-calls.ts) goes only to a seller whose quote says it
 *   takes its size. One that serves but takes less uses up no place either,
 *   and when none that serves takes it, the pick says so (`too_large`) with
 *   the most any of them takes.
 *   4. Among equally preferred sellers it stays with the one that answered,
 *      keeping nonces together. It moves on when a seller is unreachable, for ten minutes, or
 *      returns a receipt that fails the buyer's checks, for the rest of the epoch.
 *      A seller that refuses a call for good (a refusal not to retry) goes to
 *      the back of the order for ten minutes: tried only when no other can serve.
 *      It stays only with a seller it chose under the pins of the call's epoch:
 *      once those change, from a plan in force at once or from the first epoch
 *      of a plan saved for later, the new pins order the next pick (`staysWith`).
 *
 * Every offer the buyer reads comes through `offersOf`, from the Marketplace
 * Context Graph's Verifiable Memory, which keeps only those the chain says an
 * operational wallet of their seller signed: the wallet's identity is
 * `IdentityStorage.getIdentityId`, the read the settlement makes of a batch's
 * sender. The chain's answer for a wallet is kept five minutes; a read that
 * fails keeps nothing, and its offers are left out until the chain answers.
 * Of a seller's offers for one service it keeps the newest of those, by
 * `signedAt`, and only then reads what that one says of each epoch: none once
 * it is withdrawn or past its last epoch, so an older copy never brings an
 * offer back.
 */
import type { MarketplaceChainAdapter, MarketplaceDomain } from '@origintrail-official/dkg-chain';
import { offerIn, serviceOfferSignerOf, type Offer, type ServiceOffer } from './offers.js';
import { callOfferIn, callServiceOfferSignerOf, type CallOffer, type CallServiceOffer } from './offers-call.js';
import type { Pins } from './plan.js';
import { takesSize, type CallSize } from './large-calls.js';
import { quoteResponseFromWire, type LargeAsk, type LargeTerms, type NotReady, type QuoteResponse } from './wire.js';

export const QUOTE_TTL_MS = 5 * 60_000;
export const UNREACHABLE_MS = 10 * 60_000;
/** How long a listing of models waits for sellers to say what they take. */
export const LISTING_WAIT_MS = 1_000;
/**
 * How long a seller that refused a call to a call service, to retry, is left out: it could not run it then (its
 * sandbox full, a call or a write failing), and its calls are short.
 */
export const CALL_RETRY_MS = 30_000;
/** How long the chain's answer of which identity a wallet signs for is kept. */
export const SIGNER_TTL_MS = 5 * 60_000;
const QUOTED_CANDIDATES = 3;
/**
 * The most new quotes one pick asks for; kept quotes it reads for nothing. A call with tools reads on past sellers that
 * serve but take none, which use up none of the `QUOTED_CANDIDATES` places, up to this many.
 */
export const QUOTES_PER_PICK = 12;

/** Whether something is so of a seller, as far as a pick knows. */
type Known = 'yes' | 'no' | 'unknown';

/**
 * What a pick knows of one seller: whether it can serve the call now, and whether it takes tools. One that serves has
 * a quote, which says its price and whether it takes tools; of one that does not, or one not read, only what is known
 * of its tools matters, for why there is no route.
 */
type Outcome =
  | { serves: 'yes'; tools: 'yes' | 'no'; pricePerUnit: bigint; large: LargeTerms | undefined }
  | { serves: 'no' | 'unknown'; tools: Known };

/** A seller the pick did not read: nothing is known of it. */
const UNREAD: Outcome = { serves: 'unknown', tools: 'unknown' };
/** A seller held out for ten minutes after it did not answer: it cannot serve now, and may take tools. */
const COOLING: Outcome = { serves: 'no', tools: 'unknown' };

export interface Route {
  seller: bigint;
  peerId: string;
  pricePerUnit: bigint;
  /** What the seller states of large calls, if it takes them. */
  large?: LargeTerms;
}

/** What a call needs of its seller beyond the service: that it take tool calls, and its size. A call to a call service says so (`call`). */
export interface RouteNeeds {
  tools?: boolean;
  /** The service is a call service: its sellers are those of its call offers (offers-call.ts). */
  call?: boolean;
  /** The call's size; one that is not large fits every seller. */
  size?: CallSize;
  /** The gateway sends no large calls: what sellers state of them does not count. */
  noLarge?: boolean;
  /** Sellers not to pick now. */
  not?: ReadonlySet<bigint>;
}

/**
 * A pick: a route, or why there is none: no seller serves now, or none of those that do takes tool calls, or the call's
 * size, with the terms of the one that takes the most, if any takes large calls.
 */
export type RoutePick =
  | { route: Route }
  | { route: null; reason: 'no_seller' | 'tools_unsupported' }
  | { route: null; reason: 'too_large'; largest: LargeTerms | undefined };

export interface RouterDeps {
  chain: Pick<MarketplaceChainAdapter, 'getMarketplaceContracts' | 'getIdentityIdForAddress' | 'isShardingTableMember'>;
  /** The offers in the Marketplace Context Graph's Verifiable Memory, their signatures not checked. */
  offers(): Promise<ServiceOffer[]>;
  /** The call services' offers there, their signatures not checked; none when not given. */
  callOffers?(): Promise<CallServiceOffer[]>;
  /**
   * A seller's answer to `quote`, as it came: the router reads it with `quoteResponseFromWire`. `large` is the question
   * before a large call to its one service.
   */
  quote(peerId: string, services: string[], large?: LargeAsk): Promise<unknown>;
  /**
   * Sellers tried first for a service's calls in an epoch: those the plan in force then pins (`pinnedFromPlan`), or
   * an array of them, the earlier answer. The router reads only the sellers.
   */
  pinned?: (serviceId: string, epoch: number) => Promise<Pins | readonly bigint[]>;
  /** Milliseconds. */
  clock?: () => number;
}

export class Router {
  private readonly quotes = new Map<string, { at: number; quote: QuoteResponse }>();
  /** The seller each service's calls stay with, and the pins it was chosen under. */
  private readonly sticky = new Map<string, { seller: bigint; pins: readonly bigint[] }>();
  private readonly unreachableUntil = new Map<string, number>();
  private readonly demotedUntil = new Map<string, number>();
  /** seller => until when no listing asks it, since it did not answer the last one in time. */
  private readonly unheardUntil = new Map<string, number>();
  private readonly failedIn = new Map<string, number>();
  private readonly latency = new Map<string, number>();
  /** wallet => the identity the chain says it signs for, and when that was read. */
  private readonly signers = new Map<string, { identityId: bigint; at: number }>();
  private readonly clock: () => number;

  constructor(private readonly deps: RouterDeps) {
    this.clock = deps.clock ?? Date.now;
  }

  /** The seller for a call to `serviceId` in `epoch`, under `maxPricePerUnit`; `null` when none can serve it. */
  async pick(serviceId: string, epoch: number, maxPricePerUnit: bigint, needs: RouteNeeds = {}): Promise<Route | null> {
    return (await this.pickFor(serviceId, epoch, maxPricePerUnit, needs)).route;
  }

  /**
   * As `pick`, with why there is no route when there is none. Each seller's `Outcome` is what the pick learned of
   * it: from a kept quote, a new one, or nothing; the route is the first, in order, that serves and takes the call,
   * and the reason for none comes from all of them.
   */
  async pickFor(serviceId: string, epoch: number, maxPricePerUnit: bigint, needs: RouteNeeds = {}): Promise<RoutePick> {
    const now = this.clock();
    const pins = pinsOf(await this.deps.pinned?.(serviceId, epoch));
    const pinned = pins.sellers;
    const stays = this.staysWith(serviceId, pins);
    const outcomes: Outcome[] = [];
    const searched: Array<Offer | CallOffer> = [];
    const all = needs.call ? await this.callOffersOf([epoch]) : await this.offersOf([epoch]);
    const offers = all.filter((o) =>
      o.serviceId === serviceId && o.epoch === epoch && o.pricePerUnit <= maxPricePerUnit && this.failedIn.get(o.seller.toString()) !== epoch
      && !needs.not?.has(o.seller));
    for (const o of offers) {
      if ((this.unreachableUntil.get(o.seller.toString()) ?? 0) > now) {
        outcomes.push(COOLING);
        continue;
      }
      if (!(await this.deps.chain.isShardingTableMember(o.seller))) continue;
      // A call with tools does not search a seller whose kept quote says it takes none: that quote is what it knows.
      const kept = needs.tools ? this.keptQuote(o.seller, serviceId, epoch, now) : undefined;
      const known = kept && outcomeOf(kept, serviceId, epoch, maxPricePerUnit);
      if (known && known.tools !== 'yes') outcomes.push(known);
      else searched.push(o);
    }
    const rank = (o: Offer | CallOffer) => [
      (this.demotedUntil.get(o.seller.toString()) ?? 0) > now ? 1 : 0,
      pinned.includes(o.seller) ? 0 : 1,
      o.seller === stays ? 0 : 1,
    ];
    searched.sort((a, b) => {
      const [ra, rb] = [rank(a), rank(b)];
      for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i]! - rb[i]!;
      if (a.pricePerUnit !== b.pricePerUnit) return a.pricePerUnit < b.pricePerUnit ? -1 : 1;
      return (this.latency.get(a.seller.toString()) ?? Infinity) - (this.latency.get(b.seller.toString()) ?? Infinity);
    });
    // `places`: sellers read that could not serve, of the three; `asked`: new quotes, of `QUOTES_PER_PICK`.
    let places = 0;
    let asked = 0;
    for (const offer of searched) {
      const kept = this.keptQuote(offer.seller, serviceId, epoch, now);
      if (places >= QUOTED_CANDIDATES || (!kept && asked >= QUOTES_PER_PICK)) {
        outcomes.push(UNREAD);
        continue;
      }
      if (!kept) asked += 1;
      const outcome = outcomeOf(kept ?? await this.quoteOf(offer.seller, offer.peerId, serviceId, epoch, now), serviceId, epoch, maxPricePerUnit);
      outcomes.push(outcome);
      const fits = outcome.serves === 'yes' && (!needs.size || takesSize(needs.noLarge ? undefined : outcome.large, needs.size));
      if (outcome.serves === 'yes' && fits && (!needs.tools || outcome.tools === 'yes')) {
        if (this.sticky.get(serviceId)?.seller !== offer.seller) this.sticky.set(serviceId, { seller: offer.seller, pins: pinned });
        return { route: { seller: offer.seller, peerId: offer.peerId, pricePerUnit: outcome.pricePerUnit, ...(outcome.large && !needs.noLarge ? { large: outcome.large } : {}) } };
      }
      // One that serves but takes no tools, or not the call's size, uses up no place: the call reads on for one that does.
      if (outcome.serves !== 'yes') places += 1;
    }
    if (needs.tools && toolsUnsupported(outcomes)) return { route: null, reason: 'tools_unsupported' };
    // A seller that serves the call but for its size: a smaller one goes through now.
    const small = outcomes.flatMap((o) => (o.serves === 'yes' && (!needs.tools || o.tools === 'yes') ? [o.large] : []));
    if (small.length === 0) return { route: null, reason: 'no_seller' };
    return { route: null, reason: 'too_large', largest: needs.noLarge ? undefined : small.reduce((most, t) => (t && (!most || t.maxBytes > most.maxBytes) ? t : most), undefined) };
  }

  /**
   * Ask the seller of `route` whether it takes a large call to `serviceId` now, at the route's price: the terms it keeps
   * a place under, or why not. No answer, or one without a word on it, as from a node that does not know the question,
   * is not ready.
   */
  async askLarge(route: Route, serviceId: string, epoch: number, ask: LargeAsk): Promise<{ terms: LargeTerms } | { why: NotReady }> {
    try {
      const quote = quoteResponseFromWire(await this.deps.quote(route.peerId, [serviceId], ask));
      const offer = quote.offers.find((o) => o.serviceId === serviceId);
      if (quote.seller !== route.seller.toString() || quote.epoch !== epoch || !offer?.available || !offer.large
        || BigInt(offer.pricePerUnit) !== route.pricePerUnit) {
        this.requote(route.seller);
        return { why: 'busy' };
      }
      const { ready, why, ...terms } = offer.large;
      return ready ? { terms } : { why: why ?? 'busy' };
    } catch {
      return { why: 'busy' };
    }
  }

  /**
   * What the sellers of `serviceId` in `epoch` say of large calls: the terms of the one that takes the most, if any.
   * A listing's look, for no call: it waits `LISTING_WAIT_MS` at most. A quote that comes later is kept for the next
   * one, and a seller not heard in time is asked by none for five minutes. For calls nothing changes.
   */
  async largestOf(serviceId: string, epoch: number, maxPricePerUnit: bigint): Promise<LargeTerms | undefined> {
    const now = this.clock();
    const until = Date.now() + LISTING_WAIT_MS;
    const offers = ((await within(LISTING_WAIT_MS, this.offersOf([epoch]))) ?? []).filter((o) => {
      const left = Math.max(this.unreachableUntil.get(o.seller.toString()) ?? 0, this.unheardUntil.get(o.seller.toString()) ?? 0);
      return o.serviceId === serviceId && o.pricePerUnit <= maxPricePerUnit && (left <= now || this.keptQuote(o.seller, serviceId, epoch, now));
    });
    const quotes = await Promise.all(offers.slice(0, QUOTED_CANDIDATES).map(async (o) => {
      const quote = await within(until - Date.now(), this.quoteOf(o.seller, o.peerId, serviceId, epoch, now, true));
      if (!quote) this.unheardUntil.set(o.seller.toString(), now + QUOTE_TTL_MS);
      return quote;
    }));
    return quotes.map((q) => q?.offers.find((o) => o.serviceId === serviceId)?.large)
      .reduce<LargeTerms | undefined>((most, t) => (t && (!most || t.maxBytes > most.maxBytes) ? t : most), undefined);
  }

  /**
   * A seller that did not answer, or refused a call to retry: left out for `ms`, ten minutes unless said, and never
   * for less than it already is.
   */
  unreachable(seller: bigint, ms = UNREACHABLE_MS): void {
    const key = seller.toString();
    this.unreachableUntil.set(key, Math.max(this.unreachableUntil.get(key) ?? 0, this.clock() + ms));
    this.forget(seller);
  }

  /**
   * A seller that refused a call for good: behind every other seller for ten minutes, and no longer the one it stays
   * with. One that has no place for a large call now is, for `ms`.
   */
  demote(seller: bigint, ms = UNREACHABLE_MS): void {
    const key = seller.toString();
    this.demotedUntil.set(key, Math.max(this.demotedUntil.get(key) ?? 0, this.clock() + ms));
    this.forget(seller);
  }

  /** A seller whose receipt failed the checks: left out for the rest of `epoch`. */
  failed(seller: bigint, epoch: number): void {
    this.failedIn.set(seller.toString(), epoch);
    this.forget(seller);
  }

  /** A quote that no longer holds: the next call asks again. */
  requote(seller: bigint): void {
    for (const key of this.quotes.keys()) if (key.startsWith(`${seller}:`)) this.quotes.delete(key);
  }

  /**
   * What the offers an operational wallet of their seller signed, as the chain says now, say of `epochs`: per
   * seller and service, the newest such offer, for each of those epochs it prices. Newest first, a tie broken by
   * the signature, the first that holds is kept, so an offer someone else signed never hides the seller's own.
   */
  async offersOf(epochs: number[]): Promise<Offer[]> {
    return this.signedOffers(await this.deps.offers(), serviceOfferSignerOf, offerIn, epochs);
  }

  /** As `offersOf`, for call services' offers. */
  async callOffersOf(epochs: number[]): Promise<CallOffer[]> {
    return this.signedOffers((await this.deps.callOffers?.()) ?? [], callServiceOfferSignerOf, callOfferIn, epochs);
  }

  /** `offersOf` for one kind of offer: its signer, and what it says of an epoch, as that kind reads them. */
  private async signedOffers<O extends { seller: bigint; serviceId: string; signedAt: number; signature: string }, E>(
    offers: readonly O[],
    signerOf: (domain: MarketplaceDomain, offer: O) => string | null,
    inEpoch: (offer: O, epoch: number) => E | null,
    epochs: number[],
  ): Promise<E[]> {
    const { requestDomain } = await this.deps.chain.getMarketplaceContracts();
    const now = this.clock();
    for (const [wallet, read] of this.signers) if (now - read.at >= SIGNER_TTL_MS) this.signers.delete(wallet);
    const kept = new Map<string, O>();
    for (const offer of [...offers].sort((a, b) => b.signedAt - a.signedAt || b.signature.localeCompare(a.signature))) {
      const key = `${offer.seller}:${offer.serviceId}`;
      if (kept.has(key)) continue;
      const signer = signerOf(requestDomain, offer);
      if (signer && (await this.identityOf(signer, now)) === offer.seller) kept.set(key, offer);
    }
    return [...kept.values()].flatMap((offer) => epochs.map((epoch) => inEpoch(offer, epoch)).filter((o): o is E => o !== null));
  }

  /** What the last quote from `seller` said of `serviceId`, and when it came, in seconds; `undefined` while none has. */
  lastQuote(seller: bigint, serviceId: string): { available: boolean; at: number; large?: LargeTerms } | undefined {
    const kept = this.quotes.get(`${seller}:${serviceId}`);
    if (!kept) return undefined;
    const offer = kept.quote.offers.find((o) => o.serviceId === serviceId);
    return { available: offer?.available ?? false, at: Math.floor(kept.at / 1_000), ...(offer?.large ? { large: offer.large } : {}) };
  }

  /** This node's measured time for a call to `seller`, in milliseconds; `null` before its first call. */
  latencyOf(seller: bigint): number | null {
    return this.latency.get(seller.toString()) ?? null;
  }

  /** How long a call to the seller took, in milliseconds. */
  measured(seller: bigint, ms: number): void {
    const before = this.latency.get(seller.toString());
    this.latency.set(seller.toString(), before === undefined ? ms : (before * 3 + ms) / 4);
  }

  /** The seller's quote for `serviceId` in `epoch`: the one kept, while it is for that epoch and within its five minutes, or a new one. */
  private async quoteOf(seller: bigint, peerId: string, serviceId: string, epoch: number, now: number, look = false): Promise<QuoteResponse | null> {
    const key = `${seller}:${serviceId}`;
    const kept = this.keptQuote(seller, serviceId, epoch, now);
    if (kept) return kept;
    try {
      // A quote that does not read as one counts as no answer.
      const quote = quoteResponseFromWire(await this.deps.quote(peerId, [serviceId]));
      if (quote.seller !== seller.toString()) return null;
      this.quotes.set(key, { at: now, quote });
      this.unheardUntil.delete(seller.toString());
      return quote;
    } catch {
      // A look leaves nobody out: it is for no call.
      if (!look) this.unreachable(seller);
      return null;
    }
  }

  /** The quote kept from `seller` for `serviceId`, while it is for `epoch` and within its five minutes. */
  private keptQuote(seller: bigint, serviceId: string, epoch: number, now: number): QuoteResponse | undefined {
    const kept = this.quotes.get(`${seller}:${serviceId}`);
    return kept && kept.quote.epoch === epoch && now - kept.at < QUOTE_TTL_MS ? kept.quote : undefined;
  }

  private forget(seller: bigint): void {
    this.requote(seller);
    for (const [service, kept] of this.sticky) if (kept.seller === seller) this.sticky.delete(service);
  }

  /**
   * The seller `serviceId`'s calls stay with under `pins`: the one kept, while it was chosen under the same sellers.
   * Once the pins change, whichever plan changed them, none, and the pins order the pick.
   */
  private staysWith(serviceId: string, pins: Pins): bigint | undefined {
    const kept = this.sticky.get(serviceId);
    if (kept === undefined || sameSellers(kept.pins, pins.sellers)) return kept?.seller;
    this.sticky.delete(serviceId);
    return undefined;
  }

  /** The identity `wallet` is an operational wallet of (0 for none), kept from the last read; `undefined` while the chain cannot say. */
  private async identityOf(wallet: string, now: number): Promise<bigint | undefined> {
    const kept = this.signers.get(wallet);
    if (kept) return kept.identityId;
    try {
      const identityId = await this.deps.chain.getIdentityIdForAddress(wallet);
      this.signers.set(wallet, { identityId, at: now });
      return identityId;
    } catch {
      return undefined;
    }
  }
}

/** What `work` comes to within `ms`, or `undefined`; it goes on after that. */
async function within<T>(ms: number, work: Promise<T>): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work.catch(() => undefined), new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * What a quote says of a seller for a call: it serves when it is for the epoch and offers the service, available, at
 * or under the price cap; it takes tools when its offer says so. No quote, or one for another epoch, says nothing of
 * its tools.
 */
function outcomeOf(quote: QuoteResponse | null, serviceId: string, epoch: number, maxPricePerUnit: bigint): Outcome {
  if (!quote || quote.epoch !== epoch) return { serves: 'no', tools: 'unknown' };
  const quoted = quote.offers.find((q) => q.serviceId === serviceId);
  const tools: Known = quoted?.tools === true ? 'yes' : 'no';
  if (!quoted?.available || BigInt(quoted.pricePerUnit) > maxPricePerUnit) return { serves: 'no', tools };
  return { serves: 'yes', tools, pricePerUnit: BigInt(quoted.pricePerUnit), large: quoted.large };
}

/** Whether no seller takes tools, for certain: one serves without them, and every seller is known to take none. */
function toolsUnsupported(outcomes: readonly Outcome[]): boolean {
  return outcomes.some((o) => o.serves === 'yes') && outcomes.every((o) => o.tools === 'no');
}

/** `pinned`'s answer as pins: none without one, and an array, the earlier answer, as the sellers alone. */
function pinsOf(answer: Pins | readonly bigint[] | undefined): Pins {
  const given = answer ?? { sellers: [] };
  return 'sellers' in given ? given : { sellers: given };
}

/** Whether `a` and `b` hold the same sellers. */
function sameSellers(a: readonly bigint[], b: readonly bigint[]): boolean {
  const held = new Set(a);
  return new Set(b).size === held.size && b.every((seller) => held.has(seller));
}
