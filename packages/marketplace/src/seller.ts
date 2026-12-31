// SPDX-License-Identifier: Apache-2.0

/**
 * The seller (OT-RFC-27): a Core Node that serves its services to any buyer
 * whose subscription funds them, signs a receipt for each call, and lands the
 * receipts on chain (landing.ts).
 *
 * - **The gate.** It serves only while it is a Core Node: it has a profile and
 *   a place in the sharding table, which takes the minimum stake. Read at every
 *   tick; until the first tick it serves nothing. A tick whose reads of it fail
 *   keeps what the last one read.
 * - **Prices.** A service's price per unit, in wei, is set per epoch. The
 *   current epoch's is frozen the first time it is used and kept on disk. The
 *   next epoch's can be set ahead of it, until that epoch starts. A set price
 *   stands until changed unless it is explicitly for one epoch.
 * - **Offers.** Each service's offer is a Knowledge Asset in the Marketplace
 *   Context Graph's Verifiable Memory, kept by the offer job (offer-job.ts):
 *   it names the node's peer id, and the receipts' operational wallet signs
 *   it. The job runs at every tick, beside the landing and never inside it.
 * - **Each call** is checked, cheapest check first, then
 *   served by the service's backend. Until its signature is known to be the
 *   subscription's, a call reads nothing from chain but that subscription:
 *   the chain's time is the last tick's, moved on by this host's clock, and
 *   the request's signer is recovered before the subscription is read. A
 *   subscription is kept until settlement disagrees or the epoch ends. A missing id is kept
 *   as missing for a while; a peer may start only so many reads of
 *   subscriptions not kept, and only so many run at once. A subscription's
 *   budgets are read once its signature checks, and again on invalidation or when they fund
 *   no budget for the call's service. The call is then cut to the units the
 *   request allows, and
 *   its receipt signed by an operational wallet. A call with tools is taken
 *   only by a service that takes tool calls (`tools`, said in its quotes);
 *   its tools go to the backend, and the tools the model called come back in
 *   the result, which the receipt commits to with its text. An answer cut short
 *   is its text alone: a tool call cut short is no call. The answer says,
 *   unsigned, how its units split between prompt and completion tokens. The
 *   call, its result and its receipt are in the ledger before the answer goes
 *   back; if that write fails, the answer is an error and no result. A repeat
 *   of a call already served
 *   gets the stored answer, but only from the peer it was served to: once its
 *   receipt lands, the request and its signature are public. Calls on one
 *   subscription run one at a time, so a nonce is claimed once and a budget's
 *   check counts every call before it.
 * - **No backend work it is not paid for.** A request is taken only while its
 *   backend's longest answer, and the receipt after it, still come before the
 *   request expires, checked again after any wait for the calls before it; a
 *   receipt is never signed past the expiry, which the chain would refuse. A
 *   unit cap the input could use up is refused before the backend runs, and
 *   the backend is asked for no more output than the cap pays for. A call
 *   whose backend ran but gave nothing to sign is not run again.
 * - **A backend that refuses a call.** An answer about the call itself (400,
 *   404, 413, 415 or 422) is refused as `BadRequest`, which a buyer does not
 *   retry: it tries other sellers first for a while, and still routes this
 *   seller's other services. Any other failure (no answer in time, or 401,
 *   403, 408, 409, 429 or 5xx, about the seller's key, quota or load) is
 *   `UpstreamError`, to retry. When the backend refuses a call with tools as
 *   made (400 or 422) and has shown nothing of tools since the node started,
 *   it is checked with minimal calls with tools of the seller's own, which no
 *   buyer's content is in: the model's own choice of tools, then the function
 *   named (seller-backend.ts). Both refused as made, the service takes no tool
 *   calls until the node restarts, and its quotes stop saying it takes them;
 *   either served, the refusal was that call's own, and the service keeps its
 *   tools. The refused call waits for that a few seconds at most, and never
 *   past its backend's time limit, which the buyer's wait for it outlasts.
 * - **Large calls.** A service whose settings name its model's context takes
 *   calls past `serve`'s size, in places given before they are signed
 *   (seller-large.ts), with a time limit of their own.
 * - **The end of the epoch.** Within `stopServingSeconds` of it, new calls are
 *   refused: their receipts could not land in time.
 * - **The job.** Ticks every `tickSeconds` from the epoch's start, and once
 *   more `finalLandingSeconds` before its end: the gate, then the offer jobs
 *   and a read of the call services' definitions, which the next tick never
 *   waits for, beside landing, each on its own. A tick that fails as a whole
 *   is tried again soon, and never past the final tick.
 */
import { ethers } from 'ethers';
import {
  QUERY_INFERENCE_RECEIPT_TYPES,
  SERVICE_CLASS_QUERY,
  hashServiceRequest,
  recoverSigner,
  type EpochTimes,
  type MarketplaceChainAdapter,
  type MarketplaceDomain,
  type QueryInferenceReceipt,
  type ServiceBudget,
  type ServiceRequest,
  type Subscription,
} from '@origintrail-official/dkg-chain';
import { UpstreamError } from './connector.js';
import { KeyedLock } from './journal.js';
import { SellerPrices } from './seller-prices.js';
import { DEFAULT_LANDING, Lander, nextLandingAt, secondsToNextTick, secondsToRetry, type LandingReport, type LandingSettings } from './landing.js';
import { callInputsOf, type CallInputs } from './calls.js';
import { SellerLedger, type ServedCall } from './ledger.js';
import { MODEL_OFFERS, OfferJob, type Listing } from './offer-job.js';
import { CALL_OFFERS, type CallServiceOffer, type OfferedCall } from './offers-call.js';
import { ServiceBackend } from './seller-backend.js';
import { inputUnitsUnder } from './large-calls.js';
import type { SellerDeps, SellerService, SubscriptionEntry } from './seller-deps.js';
import { LargeCalls, type AskReads, type LargePlace } from './seller-large.js';
import { CallServices, type CallServeAnswer, type SellerCallService } from './seller-call.js';
import { answerOf, minBig, resultOf } from './seller-results.js';
import {
  CALL_MESSAGES,
  LARGE_CALL_MESSAGES,
  PEER_LIMITS,
  WireError,
  callBodyFromWire,
  inferenceBodyFromWire,
  quoteRequestFromWire,
  receiptToWire,
  refusal,
  requestFromWire,
  requestToWire,
  resultCommitmentOf,
  serveEnvelopeFromWire,
  usesTools,
  type InferenceBody,
  type QuoteResponse,
  type ServeRefusal,
  type ServeResponse,
  type ServeResult,
} from './wire.js';

/** New calls stop this long before an epoch ends. */
export const DEFAULT_STOP_SERVING_SECONDS = 180;
/** The longest a service's backend takes to answer, when its settings name no time limit. */
export const DEFAULT_BACKEND_TIMEOUT_MS = 60_000;
/**
 * The longest time limit a model's backend may have: ten seconds inside the buyer gateway's wait for an answer
 * (`PEER_LIMITS.serveTimeoutMs`). A slower answer reaches a buyer that has stopped waiting, which still pays for it.
 * A call service's is `MAX_CALL_TIMEOUT_MS` (seller-call.ts).
 */
export const MAX_BACKEND_TIMEOUT_MS = PEER_LIMITS.serveTimeoutMs - 10_000;
/** What a call needs after its backend answers, before its request expires: the chain's time, the receipt signed and stored. */
const RECEIPT_SECONDS = 5;
/** Calls whose backend ran but gave nothing to sign, kept so a repeat does not run it again: the newest this many. */
const FAILED_CALLS_KEPT = 10_000;
/** Subscriptions kept from chain reads, found or missing, and their budgets: the most recently read this many. */
const SUBSCRIPTIONS_KEPT = 4_096;
/** A subscription id read and found missing is taken as missing for this long, in ms. */
const SUBSCRIPTION_MISSING_MS = 30_000;
/** Reads of subscriptions not kept: each peer may start this many at once, and one more each `NEW_READ_EVERY_MS`. */
const NEW_READS_PER_PEER = 32;
const NEW_READ_EVERY_MS = 1_000;
/** Reads of subscriptions not kept that may run at once, whichever peers asked. */
const NEW_READS_AT_ONCE = 8;
/** Peers whose allowance of reads is kept: the most recently seen this many. */
const PEERS_KEPT = 4_096;
/**
 * A backend's statuses about the call itself, not the seller's key, quota or load: the same call would be refused
 * again, so it is refused as `BadRequest`, not to retry. Any other failure is `UpstreamError`, to retry.
 */
const CALL_REFUSED: ReadonlySet<number> = new Set([400, 404, 413, 415, 422]);

export type { SellerDeps, SellerService } from './seller-deps.js';

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** A seller's answer to `serve`: a model's call served, a call service's, or a refusal. */
export type SellerResponse = ServeResponse | CallServeAnswer;

export class Seller {
  readonly services: ReadonlyMap<string, SellerService>;
  /** Its call services, their definitions as pinned, and their calls' runs. */
  readonly calls: CallServices;
  readonly ledger: SellerLedger;
  readonly lander: Lander;
  /** The offer job, when the seller has somewhere to publish its offers. */
  readonly offers: OfferJob | undefined;
  /** The call services' offer job, when it has somewhere to publish and was given its call services. */
  readonly callOffers: OfferJob<OfferedCall, CallServiceOffer> | undefined;
  /** What the last tick's landing did. */
  lastLanding: LandingReport | undefined;
  readonly landing: LandingSettings;
  /** Which services take large calls, and the places they are served in. */
  readonly large: LargeCalls;
  private readonly lock = new KeyedLock();
  private readonly prices: SellerPrices;
  private identityId = 0n;
  private open = false;
  private domain: MarketplaceDomain | undefined;
  /** service id => its backend: whether the last call answered and when, and what it has shown of tools. */
  readonly backends: ReadonlyMap<string, ServiceBackend>;
  /** The chain's time as the last tick read it, and when, by this host's clock. */
  private lastTimes: { times: EpochTimes; at: number } | undefined;
  /** request digest => the refusal of a call whose backend ran but gave nothing to sign, oldest first. */
  private readonly failed = new Map<string, { refused: ServeRefusal; peerId?: string; subscriptionId?: string }>();
  private readonly subscriptions = new Map<string, SubscriptionEntry>();
  /** peer => the reads of subscriptions not kept it may still start, and when that was counted. */
  private readonly newReads = new Map<string, { left: number; at: number }>();
  private newReadsRunning = 0;
  /** The chain's time being read again for a call, if it is. */
  private timesRead: Promise<void> | undefined;
  private running = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ticking: Promise<void> | undefined;
  /** The last tick's read of the call services' definitions and the call offers' poke after it, which `stop` waits for. */
  private read: Promise<void> = Promise.resolve();

  constructor(private readonly deps: SellerDeps) {
    this.services = new Map(deps.services.map((service) => {
      const serviceId = service.serviceId.toLowerCase();
      return [serviceId, serviceId === service.serviceId ? service : { ...service, serviceId }];
    }));
    this.backends = new Map(deps.services.map((s) => [
      s.serviceId.toLowerCase(),
      new ServiceBackend(s.connector, { model: s.model, takesTools: s.tools === true, timeoutMs: s.backendTimeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS }, deps.log),
    ]));
    this.landing = deps.landing ?? DEFAULT_LANDING;
    this.large = new LargeCalls(deps.services, deps.log, deps.largeRoom);
    this.ledger = new SellerLedger(deps.dir, deps.log);
    this.lander = new Lander({
      chain: deps.chain, ledger: this.ledger, settings: this.landing, ...(deps.log ? { log: deps.log } : {}),
      invalidateSubscription: id => this.subscriptions.delete(id.toLowerCase()),
    });
    this.calls = new CallServices({
      chain: deps.chain, ledger: this.ledger, signer: deps.signer, services: deps.calls ?? [],
      failedOnce: (digest, refused) => this.failedOnce(digest, refused), ...(deps.log ? { log: deps.log } : {}),
    });
    const job = {
      chain: deps.chain, dir: deps.dir, signer: deps.signer, peerId: deps.peerId, tickSeconds: deps.tickSeconds, ...(deps.log ? { log: deps.log } : {}),
    };
    const gate = () => ({ identityId: this.identityId, open: this.open, domain: this.domain });
    this.prices = new SellerPrices(deps.dir, async () => (await deps.chain.getEpochTimes()).epoch, deps.log);
    const prices = (serviceId: string, epoch: number) => this.prices.pair(this.serviceOf(serviceId), epoch);
    this.offers = deps.offers && new OfferJob({
      ...job, assets: deps.offers, kind: MODEL_OFFERS, seller: { gate, services: () => [...this.services.values()], prices },
    });
    this.callOffers = deps.offers && deps.calls && new OfferJob<OfferedCall, CallServiceOffer>({
      ...job, assets: deps.offers, kind: CALL_OFFERS, seller: { gate, services: () => this.calls.offered(), prices },
    });
  }

  /** The identity it serves as, and whether it serves now. */
  get gate(): { identityId: bigint; open: boolean } {
    return { identityId: this.identityId, open: this.open };
  }

  get chain(): MarketplaceChainAdapter {
    return this.deps.chain;
  }

  /** The node's operational wallets. */
  get wallets(): readonly string[] {
    return this.deps.wallets ?? [this.deps.signer];
  }

  /** Whether a service's backend answered its last call: `up` until one fails. */
  backendOf(serviceId: string): 'up' | 'down' {
    return this.backends.get(serviceId.toLowerCase())?.state ?? 'up';
  }

  /** When the next landing is due, in chain seconds. */
  nextLandingAt(times: EpochTimes): number {
    return nextLandingAt(times, this.landing, this.deps.tickSeconds);
  }

  /** Land now, due or not: what the tick did. */
  async landNow(): Promise<LandingReport> {
    this.lander.landNow();
    this.lastLanding = await this.lander.tick(this.open);
    return this.lastLanding;
  }

  /** A service's current frozen price and where its next price comes from. */
  async pricesOf(serviceId: string) {
    const service = this.serviceOf(serviceId);
    return this.prices.pair(service, (await this.deps.chain.getEpochTimes()).epoch);
  }

  /** Schedule a price without changing the current epoch, and publish it now, whatever its offer's last run waits for. */
  async setNextPrice(serviceId: string, price: bigint, standing = true): Promise<void> {
    await this.prices.setNext(this.serviceOf(serviceId), price, standing);
    this.offersOf(serviceId)?.publishNow(serviceId);
  }

  /** Read the ledger, the offers published and both price files before serving. */
  async load(): Promise<void> {
    await this.ledger.load();
    await this.offers?.load();
    await this.callOffers?.load();
    await this.calls.refresh();
    await this.prices.load([...this.services.values(), ...this.calls.services.values()], this.calls.unresolvedOperations());
  }

  /** The gate, then landing, beside the offer jobs and the call services' definitions read. Returns the seconds to the next tick. */
  tick(): Promise<number> {
    return this.landingTick().then(({ seconds, read }) => read.then(() => seconds));
  }

  /** A tick that ends once it has landed: its `read` of the definitions, and the call offers' poke after it, go on. */
  private async landingTick(): Promise<{ seconds: number; read: Promise<void> }> {
    const started = Date.now();
    await this.readGate();
    const times = await this.deps.chain.getEpochTimes();
    this.lastTimes = { times, at: Date.now() };
    this.forgetSubscriptionsBefore(times.epoch);
    // Landing never waits for a definition read (each within its service's time), nor for a publish (ACKs, a transaction).
    const read = (this.read = this.calls.refreshing(() => this.callOffers?.poke()));
    this.offers?.poke();
    this.lastLanding = await this.lander.tick(this.open).catch((err: unknown) => {
      this.deps.log?.(`[marketplace] landing failed: ${messageOf(err)}`);
      return undefined;
    });
    const took = Math.floor((Date.now() - started) / 1_000);
    return { seconds: Math.max(1, secondsToNextTick(times, this.deps.tickSeconds, this.landing.finalLandingSeconds) - took), read };
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    const run = (): void => {
      this.ticking = this.landingTick().then(({ seconds }) => seconds)
        .catch((err: unknown) => {
          const elapsed = this.lastTimes ? Math.floor((Date.now() - this.lastTimes.at) / 1_000) : 0;
          const seconds = secondsToRetry(this.lastTimes?.times, elapsed, this.deps.tickSeconds, this.landing.finalLandingSeconds);
          this.deps.log?.(`[marketplace] seller tick failed, tried again in ${seconds} s: ${messageOf(err)}`);
          return seconds;
        })
        .then((seconds) => {
          this.ticking = undefined;
          if (!this.running) return;
          this.timer = setTimeout(run, seconds * 1_000);
          this.timer.unref?.();
        });
    };
    run();
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    await this.ticking;
    this.calls.stop();
    this.large.stop();
    await this.read;
    await this.offers?.stop();
    await this.callOffers?.stop();
  }

  /** Start both offer jobs' runs now, their backoffs dropped: once the Marketplace Context Graph admits the node. */
  pokeOffers(): void {
    this.offers?.poke(true);
    this.callOffers?.poke(true);
  }

  /** The gate: this node's identity and its place in the sharding table. Reads that fail keep the last ones' answer. */
  private async readGate(): Promise<void> {
    const chain = this.deps.chain;
    try {
      const identityId = await chain.getIdentityId();
      const open = identityId > 0n && await chain.isShardingTableMember(identityId);
      const domain = (await chain.getMarketplaceContracts()).requestDomain;
      const previous = this.domain;
      this.domain = domain;
      if (previous && (previous.chainId !== domain.chainId || previous.name !== domain.name
        || previous.version !== domain.version || previous.verifyingContract.toLowerCase() !== domain.verifyingContract.toLowerCase())) {
        // Old subscription lookups may still be in flight. Their entry
        // identity checks prevent a late answer from restoring the cache.
        this.subscriptions.clear();
        const outstanding = [...this.ledger.inState('served'), ...this.ledger.inState('sent')];
        const value = outstanding.reduce((sum, call) => sum + BigInt(call.receipt.valueWei), 0n);
        this.deps.log?.(`[marketplace] signing domain changed from ${previous.verifyingContract} to ${domain.verifyingContract}. ${outstanding.length} outstanding receipts worth ${value} wei may no longer settle. Already submitted batches still require confirmation.`);
      }
      this.identityId = identityId;
      this.open = open;
    } catch (err) {
      this.deps.log?.(`[marketplace] the Core Node gate was not read; it stays ${this.open ? 'open' : 'closed'}: ${messageOf(err)}`);
    }
  }

  // -------------------------------------------------------------- quote

  /** Answer a `quote` from the peer `from`; a question before a large call is answered with its service's offer. */
  async quote(raw: unknown, from = ''): Promise<QuoteResponse> {
    const { services, large: ask } = quoteRequestFromWire(raw);
    // The chain's time from the last tick: a quote reads nothing from chain, and before the first tick offers nothing.
    const times = this.timesNow();
    if (!times) return { seller: this.identityId.toString(), epoch: 0, offers: [] };
    const available = this.open && times.endsAt - times.now > this.deps.stopServingSeconds;
    const offers = [];
    for (const id of services) {
      const s = this.services.get(id);
      const c = this.calls.definitionOf(id) ? this.calls.services.get(id) : undefined;
      if (c) offers.push({ serviceId: c.serviceId, pricePerUnit: (await this.prices.at(c, times.epoch)).toString(), available, capacity: c.capacity });
      if (!s) continue;
      const price = await this.prices.at(s, times.epoch);
      const serves = available && this.offers?.states.serves(id) !== false;
      const large = this.large.termsOf(id);
      const why = large && ask && services.length === 1 ? (serves ? await this.large.answer(ask, id, price, this.asker(from)) : 'busy') : undefined;
      offers.push({
        serviceId: s.serviceId, pricePerUnit: price.toString(), available: serves, capacity: s.capacity,
        ...(this.backendFor(s).takesTools ? { tools: true as const } : {}),
        ...(large ? { large: { ...large, ...(why === undefined ? {} : why === 'ready' ? { ready: true } : { ready: false, why }) } } : {}),
      });
    }
    return { seller: this.identityId.toString(), epoch: times.epoch, offers };
  }

  /** What the seller reads to check a question before a large call from the peer `from` (`LargeCalls.answer`). */
  private asker(from: string): AskReads {
    return {
      from, chain: this.deps.chain, domain: this.domain, seller: this.identityId, times: this.timesNow(),
      mayRead: () => this.startNewRead(from, Date.now()),
      entryOf: (id) => this.subscriptionEntry(id, from),
      isCurrent: (entry) => this.isCurrent(entry),
      budgetsOf: (entry, serviceId) => this.budgetsOf(entry, serviceId),
      unlanded: (id, index) => this.ledger.unlanded(id, index),
      isKept: (digest, id) => [this.ledger.served(digest), this.failed.get(digest)].some((c) => c?.peerId === from && c.subscriptionId === id),
    };
  }

  // -------------------------------------------------------------- serve

  /**
   * Answer a `serve` message from the peer `from`, as its connection
   * authenticated it: the result and its receipt, or a refusal. Never throws.
   * One that came on `serve-large` (`large`) is served in its peer's place.
   */
  async serve(raw: unknown, from: string, large = false): Promise<SellerResponse> {
    try {
      return await this.checkAndServe(raw, from, large);
    } catch (err) {
      this.deps.log?.(`[marketplace] a call could not be served: ${messageOf(err)}`);
      return refusal('Unavailable');
    }
  }

  private async checkAndServe(raw: unknown, from: string, large: boolean): Promise<SellerResponse> {
    const startedAt = Date.now();
    let call: { request: ServiceRequest; signature: string; body: InferenceBody | { inputs: unknown } };
    try {
      // The body as its service's kind reads it: a call service's inputs, or a model's messages.
      const envelope = serveEnvelopeFromWire(raw);
      const body = this.calls.takesInputs(envelope.request.serviceId) ? callBodyFromWire(envelope.body)
        : inferenceBodyFromWire(envelope.body, large ? LARGE_CALL_MESSAGES : CALL_MESSAGES);
      call = { ...envelope, body };
    } catch (err) {
      return refusal('BadRequest', err instanceof WireError ? err.message : undefined);
    }
    if (!this.open || !this.domain) return refusal('NotServing');
    // The request as this seller would have been named in it: a request for another seller recovers to another key.
    const request: ServiceRequest = { ...call.request, seller: this.identityId };
    // Bind the entire call to its request. A tick may replace the gate
    // while the backend is running, including before the receipt is signed.
    const domain = this.domain;
    const requestDigest = hashServiceRequest(domain, request);
    const repeat = this.repeatOf(domain, request, requestDigest, call.signature, from, call.body, startedAt);
    if (repeat) {
      if (large) this.large.answered(from, requestDigest);
      return repeat;
    }
    const place = large ? this.large.take(from, {
      digest: requestDigest, subscriptionId: request.subscriptionId, serviceId: request.serviceId, messages: (call.body as InferenceBody).messages?.length ?? 0,
    }) : undefined;
    if (large && !place) return refusal('Unavailable');

    const chain = this.deps.chain;
    // The chain's time from the last tick and this host's clock: until its signature is known to be the
    // subscription's, a call reads nothing from chain but its subscription, kept once read, and the chain's time
    // again when the call was issued after the time this seller has.
    const times = await this.timesFor(request.issuedAt, from);
    if (!times) return refusal('NotServing');
    if (this.offers?.states.serves(request.serviceId) === false) return refusal('UnknownService', 'the seller has paused or withdrawn this service');
    const readAt = Date.now();
    // 1. Not too near the epoch's end, at this epoch's price.
    if (times.endsAt - times.now <= this.deps.stopServingSeconds) return refusal('EpochEnding');
    const model = this.services.get(request.serviceId);
    const callService = this.calls.services.get(request.serviceId);
    const definition = callService && this.calls.definitionOf(request.serviceId);
    const service = model ?? (definition ? callService : undefined);
    if (!service) return refusal('UnknownService');
    let inputs: CallInputs | undefined;
    if (definition) {
      try {
        inputs = callInputsOf(definition, (call.body as { inputs: unknown }).inputs);
      } catch (err) {
        return refusal('BadRequest', err instanceof WireError ? err.message : undefined);
      }
    } else if (!this.backendFor(model!).takesTools && usesTools(call.body as InferenceBody)) {
      // A buyer sends a call with tools only to a seller whose quote says it takes them.
      return refusal('BadRequest', 'this service takes no tool calls');
    }
    if (request.pricePerUnit !== await this.prices.at(service, times.epoch)) return refusal('WrongPrice');
    // 2. A signature with a low s, from some key: the subscription's session key is checked once it is read.
    const signer = recoverSigner(requestDigest, call.signature);
    if (!signer) return refusal('BadSignature');
    // 3. Not issued in the future, and not expiring before the backend's longest answer and the receipt after it.
    if (request.issuedAt > times.now) return refusal('NotYetValid');
    if (this.expiresTooSoon(service, request, times.now, place)) return refusal('Expired');
    // 4. A subscription of this epoch, whose session key signed the call, and that funds the service under its price cap.
    const entry = this.subscriptionEntry(request.subscriptionId, from);
    if (!entry) return refusal('Unavailable');
    const subscription = await entry.read;
    if (!this.isCurrent(entry)) return refusal('Unavailable');
    if (!subscription) return refusal('SubscriptionNotFound');
    if (subscription.epoch !== times.epoch) return refusal('NotCurrentEpoch');
    if (signer !== ethers.getAddress(subscription.sessionKey)) return refusal('BadSignature');
    if (request.issuedAt < subscription.startsAt) return refusal('NotYetValid');
    const budgets = await this.budgetsOf(entry, request.serviceId);
    if (!this.isCurrent(entry)) return refusal('Unavailable');
    const budgetIndex = budgets.findIndex((b) => b.serviceId.toLowerCase() === request.serviceId && (!definition || b.serviceClass === SERVICE_CLASS_QUERY));
    if (budgetIndex < 0) return refusal('ServiceNotFunded', definition ? 'no query-class budget of the subscription funds this call service' : undefined);
    if (request.pricePerUnit > budgets[budgetIndex]!.maxPricePerUnit) return refusal('PriceOverCap');
    // 5. For an account's subscription, issued while the grant it was funded under lasts.
    if (subscription.accountId !== 0n) {
      const end = await chain.grantEnd(subscription.accountId, subscription.buyer, subscription.grantNonce);
      if (request.issuedAt >= end) return refusal('GrantEnded');
    }
    // From here the place served its purpose: the call is its subscription's own.
    if (place) place.used = true;
    // One call at a time per subscription: its nonces are one set, whatever the budget.
    return this.lock.run(request.subscriptionId, async () => {
      // A repeat that came while the call it repeats was served gets its answer too.
      const repeated = this.repeatOf(domain, request, requestDigest, call.signature, from, call.body, startedAt);
      if (repeated) return repeated;
      // 6. A nonce new to the ledger. 7. Budget left, less this seller's receipts not landed, covers the call.
      if (this.ledger.nonceUsed(request.subscriptionId, request.nonce.toString())) return refusal('NonceUsed');
      const left = await chain.budgetLeft(request.subscriptionId, budgetIndex);
      // A call may have waited for its turn across a landing disagreement.
      if (!this.isCurrent(entry)) return refusal('Unavailable');
      if (left - this.ledger.unlanded(request.subscriptionId, budgetIndex) < request.maxValueWei) return refusal('BudgetExhausted');
      // 4 again, by the time the calls before it took, on this host's clock.
      const inTime = () => !this.expiresTooSoon(service, request, times.now + Math.ceil((Date.now() - readAt) / 1_000), place);
      if (!inTime()) return refusal('Expired');
      // 8. Units for an answer: a call service's call is one unit; a model's, more than the most its input could take.
      const unitCap = minBig(request.maxUnits, request.maxValueWei / request.pricePerUnit);
      if (definition) {
        if (unitCap < 1n) return refusal('UnitsTooFew');
        const at = { requestDigest, signature: call.signature, budgetIndex, buyer: subscription.buyer, epoch: times.epoch, from, startedAt, inTime };
        return this.calls.serve(callService!, definition, request, inputs!, at, domain);
      }
      const room = unitCap - inputUnitsUnder(call.body as InferenceBody, place?.terms);
      if (room <= 0n) return refusal('UnitsTooFew');
      return this.run(model!, request, call as { signature: string; body: InferenceBody }, { domain, requestDigest, budgetIndex, buyer: subscription.buyer, epoch: times.epoch, unitCap, room, from, place });
    });
  }

  /**
   * Serve the call, cut to what it allows, sign its receipt and store it all before answering. A call whose backend
   * ran but gave nothing to sign is kept as failed, so a repeat of it does not run the backend again.
   */
  private async run(
    service: SellerService,
    request: ServiceRequest,
    call: { signature: string; body: InferenceBody },
    at: { domain: MarketplaceDomain; requestDigest: string; budgetIndex: number; buyer: string; epoch: number; unitCap: bigint; room: bigint; from: string; place: LargePlace | undefined },
  ): Promise<ServeResponse> {
    const { requestDigest, unitCap } = at;
    const failedOnce = (refused: ServeRefusal) => this.failedOnce(requestDigest, refused, { peerId: at.from, subscriptionId: request.subscriptionId });
    const minimum = service.connector.minOutputTokens ?? 1;
    if (call.body.max_tokens < minimum) return refusal('BadRequest', `this service needs at least ${minimum} output tokens`);
    if (at.room < BigInt(minimum)) return refusal('UnitsTooFew');
    const expiresInMs = (request.expiry - (this.timesNow()?.now ?? request.expiry)) * 1_000;
    if (at.place && this.large.backendMsFor(at.place, expiresInMs) === 0) return refusal('Expired');
    let completion;
    try {
      const { max_tokens: maxTokens, ...body } = call.body;
      // A call with tools refused as made may first wait, within its time limit, for the check of the backend's tools.
      // No more output than the cap pays for once the input takes the most it could. A large call has its own time.
      const asked = { ...body, maxTokens: Number(minBig(BigInt(maxTokens), at.room)) };
      const backend = this.backendFor(service);
      completion = at.place
        ? await this.large.complete(at.place, expiresInMs, (timeoutMs) => backend.complete(asked, request.subscriptionId, timeoutMs))
        : await backend.complete(asked, request.subscriptionId);
    } catch (err) {
      // The backend's detail (a missing key's variable, an address, its own words) stays in the log.
      this.deps.log?.(`[marketplace] the backend of ${service.model} failed: ${err instanceof UpstreamError ? err.message : String(err)}`);
      const { status, tooLong } = err instanceof UpstreamError ? err : { status: undefined, tooLong: false };
      // No answer, or one about the seller's key, quota or load: the call may be served later.
      if (status === undefined || !CALL_REFUSED.has(status)) return failedOnce(refusal('UpstreamError'));
      return failedOnce({ ...refusal('BadRequest', `the service's backend refused the call (${status})`), ...(tooLong ? { tooLong } : {}) });
    }
    try {
      const input = BigInt(completion.promptTokens);
      if (input >= unitCap) {
        if (at.place) this.large.tooLong(at.place, service.model, completion.promptTokens);
        return failedOnce(refusal('UnitsTooFew'));
      }
      // The chain's own time for the receipt, read once the backend has served a call its subscription signed.
      const completedAt = Math.max((await this.deps.chain.getEpochTimes()).now, request.issuedAt);
      // The chain refuses a receipt completed after its request's expiry: no receipt, and no answer.
      if (completedAt > request.expiry) return failedOnce(refusal('Expired'));
      const output = minBig(BigInt(completion.completionTokens), unitCap - input);
      const result = resultOf(completion, Number(output));
      const units = input + output;
      const receipt: QueryInferenceReceipt = {
        requestDigest,
        resultCommitment: resultCommitmentOf(result),
        units,
        valueWei: units * request.pricePerUnit,
        completedAt,
      };
      const receiptSignature = await this.deps.chain.signTypedDataAs(this.deps.signer, at.domain, QUERY_INFERENCE_RECEIPT_TYPES, { ...receipt });
      const served: ServedCall & { result: ServeResult } = {
        requestDigest,
        subscriptionId: request.subscriptionId,
        buyer: at.buyer,
        budgetIndex: at.budgetIndex,
        epoch: at.epoch,
        request: requestToWire(request),
        signature: call.signature,
        receipt: receiptToWire(receipt),
        receiptSignature,
        result,
        usage: { promptTokens: Number(input), completionTokens: Number(output) },
        peerId: at.from,
      };
      await this.ledger.recordServed(served);
      return answerOf(served);
    } catch (err) {
      this.deps.log?.(`[marketplace] a call could not be served: ${messageOf(err)}`);
      return failedOnce(refusal('Unavailable'));
    }
  }

  /**
   * A call served or tried before: the stored answer, only for the peer it was served to, since the request and its
   * signature are public once its receipt lands; the stored refusal of one whose backend ran but gave nothing to
   * sign. `undefined` for a call new to the seller.
   */
  private repeatOf(
    domain: MarketplaceDomain, request: ServiceRequest, requestDigest: string,
    signature: string, from: string, body: unknown, startedAt: number,
  ): SellerResponse | Promise<SellerResponse> | undefined {
    let served = this.ledger.served(requestDigest);
    if (!served) {
      // Rotation changes the digest of a byte-for-byte retry. Compare the
      // complete signed fields under ONE domain, then require the original
      // signature and peer. Never validate a new call against an old domain.
      const prior = this.ledger.servedByNonce(request.subscriptionId, request.nonce.toString());
      if (prior?.signature === signature && hashServiceRequest(domain, requestFromWire(prior.request)) === requestDigest) {
        served = prior;
      }
    }
    if (served) {
      if (served.signature !== signature) return refusal('BadSignature');
      if (served.peerId !== from) return refusal('NonceUsed');
      // A call service's call: its answer kept, or the call run once more (seller-call.ts).
      if (served.call) return this.calls.repeat(served, body as { inputs: unknown }, this.timesNow()?.now, startedAt);
      return answerOf(served as ServedCall & { result: ServeResult });
    }
    return this.failed.get(requestDigest)?.refused;
  }

  /** The chain's time now: the last tick's read, moved on by this host's clock since. `undefined` before the first tick. */
  private timesNow(): EpochTimes | undefined {
    if (!this.lastTimes) return undefined;
    const { times, at } = this.lastTimes;
    return { ...times, now: times.now + Math.max(0, Math.floor((Date.now() - at) / 1_000)) };
  }

  /**
   * The chain's time for a call issued at `issuedAt`: `timesNow()`, unless the call was issued after it, as when the
   * chain's head moved on faster than this host's clock or the epoch turned before this seller's tick. Then the
   * chain's time is read again, one read at a time, as one of `from`'s new reads; with none left, `timesNow()`.
   */
  private async timesFor(issuedAt: number, from: string): Promise<EpochTimes | undefined> {
    const times = this.timesNow();
    if (!times || issuedAt <= times.now) return times;
    if (!this.timesRead) {
      if (!this.startNewRead(from, Date.now())) return times;
      this.timesRead = (async () => {
        this.newReadsRunning++;
        try {
          const read = await this.deps.chain.getEpochTimes();
          this.lastTimes = { times: read, at: Date.now() };
          this.forgetSubscriptionsBefore(read.epoch);
        } finally {
          this.newReadsRunning--;
          this.timesRead = undefined;
        }
      })();
    }
    await this.timesRead;
    return this.timesNow();
  }

  private isCurrent(entry: SubscriptionEntry): boolean {
    return this.subscriptions.get(entry.id) === entry;
  }

  /** Share even an unfinished read. Only a fresh one consumes the peer and global allowances. */
  private subscriptionEntry(subscriptionId: string, from: string): SubscriptionEntry | undefined {
    const id = subscriptionId.toLowerCase();
    const now = Date.now();
    const kept = this.subscriptions.get(id);
    if (kept && (!kept.expiry || 'epoch' in kept.expiry || kept.expiry.missingUntil > now)) return kept;
    if (!this.startNewRead(from, now)) return undefined;
    this.newReadsRunning++;
    // Install the entry before calling an adapter that might throw synchronously.
    const entry: SubscriptionEntry = { id, read: Promise.resolve().then(() => this.loadSubscription(entry)) };
    this.subscriptions.set(id, entry);
    return entry;
  }

  private async loadSubscription(entry: SubscriptionEntry): Promise<Subscription | null> {
    try {
      const subscription = await this.deps.chain.getSubscription(entry.id);
      if (this.isCurrent(entry)) {
        entry.expiry = subscription ? { epoch: subscription.epoch } : { missingUntil: Date.now() + SUBSCRIPTION_MISSING_MS };
        // Preserve completion order. Never evict a read that other callers are still joining.
        this.subscriptions.delete(entry.id);
        this.subscriptions.set(entry.id, entry);
        for (const [id, oldest] of this.subscriptions) {
          if (this.subscriptions.size <= SUBSCRIPTIONS_KEPT) break;
          if (oldest.expiry) this.subscriptions.delete(id);
        }
      }
      return subscription;
    } catch (error) {
      if (this.isCurrent(entry)) this.subscriptions.delete(entry.id);
      throw error;
    } finally {
      this.newReadsRunning--;
    }
  }

  /** Whether `from` may start a read of a subscription not kept now: a token from its allowance, if one is left. */
  private startNewRead(from: string, now: number): boolean {
    if (this.newReadsRunning >= NEW_READS_AT_ONCE) return false;
    const was = this.newReads.get(from);
    const left = was ? Math.min(NEW_READS_PER_PEER, was.left + (now - was.at) / NEW_READ_EVERY_MS) : NEW_READS_PER_PEER;
    this.newReads.delete(from);
    this.newReads.set(from, { left: left >= 1 ? left - 1 : left, at: now });
    if (this.newReads.size > PEERS_KEPT) this.newReads.delete(this.newReads.keys().next().value!);
    return left >= 1;
  }

  /** A subscription's budgets, once a call its session key signed names it: as kept, unless they fund no `serviceId`. */
  private async budgetsOf(entry: SubscriptionEntry, serviceId: string): Promise<ServiceBudget[]> {
    if (entry.budgets?.some((b) => b.serviceId.toLowerCase() === serviceId)) return entry.budgets;
    entry.budgets = await this.deps.chain.getBudgets(entry.id);
    return entry.budgets;
  }

  /** Keep unfinished reads, current subscriptions and recently missing ids. */
  private forgetSubscriptionsBefore(epoch: number): void {
    const now = Date.now();
    for (const [id, { expiry }] of this.subscriptions) {
      if (expiry && ('epoch' in expiry ? expiry.epoch < epoch : expiry.missingUntil <= now)) {
        this.subscriptions.delete(id);
      }
    }
  }

  /** Keep a call whose backend ran but gave nothing to sign, and its refusal: the newest `FAILED_CALLS_KEPT`. */
  private failedOnce(requestDigest: string, refused: ServeRefusal, by?: { peerId: string; subscriptionId: string }): ServeRefusal {
    this.failed.delete(requestDigest);
    this.failed.set(requestDigest, { refused, ...by });
    if (this.failed.size > FAILED_CALLS_KEPT) this.failed.delete(this.failed.keys().next().value!);
    return refused;
  }

  private backendFor(service: SellerService): ServiceBackend {
    return this.backends.get(service.serviceId.toLowerCase())!;
  }

  /** Whether `request` expires before the service's backend could answer and its receipt be signed, at chain time `now`. */
  private expiresTooSoon(service: SellerService | SellerCallService, request: ServiceRequest, now: number, place?: LargePlace): boolean {
    if (place) return this.large.backendMsFor(place, (request.expiry - now) * 1_000) === 0;
    const timeoutMs = 'connector' in service ? service.backendTimeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS : service.timeoutMs;
    return request.expiry - now < Math.ceil(timeoutMs / 1_000) + RECEIPT_SECONDS;
  }

  private serviceOf(serviceId: string): SellerService | SellerCallService {
    const service = this.services.get(serviceId.toLowerCase()) ?? this.calls.services.get(serviceId.toLowerCase());
    if (!service) throw new Error(`this node sells no service ${serviceId}`);
    return service;
  }

  /** Whether it sells `serviceId`: a model, or a call service, whether its definition can be sold now or not. */
  sells(serviceId: string): boolean {
    const id = serviceId.toLowerCase();
    return this.services.has(id) || this.calls.services.has(id);
  }

  /** A service's offer as Operate shows it, in `epoch`; `null` while the seller publishes none. */
  listingOf(serviceId: string, epoch: number): Listing | null {
    return this.offersOf(serviceId)?.listingOf(serviceId, epoch) ?? null;
  }

  /** The job that keeps a service's offer. */
  private offersOf(serviceId: string) {
    return this.calls.services.has(serviceId.toLowerCase()) ? this.callOffers : this.offers;
  }
}

export { cutTo, receiptSignerOf } from './seller-results.js';
export type { EpochTimes };
