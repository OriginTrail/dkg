// SPDX-License-Identifier: Apache-2.0

/**
 * The buyer's router (OT-RFC-27): which seller serves a call, per service.
 *   1. Candidates: the epoch's offers at or under the budget's price cap, from
 *      sellers in the sharding table.
 *   2. Order: demoted sellers last, then pins, the previous seller, price and measured latency.
 *   3. Quotes from the first three, kept five minutes, and only for their own
 *      epoch, each from the peer its offer names, which must answer as the
 *      offer's seller, and kept for that peer alone. A quote that does not read as one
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
import type { PlacesNow } from './places.js';
import type { Pins } from './plan.js';
import { quoteResponseFromWire, type QuoteResponse } from './wire.js';

export const QUOTE_TTL_MS = 5 * 60_000;
export const UNREACHABLE_MS = 10 * 60_000;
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
  | { serves: 'yes'; tools: 'yes' | 'no'; pricePerUnit: bigint; parallelCalls?: number }
  | { serves: 'no' | 'unknown'; tools: Known };

/** A seller the pick did not read: nothing is known of it. */
const UNREAD: Outcome = { serves: 'unknown', tools: 'unknown' };
/** A seller held out for ten minutes after it did not answer: it cannot serve now, and may take tools. */
const COOLING: Outcome = { serves: 'no', tools: 'unknown' };

export interface Route {
  seller: bigint;
  peerId: string;
  pricePerUnit: bigint;
}

/** What a call needs of its seller beyond the service: that it take tool calls. A call to a call service says so (`call`). */
export interface RouteNeeds {
  tools?: boolean;
  /** The service is a call service: its sellers are those of its call offers (offers-call.ts). */
  call?: boolean;
}

/** A pick: a route, or why there is none: no seller serves now, or none of those that do takes tool calls. */
export type RoutePick = { route: Route } | { route: null; reason: 'no_seller' | 'tools_unsupported' };

export interface RouterDeps {
  chain: Pick<MarketplaceChainAdapter, 'getMarketplaceContracts' | 'getIdentityIdForAddress' | 'isShardingTableMember'>;
  /** The offers in the Marketplace Context Graph's Verifiable Memory, their signatures not checked. */
  offers(): Promise<ServiceOffer[]>;
  /** The call services' offers there, their signatures not checked; none when not given. */
  callOffers?(): Promise<CallServiceOffer[]>;
  /** A seller's answer to `quote`, as it came: the router reads it with `quoteResponseFromWire`. */
  quote(peerId: string, services: string[]): Promise<unknown>;
  /**
   * Sellers tried first for a service's calls in an epoch: those the plan in force then pins (`pinnedFromPlan`), or
   * an array of them, the earlier answer. The router reads only the sellers.
   */
  pinned?: (serviceId: string, epoch: number) => Promise<Pins | readonly bigint[]>;
  /** Milliseconds. */
  clock?: () => number;
}

/**
 * What the router has of one seller's quote for one service: the quote kept, and a new one asked for and not here yet,
 * which the picks that need it at once share. When the quote no longer holds, both go: an answer asked for before then
 * goes to the picks that wait for it, and to no other. Each says something of the peer it was asked of alone: once a
 * newer offer names another, that one is asked for its own.
 */
interface Quoted {
  kept?: { peerId: string; at: number; quote: QuoteResponse };
  asking?: { peerId: string; epoch: number; answer: Promise<QuoteResponse | null> };
}

/** Who a quote is asked of, as an offer or a route names them. */
type Quoting = Pick<Route, 'seller' | 'peerId'>;

export class Router {
  /** seller and service => what this node has of the seller's quote for it. */
  private readonly quotes = new Map<string, Quoted>();
  /** The seller each service's calls stay with, and the pins it was chosen under. */
  private readonly sticky = new Map<string, { seller: bigint; pins: readonly bigint[] }>();
  private readonly unreachableUntil = new Map<string, number>();
  private readonly demotedUntil = new Map<string, number>();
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
      o.serviceId === serviceId && o.epoch === epoch && o.pricePerUnit <= maxPricePerUnit && this.failedIn.get(o.seller.toString()) !== epoch);
    for (const o of offers) {
      if ((this.unreachableUntil.get(o.seller.toString()) ?? 0) > now) {
        outcomes.push(COOLING);
        continue;
      }
      if (!(await this.deps.chain.isShardingTableMember(o.seller))) continue;
      // A call with tools does not search a seller whose kept quote says it takes none: that quote is what it knows.
      const kept = needs.tools ? this.keptQuote(o, serviceId, epoch, now) : undefined;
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
      const kept = this.keptQuote(offer, serviceId, epoch, now);
      if (places >= QUOTED_CANDIDATES || (!kept && asked >= QUOTES_PER_PICK)) {
        outcomes.push(UNREAD);
        continue;
      }
      if (!kept) asked += 1;
      const outcome = outcomeOf(kept ?? await this.quoteOf(offer, serviceId, epoch, now), serviceId, epoch, maxPricePerUnit);
      outcomes.push(outcome);
      if (outcome.serves === 'yes' && (!needs.tools || outcome.tools === 'yes')) {
        if (this.sticky.get(serviceId)?.seller !== offer.seller) this.sticky.set(serviceId, { seller: offer.seller, pins: pinned });
        return { route: { seller: offer.seller, peerId: offer.peerId, pricePerUnit: outcome.pricePerUnit } };
      }
      // One that serves but takes no tools uses up no place: a call with tools reads on for one that does.
      if (outcome.serves !== 'yes') places += 1;
    }
    return { route: null, reason: needs.tools && toolsUnsupported(outcomes) ? 'tools_unsupported' : 'no_seller' };
  }

  /**
   * How many calls of one subscription the seller of a route picked a while ago runs at once for the service, as the
   * quote kept from it says now, the one the route came from or a newer one. `'alone'` when that quote does not say: a
   * seller of an earlier release, which runs a subscription's calls one at a time, whatever service they are for.
   * `null` when the route no longer stands: its seller was left out since, or no quote is kept from the route's peer that
   * offers the service at the route's price. None is kept from a seller that was put back, or whose price no longer held.
   */
  placesAt(route: Route, serviceId: string, epoch: number, needs: RouteNeeds = {}): PlacesNow {
    const now = this.clock();
    const seller = route.seller.toString();
    if (this.failedIn.get(seller) === epoch || (this.unreachableUntil.get(seller) ?? 0) > now) return null;
    const quoted = outcomeOf(this.keptQuote(route, serviceId, epoch, now) ?? null, serviceId, epoch, route.pricePerUnit);
    if (quoted.serves !== 'yes' || quoted.pricePerUnit !== route.pricePerUnit || (needs.tools && quoted.tools !== 'yes')) return null;
    return quoted.parallelCalls ?? 'alone';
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

  /** A seller that refused a call for good: behind every other seller for ten minutes, and no longer the one it stays with. */
  demote(seller: bigint): void {
    this.demotedUntil.set(seller.toString(), this.clock() + UNREACHABLE_MS);
    this.forget(seller);
  }

  /** A seller whose receipt failed the checks: left out for the rest of `epoch`. */
  failed(seller: bigint, epoch: number): void {
    this.failedIn.set(seller.toString(), epoch);
    this.forget(seller);
  }

  /** A quote that no longer holds: the next call asks again, also when one asked for before is not here yet. */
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
  lastQuote(seller: bigint, serviceId: string): { available: boolean; at: number } | undefined {
    const kept = this.quotes.get(`${seller}:${serviceId}`)?.kept;
    if (!kept) return undefined;
    return { available: kept.quote.offers.find((o) => o.serviceId === serviceId)?.available ?? false, at: Math.floor(kept.at / 1_000) };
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

  /** The quote of `from` for `serviceId` in `epoch`: the one kept, while it is for that epoch and within its five minutes, or a new one. */
  private quoteOf(from: Quoting, serviceId: string, epoch: number, now: number): Promise<QuoteResponse | null> {
    const kept = this.keptQuote(from, serviceId, epoch, now);
    if (kept) return Promise.resolve(kept);
    const key = `${from.seller}:${serviceId}`;
    const quoted = this.quotes.get(key) ?? {};
    this.quotes.set(key, quoted);
    if (quoted.asking?.peerId === from.peerId && quoted.asking.epoch === epoch) return quoted.asking.answer;
    const asking: NonNullable<Quoted['asking']> = { peerId: from.peerId, epoch, answer: Promise.resolve(null) };
    quoted.asking = asking;
    asking.answer = this.newQuote(from, serviceId, now, () => {
      if (this.quotes.get(key)?.asking !== asking) return undefined;
      delete quoted.asking;
      return quoted;
    });
    return asking.answer;
  }

  /**
   * A new quote, or `null` when none came. `mine` ends the request, and answers where its quote is kept: nowhere when
   * the seller's quotes were dropped since, or one for another epoch or of another peer was asked for. Such a request says
   * nothing of the seller now, so its failing does not leave the seller out either.
   */
  private async newQuote({ seller, peerId }: Quoting, serviceId: string, now: number, mine: () => Quoted | undefined): Promise<QuoteResponse | null> {
    let quote: QuoteResponse;
    try {
      // A quote that does not read as one counts as no answer.
      quote = quoteResponseFromWire(await this.deps.quote(peerId, [serviceId]));
    } catch {
      if (mine()) this.unreachable(seller);
      return null;
    }
    const quoted = mine();
    if (quote.seller !== seller.toString()) return null;
    if (quoted) quoted.kept = { peerId, at: now, quote };
    return quote;
  }

  /** The quote kept from `from` for `serviceId`, while it is for `epoch` and within its five minutes. */
  private keptQuote(from: Quoting, serviceId: string, epoch: number, now: number): QuoteResponse | undefined {
    const kept = this.quotes.get(`${from.seller}:${serviceId}`)?.kept;
    return kept?.peerId === from.peerId && kept.quote.epoch === epoch && now - kept.at < QUOTE_TTL_MS ? kept.quote : undefined;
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
  return { serves: 'yes', tools, pricePerUnit: BigInt(quoted.pricePerUnit), ...(quoted.parallelCalls === undefined ? {} : { parallelCalls: quoted.parallelCalls }) };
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
