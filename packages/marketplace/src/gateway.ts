// SPDX-License-Identifier: Apache-2.0

/**
 * The buyer's gateway (OT-RFC-27): an OpenAI-compatible chat completion,
 * paid for from this epoch's subscription and served by the router's seller.
 * A call goes through, in order:
 *   1. the caller: a live access key within its rate, checked before the
 *      body is read (`callerOf`), then the key's services;
 *   2. the epoch: a call is sent only while its request can live
 *      `MIN_REQUEST_SECONDS` before the sellers' stop time, checked again when
 *      its turn comes; from then to the next epoch's start, the answer is 503
 *      with `Retry-After`;
 *   3. this epoch's subscription, and the call's service budget in it;
 *   4. its budget's turn (gateway-turns.ts): calls on one budget run one at a
 *      time, a few wait, and the gateway takes a bounded number at once, from
 *      before the reads of steps 2 and 3; a call with no room is refused at
 *      once (429, or 503 for the gateway);
 *   5. a seller, from the router; a call with tools (`usesTools`) only one
 *      whose quote says it takes them, and 400 `tools_unsupported` before
 *      anything is signed when no seller that serves now does. A large call
 *      (large-calls.ts) goes only to one that takes its size, else 413, and
 *      has that seller to itself among the subscription's calls
 *      (gateway-large.ts);
 *   6. the soft ceiling: what the budget used on chain, what this node's calls
 *      on it may still cost, and this call's most value stay under 95% of the
 *      budget. A call that landed is in the first two until the gateway has
 *      seen it land, so the gateway looks before it refuses a call, and reads
 *      the budget again, which a top-up may have raised;
 *   7. the key's own budget: the call reserves its most value of it, beside
 *      the key's other calls in flight;
 *   8. for a large call, a place at its seller, asked for before it is signed;
 *      then the request, signed by the subscription's session key: the nonce of
 *      a call this seller refused, when the call may take it over
 *      (nonce-costs.ts), and steps 6 and 7 then count only what its most value
 *      is more; otherwise a new one from a counter per subscription and seller,
 *      written before it is signed;
 *      `issuedAt` half a minute before the chain's time, for a seller whose
 *      head is a block or two behind, and never before `startsAt`; an expiry
 *      ten minutes on, or at the stop time if that is sooner; `maxUnits` the
 *      input's UTF-8 bytes, which a tokenizer never exceeds, with its tools'
 *      and tool calls' JSON, plus `max_tokens` and an allowance per message
 *      and per tool (seller-bounds.ts); `maxValueWei` those units at the quoted
 *      price. The call is on disk (buyer-ledger.ts) before it is sent;
 *   9. the seller's answer, and its receipt's checks: it answers this request,
 *      `units` within `maxUnits`, `valueWei` the units at the price, completed
 *      between the request's issue and its expiry, as settlement requires, the
 *      result is what it commits to, and an operational key of the seller's
 *      Core Node signed it. A receipt that fails takes the seller out of
 *      routing for the epoch, and the call fails;
 *  10. the receipt is kept, with the key's charge in the same record, before
 *      the answer goes back. The answer is OpenAI's: the text or the tool
 *      calls, the finish reason, and the usage, split into prompt and
 *      completion tokens when the seller said how and that adds up to the
 *      receipt's units, else the total alone.
 * A call whose client goes away before it is sent leaves its queue, or stops,
 * and is never signed, sent or charged. Once sent, a call counts whatever
 * comes back, since its seller may land a receipt for any request the session
 * key signed: one refused, unanswered, or answered with a receipt that fails a
 * check counts at its request's most value, against the budget until the chain
 * shows its nonce used, and against its key until the epoch is made final,
 * when the key is charged that value if the request landed. Calls under one
 * nonce count at the most value of them all, once, and at the receipt of the
 * one that was served once the chain shows the nonce used. A seller that
 * refuses or leaves unanswered `MAX_UNSETTLED_PER_SELLER` calls in an epoch,
 * but for those too long for its model, is out of routing for the rest of it. The activity
 * lists these calls too, at their most value, with why.
 *
 * Its job, every tick: the calls whose nonces the chain shows used have
 * landed, and leave the value the ceiling counts. A call of an ended epoch
 * that did not land leaves its key's reservation. An epoch before the last
 * ended one is made final: its reconciliation is kept, and its receipts and
 * nonce counters are dropped, what they cost folded into each key's total, in
 * the ledger's one compaction (buyer-ledger.ts).
 */
import { ethers } from 'ethers';
import {
  SERVICE_CLASS_INFERENCE,
  hashServiceRequest,
  hashQueryInferenceReceipt,
  signServiceRequest,
  subscriptionIdOf,
  type EpochTimes,
  type LandedGroup,
  type MarketplaceChainAdapter,
  type MarketplaceDomain,
  type QueryInferenceReceipt,
  type ServiceBudget,
  type ServiceRequest,
  type Subscription,
} from '@origintrail-official/dkg-chain';
import { migrateReceipts } from './gateway-receipt-domains.js';
import { NO_FX, type Fx } from './config.js';
import type { BuyerLedger } from './buyer-ledger.js';
import { budgetOf, callOutcome, SOFT_CEILING_PERCENT, type HeldReceipt, type OpenReceipt, type CallOutcome, type UnresolvedReceipt } from './gateway-book.js';
import { CallerGone, Turns, TurnsFull, type TurnLimits } from './gateway-turns.js';
import type { AccessKeys } from './keys.js';
import { serviceIdOf } from './offers.js';
import { chatShape, type GatewayChatAnswer } from './gateway-chat.js';
import { SellerTurns, askForPlace, largeSizeAt, noRoute, sellerTurn, sendLargeCall, serveMessage } from './gateway-large.js';
import {
  epochEnding, fail, gone, isTooLong, tooLarge, tooManyTokens,
  type CallOptions, type CallShape, type GatewayAnswer, type GatewayCaller, type PaidAnswer, type PreparedCall,
  type ServedForCaller, type ShapedResponse,
} from './gateway-types.js';
import { LARGE_CALLS, NODE_LARGE_ROOM, largestBodyFor, takesSize, type LargeRoom } from './large-calls.js';
export { unitsBound, type GatewayChatAnswer } from './gateway-chat.js';
export type {
  CallOptions, CallShape, GatewayAnswer, GatewayCaller, PaidAnswer, PreparedCall, ServedForCaller, ShapedResponse,
} from './gateway-types.js';
import { TOO_LONG, addedBy, byNonce, isKept, nonceCost, nonceToTake, usedOf } from './nonce-costs.js';
import { reconcileSubscription, type ReconciledRow } from './reconcile.js';
import { CALL_RETRY_MS, type Route, type Router } from './router.js';
import { receiptSignerOf, DEFAULT_STOP_SERVING_SECONDS } from './seller.js';
import type { BuyerStore } from './store.js';
import { amount } from './views.js';
import {
  LARGE_CALL_MESSAGES,
  PEER_LIMITS,
  WireError,
  decodeMessage,
  inferenceBodyFromWire,
  receiptFromWire,
  receiptToWire,
  requestToWire,
  type InferenceBody,
  type ReceiptWire,
  type ServeRefusal,
} from './wire.js';

/** How long a request may wait for its seller. */
const REQUEST_LIFETIME_SECONDS = 600;
/**
 * The least time a request is sent with before it expires: as long as the gateway waits for its answer, and half a
 * minute for the chain's clock as each side reads it. A receipt completed after its request's expiry never lands,
 * so a call that cannot have this long before the sellers' stop time waits for the next epoch.
 */
export const MIN_REQUEST_SECONDS = Math.ceil(PEER_LIMITS.serveTimeoutMs / 1_000) + 30;
/** The same for a large call, which is given longer. */
export const MIN_LARGE_REQUEST_SECONDS = Math.ceil(LARGE_CALLS.serveTimeoutMs / 1_000) + 30;
/** How long a caller refused for want of room is asked to wait. */
const BUSY_RETRY_AFTER_SECONDS = 5;
/** How far a request's `issuedAt` is before the chain's time as read: a seller whose head is behind takes it. */
export const ISSUED_BEFORE_SECONDS = 30;
/** The calls one seller may refuse or leave unanswered in an epoch before it is out of routing for the rest of it. */
export const MAX_UNSETTLED_PER_SELLER = 8;
const DEFAULT_MAX_TOKENS = 512;

// Only a subset of a chat request reaches inferenceBodyFromWire. Do not silently drop
// media alongside otherwise valid text and then reserve a paid text completion.
function includesMedia(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const fields = raw as Record<string, unknown>;
  const modes = fields.modalities;
  if (modes != null && !(Array.isArray(modes) && modes.length === 1 && modes[0] === 'text')) return true;
  return ['audio', 'input_audio', 'image', 'image_url', 'images', 'video', 'video_url', 'attachments'].some(key => {
    const value = fields[key];
    return value != null && !(Array.isArray(value) && value.length === 0);
  });
}

export interface GatewayDeps {
  chain: MarketplaceChainAdapter;
  buyerWallet: string;
  /** Where the subscriptions' session keys are. */
  store: BuyerStore;
  router: Router;
  /** The access keys callers present; their ledger keeps the gateway's calls and nonce counters too. */
  keys: AccessKeys;
  /** Send a `serve` message to a seller and read the answer's bytes. */
  send(peerId: string, payload: Uint8Array, messageId: string): Promise<Uint8Array>;
  /**
   * The same on `serve-large`, within `timeoutMs`, and this node's peer id, which the question before a large call
   * names. Without them the gateway sends no large calls.
   */
  large?: { peerId: string; send(peerId: string, payload: Uint8Array, messageId: string, timeoutMs: number): Promise<Uint8Array> };
  /** The node's room for large calls; the one its seller shares, by default. */
  largeRoom?: LargeRoom;
  /** The model URN of a service in an epoch, from the offers, for listing models. */
  modelOf?(serviceId: string, epoch: number): Promise<string | undefined>;
  /** The sellers' stop time before an epoch's end. Default 180. */
  stopServingSeconds?: number;
  /** How many calls wait on a budget, and how many the gateway takes at once; the defaults otherwise. */
  turns?: TurnLimits;
  /** Milliseconds, for how long a call waited for its turn; `Date.now` by default. */
  clock?: () => number;
  /** The reference rate the catalog shows USD by; none by default. */
  fx?: Fx;
  log?: (message: string) => void;
}

export type { HeldReceipt, KeptReceipt, OpenReceipt, UnresolvedReceipt } from './gateway-book.js';

/** How many calls `activity` answers. */
const ACTIVITY_LIMIT = 200;

/** A call through the gateway, as the activity lists it (`Call`). */
export interface CallView {
  callId: string;
  /** When the seller completed it, in chain seconds. */
  at: number;
  serviceId: string;
  seller: number;
  keyId: string;
  units: number;
  value: string;
  valueTrac: string;
  state: 'held' | 'landed' | 'missed' | 'refused';
  outcome: CallOutcome;
  /**
   * Set on a call with no receipt the node relies on: its seller's refusal code, `TooLong`, `unanswered`, `sent` (the node
   * stopped while it waited), or the check its receipt failed. Its `units` and `value` are then the most its request
   * allows, which its nonce holds until it lands or its epoch ends (nonce-costs.ts).
   */
  problem?: string;
}

/** A call in its budget's turn: what the checks before it found. */
interface BudgetCall<Output> {
  caller: GatewayCaller;
  shape: CallShape<unknown, Output>;
  serviceId: string;
  times: EpochTimes;
  /** When `times` was read, by `clock`. */
  readAt: number;
  stopAt: number;
  subscriptionId: string;
  subscription: Subscription;
  budget: ServiceBudget;
  budgetIndex: number;
  budgetKey: string;
  signal: AbortSignal | undefined;
}

export class Gateway {
  /**
   * The keys' ledger: the nonce counters, the calls sent and not made final with what each may still cost, and the
   * epochs made final. The gateway reads and marks its calls through it alone.
   */
  private readonly ledger: BuyerLedger;
  private readonly turns: Turns;
  /** The turns of its calls at the sellers, which a large call has to itself. */
  private readonly sellerTurns = new SellerTurns();
  private readonly clock: () => number;
  /** subscription id => the groups landed for it, read up to `toBlock`. */
  private readonly scans = new Map<string, { toBlock: number; groups: LandedGroup[] }>();
  private readonly sessionKeys = new Map<string, ethers.Wallet>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking: Promise<void> | undefined;
  /**
   * Settled once a tick has looked which of the running epoch's calls landed: the ledger's calls not seen landed
   * are then those that had not. Until then, after a start, it holds every call.
   */
  readonly looked: Promise<void>;
  private seenLanded!: () => void;

  constructor(private readonly deps: GatewayDeps) {
    this.ledger = deps.keys.ledger;
    this.turns = new Turns(deps.turns);
    this.clock = deps.clock ?? Date.now;
    this.looked = new Promise((resolve) => { this.seenLanded = resolve; });
  }

  /** The access keys callers present. */
  get keys(): AccessKeys {
    return this.deps.keys;
  }

  get router(): Router {
    return this.deps.router;
  }

  get chain(): MarketplaceChainAdapter {
    return this.deps.chain;
  }

  /** The node's room for large calls: a route takes some before it reads a large body. */
  get largeRoom(): LargeRoom {
    return this.deps.largeRoom ?? NODE_LARGE_ROOM;
  }

  get buyerWallet(): string {
    return this.deps.buyerWallet;
  }

  get fx(): Fx {
    return this.deps.fx ?? NO_FX;
  }

  /** What this node's calls on a budget not seen landed may still cost. */
  heldValue(subscriptionId: string, budgetIndex: number): bigint {
    return this.ledger.heldValue(`${subscriptionId.toLowerCase()}:${budgetIndex}`);
  }

  /** Split the unlanded budget exposure into checked receipts and reserved request ceilings. */
  budgetExposure(subscriptionId: string, budgetIndex: number) {
    return this.ledger.budgetExposure(`${subscriptionId.toLowerCase()}:${budgetIndex}`);
  }

  /**
   * An epoch's calls (`Call`), newest first, at most `ACTIVITY_LIMIT`, or one
   * access key's: held while the chain shows its nonce unused, landed once it
   * shows it used, and missed once the epoch ended without it. A call its seller
   * refused stays refused once another call under its nonce landed. A call with no receipt the node relies on is
   * listed at its most value, from when it was issued, with its `problem`. An
   * epoch made final keeps its reconciliation, not its calls.
   */
  async activity(epoch?: number, keyId?: string): Promise<{ calls: CallView[] }> {
    const times = await this.deps.chain.getEpochTimes();
    const asked = epoch ?? times.epoch;
    const kept = this.ledger.callsOf(asked).filter((r) => keyId === undefined || r.keyId === keyId);
    const used = await usedOf(this.deps.chain, kept);
    // Of the calls under one nonce, one landed at most: the one not refused, which is the last, if there is one.
    const counted = new Set(byNonce(kept).map((same) => (same.find((r) => callOutcome(r) !== 'seller_refused') ?? nonceCost(same).call).callId));
    const calls: CallView[] = kept.map((r) => {
      const state = used.has(r.callId) ? (counted.has(r.callId) ? 'landed' : 'refused') : asked < times.epoch ? 'missed' : 'held';
      const of = { callId: r.callId, serviceId: r.request.serviceId, seller: Number(r.seller), keyId: r.keyId, state } as const;
      if (isKept(r)) return { ...of, outcome: 'answered', at: r.receipt.completedAt, units: Number(r.receipt.units), ...amount('value', BigInt(r.receipt.valueWei)) };
      return {
        ...of, at: r.request.issuedAt, units: Number(r.request.maxUnits), ...amount('value', BigInt(r.request.maxValueWei)),
        problem: r.problem ?? r.state,
        outcome: callOutcome(r),
      };
    });
    return { calls: calls.sort((a, b) => b.at - a.at).slice(0, ACTIVITY_LIMIT) };
  }

  /** Read the calls kept, the epochs made final and the nonce counters (the ledger). Call once before serving. */
  async load(): Promise<void> {
    await this.ledger.load();
    const legacy = this.ledger.epochsBefore(Infinity).flatMap(e => this.ledger.callsOf(e)).filter(isKept)
      .filter(r => !r.receiptDigest);
    if (legacy.length) {
      // An offline upgrade can retry on reconciliation without blocking the gateway.
      try {
        await migrateReceipts(this.ledger, this.deps.chain, legacy, await this.domainOf());
      } catch {
        this.deps.log?.('[marketplace] receipt digest migration deferred until reconciliation');
      }
    }
    for (const r of this.ledger.openCalls()) this.unsettled(r);
  }

  /** The job: a tick now, then every `tickSeconds`. */
  start(tickSeconds: number): void {
    if (this.timer) return;
    const run = () => {
      if (this.ticking) return;
      this.ticking = this.tick()
        .catch((err: unknown) => this.deps.log?.(`[marketplace] gateway tick failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => { this.ticking = undefined; });
    };
    run();
    this.timer = setInterval(run, tickSeconds * 1_000);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.ticking;
  }

  /**
   * The calls that landed leave the value the ceiling counts; a call of an ended epoch that did not land leaves its
   * key's reservation; epochs before the last ended one are made final.
   */
  async tick(): Promise<void> {
    const { epoch } = await this.deps.chain.getEpochTimes();
    await this.landedIn(epoch);
    // An ended epoch takes no more receipts: what did not land by then never will.
    const ended = this.ledger.keyHeldBefore(epoch);
    const landed = await usedOf(this.deps.chain, ended);
    for (const r of ended) {
      if (landed.has(r.callId)) this.ledger.landed(r);
      else this.ledger.releaseCall(r);
    }
    for (const e of this.ledger.epochsBefore(epoch - 1)) await this.finalize(e);
  }

  /**
   * Which of the running epoch's calls landed, read now from their nonces: the job's first step, and what the buyer
   * has the gateway do before it decides an automatic top-up, so a call that landed since the job looked counts once.
   */
  async look(): Promise<void> {
    await this.landedIn((await this.deps.chain.getEpochTimes()).epoch);
  }

  /** Which of an epoch's calls landed: all of them, or those on one budget, by its key. */
  private async landedIn(epoch: number, budget?: string): Promise<void> {
    const open = this.ledger.unlandedOf(epoch).filter((r) => !budget || budgetOf(r) === budget);
    const used = await usedOf(this.deps.chain, open);
    for (const r of open) if (used.has(r.callId)) this.ledger.landed(r);
    if (!budget) this.seenLanded();
  }

  /**
   * The receipts this node holds for an epoch's subscription against those
   * landed and counted, per seller and budget (the node API's `GET /reconciliation`):
   * final once the epoch has ended.
   */
  async reconciliation(epoch?: number): Promise<{ epoch: number; final: boolean; rows: ReconciledRow[] }> {
    const times = await this.deps.chain.getEpochTimes();
    const asked = epoch ?? times.epoch;
    const kept = this.ledger.final(asked);
    if (kept) return { epoch: asked, final: true, rows: kept };
    return { epoch: asked, final: asked < times.epoch, rows: await this.rowsOf(asked) };
  }

  /**
   * The models this epoch's subscription funds, as OpenAI models: its inference budgets; call services are listed apart.
   * Each with the largest body a call may have, and the model's context when a seller states it.
   */
  async models(): Promise<GatewayAnswer> {
    const { epoch } = await this.deps.chain.getEpochTimes();
    const id = subscriptionIdOf(this.deps.buyerWallet, epoch);
    const budgets = (await this.deps.chain.subscriptionExists(id)) ? await this.deps.chain.getBudgets(id) : [];
    const data = await Promise.all(budgets.filter((budget) => budget.serviceClass === SERVICE_CLASS_INFERENCE).map(async (b) => {
      const serviceId = b.serviceId.toLowerCase();
      const large = this.deps.large && await this.deps.router.largestOf(serviceId, epoch, b.maxPricePerUnit);
      return {
        id: (await this.deps.modelOf?.(serviceId, epoch)) ?? serviceId, object: 'model', owned_by: 'dkg-marketplace', service_id: serviceId,
        max_request_bytes: largestBodyFor(large), ...(large ? { context_length: large.contextTokens } : {}),
      };
    }));
    return { status: 200, body: { object: 'list', data } };
  }

  /**
   * The caller of a gateway route, before its body is read: a live key of
   * this node within its rate. Anything else, a node or agent token included,
   * is refused with 401 (or 429 for the rate), with no other work done.
   * `token` is the bearer credential as presented.
   */
  async callerOf(token: string | undefined): Promise<{ caller: GatewayCaller } | { answer: GatewayAnswer }> {
    const check = await this.deps.keys.check(token, Math.floor(Date.now() / 1000));
    if (!check.ok) return { answer: fail(check.status, check.code, 'an access key of this node is needed') };
    return { caller: { key: check.key } };
  }

  async chatCompletion(caller: GatewayCaller, raw: unknown, options: CallOptions = {}): Promise<GatewayChatAnswer> {
    const call = raw as {
      model?: unknown; messages?: unknown; max_tokens?: unknown; stream?: unknown; tools?: unknown; tool_choice?: unknown; parallel_tool_calls?: unknown;
    } | null;
    const invalid = (message: string) => fail(400, 'bad_request', message);
    if (typeof call?.model !== 'string' || call.model === '') return invalid('model is required');
    if (call.stream != null && typeof call.stream !== 'boolean') return invalid('stream must be a boolean');
    if (includesMedia(call) || (Array.isArray(call.messages) && call.messages.some(includesMedia))) {
      return invalid('This chat endpoint accepts text and tool calls only. Remove media inputs and output options.');
    }
    let body: InferenceBody;
    try {
      body = inferenceBodyFromWire({
        messages: call.messages, max_tokens: call.max_tokens ?? DEFAULT_MAX_TOKENS,
        tools: call.tools, tool_choice: call.tool_choice, parallel_tool_calls: call.parallel_tool_calls,
      }, LARGE_CALL_MESSAGES);
    } catch (err) {
      return invalid(err instanceof WireError ? err.message : 'bad request');
    }
    const serviceId = ethers.isHexString(call.model, 32) ? call.model.toLowerCase() : serviceIdOf(call.model);
    const answer = await this.paidCall(caller, chatShape(serviceId, call.model, body), options);
    return answer.kind === 'refusal' ? answer : { ...answer, stream: call.stream === true };
  }

  /**
   * A call of any kind, from the caller's key to the answer: the steps of the module comment, as `shape` makes them
   * for its kind. The key's services first, then a place in the gateway.
   */
  async paidCall<Output>(caller: GatewayCaller, shape: CallShape<unknown, Output> | PreparedCall<Output>, options: CallOptions = {}): Promise<PaidAnswer<Output>> {
    const serviceId = shape.serviceId;
    if (caller.key.services && !caller.key.services.includes(serviceId)) {
      return fail(401, 'service_not_allowed', 'the access key may not call this service');
    }
    try {
      // A place in the gateway before the chain is read: a slow chain holds no more calls than the gateway takes.
      return await this.turns.admit(() => this.callOnChain(caller, shape, options.signal));
    } catch (err) {
      if (err instanceof CallerGone) return gone();
      if (!(err instanceof TurnsFull)) throw err;
      const retry = { 'Retry-After': String(BUSY_RETRY_AFTER_SECONDS) };
      return err.scope === 'budget'
        ? fail(429, 'budget_busy', 'too many calls wait on this service now; try again shortly', { serviceId }, retry)
        : fail(503, 'gateway_busy', 'the gateway has as many calls as it takes at once; try again shortly', {}, retry);
    }
  }

  /** A call with its place in the gateway: the epoch, its subscription and budget, then its budget's turn. */
  private async callOnChain<Output>(caller: GatewayCaller, call: CallShape<unknown, Output> | PreparedCall<Output>, signal: AbortSignal | undefined): Promise<PaidAnswer<Output>> {
    const serviceId = call.serviceId;
    const chain = this.deps.chain;
    const times = await chain.getEpochTimes();
    const readAt = this.clock();
    const stopAt = times.endsAt - (this.deps.stopServingSeconds ?? DEFAULT_STOP_SERVING_SECONDS);
    if (times.now > stopAt - MIN_REQUEST_SECONDS) return epochEnding(times.endsAt, times.now);
    const shape = 'prepare' in call ? await call.prepare(times.epoch) : call;
    if ('status' in shape) return { ...shape, kind: 'refusal' };
    const subscriptionId = subscriptionIdOf(this.deps.buyerWallet, times.epoch);
    const subscription = await chain.getSubscription(subscriptionId);
    const budgets = subscription ? await chain.getBudgets(subscriptionId) : [];
    const budgetIndex = budgets.findIndex((b) => b.serviceId.toLowerCase() === serviceId);
    if (!subscription || budgetIndex < 0) {
      return fail(402, 'no_subscription', 'no subscription funds this service in this epoch', { serviceId, fork: { fund: true } });
    }
    // A model's budget pays for chat, a call service's for its calls: neither spends the other's.
    if (budgets[budgetIndex]!.serviceClass !== shape.serviceClass) {
      return fail(400, 'wrong_service_class', shape.serviceClass === SERVICE_CLASS_INFERENCE
        ? 'this service is sold per call: call it at /api/marketplace/v1/calls/run'
        : 'this service is a model: call it at /api/marketplace/v1/chat/completions', { serviceId });
    }
    const budgetKey = `${subscriptionId}:${budgetIndex}`;
    const turn: BudgetCall<Output> = {
      caller, shape, serviceId, times, readAt, stopAt, subscriptionId, subscription,
      budget: budgets[budgetIndex]!, budgetIndex, budgetKey, signal,
    };
    return this.turns.turn(budgetKey, () => this.callInTurn(turn), signal);
  }

  /** A call in its budget's turn, from the seller and the ceiling to the request, signed and sent. */
  private async callInTurn<Output>(c: BudgetCall<Output>): Promise<PaidAnswer<Output>> {
    // Its client left while it waited: nothing is done for it.
    if (c.signal?.aborted) return gone();
    const at = await sellerTurn(this.deps.router, this.sellerTurns, {
      subscriptionId: c.subscriptionId, serviceId: c.serviceId, epoch: c.times.epoch, maxPricePerUnit: c.budget.maxPricePerUnit,
      needs: this.deps.large ? c.shape.needs : { ...c.shape.needs, noLarge: true }, signal: c.signal,
    }, (route) => largeSizeAt(c.shape, route, c) !== undefined);
    if (!at.route) return noRoute(c.serviceId, c.shape.needs, at);
    try {
      return await this.callAt(c, at.route);
    } finally {
      at.leave();
    }
  }

  /** A call with its turn at the seller of `route`: its budget and key, then its request, signed and sent. */
  private async callAt<Output>(c: BudgetCall<Output>, route: Route): Promise<PaidAnswer<Output>> {
    const size = largeSizeAt(c.shape, route, c);
    const large = size && route.large;
    if (large && !takesSize(large, size)) return tooLarge(large);
    const maxUnits = large ? c.shape.unitsUnder!(large) : c.shape.maxUnits;
    const maxValueWei = maxUnits * route.pricePerUnit;
    const needsSeconds = large ? MIN_LARGE_REQUEST_SECONDS : MIN_REQUEST_SECONDS;
    const keyId = c.caller.key.keyId;
    // The nonce of a refused call it takes over, chosen for the domain it is then signed under: only `adds()` is new.
    const domain = await this.domainOf();
    const from = { subscriptionId: c.subscriptionId, budgetIndex: c.budgetIndex, seller: route.seller.toString(), keyId, serviceClass: c.shape.serviceClass, domain };
    const toTake = () => nonceToTake(this.ledger.unlandedOf(c.times.epoch), from);
    let taken = toTake();
    const adds = () => addedBy(maxValueWei, taken);
    let { used, held, landed } = await this.countsOf(c);
    const left = (): bigint => (c.budget.value * SOFT_CEILING_PERCENT) / 100n - used - held;
    if (adds() > left()) {
      try {
        // A call that landed since the gateway last looked is in both `used` and `held`. There can be one only when the
        // chain counts more than the calls seen landed: a budget that is really used up costs no look per refused call.
        if (held > 0n && used > landed) {
          await this.landedIn(c.times.epoch, c.budgetKey);
          taken = toTake();
          ({ used, held, landed } = await this.countsOf(c, used));
        }
        // The budget may have been topped up since the call read it.
        if (adds() > left()) c.budget = (await this.deps.chain.getBudgets(c.subscriptionId))[c.budgetIndex] ?? c.budget;
      } catch (err) {
        this.deps.log?.(`[marketplace] could not read what a budget has left: ${err instanceof Error ? err.message : String(err)}`);
        return fail(503, 'gateway_busy', 'the chain did not answer what the budget has left; try again shortly', { serviceId: c.serviceId },
          { 'Retry-After': String(BUSY_RETRY_AFTER_SECONDS) });
      }
    }
    if (adds() > left()) {
      return fail(402, 'soft_ceiling', 'the budget is at its soft ceiling', {
        serviceId: c.serviceId, ...amount('left', left() > 0n ? left() : 0n), fork: { topUp: true, nextEpochAt: c.times.endsAt },
      });
    }
    const reserved = adds();
    if (!(await this.deps.keys.reserve(keyId, reserved, c.times.epoch))) {
      return fail(402, 'key_budget', "the call could cost more than the access key's budget has left");
    }
    // The reservation goes unless the call is sent: a sent call settles it, or keeps it while its cost is not known.
    let sent = false;
    try {
      const sessionKey = await this.sessionKeyOf(c.subscriptionId, c.subscription.sessionKey);
      if (!sessionKey) return fail(500, 'session_key_missing', "this node does not hold the subscription's session key");
      if (c.signal?.aborted) return gone();
      // The chain's time now, by how long the call has waited since it was read: a turn that came too near the stop
      // time is not sent. `issuedAt` is before the time read, which the chain and the seller have passed.
      const chainNow = () => c.times.now + Math.floor((this.clock() - c.readAt) / 1_000);
      if (chainNow() > c.stopAt - needsSeconds) return epochEnding(c.times.endsAt, chainNow());
      // A large call is signed only once its seller keeps a place for it: a signed one counts, whatever comes back.
      const ask = (call?: string) => askForPlace(this.deps.router, route, sessionKey, domain, this.deps.large!.peerId, c,
        { ...size!, maxUnits: maxUnits.toString(), askedAt: chainNow(), ...(call ? { call } : {}) });
      const notReady = large && await ask();
      if (notReady) return notReady;
      const now = chainNow();
      if (c.signal?.aborted) return gone();
      const request: ServiceRequest = {
        subscriptionId: c.subscriptionId, serviceId: c.serviceId, seller: route.seller,
        nonce: taken?.nonce ?? await this.ledger.takeNonce(c.times.epoch, c.subscriptionId, route.seller),
        pricePerUnit: route.pricePerUnit, maxUnits, maxValueWei,
        issuedAt: Math.max(c.times.now - ISSUED_BEFORE_SECONDS, c.subscription.startsAt),
        expiry: Math.min(now + (large ? LARGE_CALLS.serveTimeoutMs / 1_000 : REQUEST_LIFETIME_SECONDS), c.stopAt),
      };
      let callId = hashServiceRequest(domain, request);
      // The same request again would be answered with the refusal its seller kept, and take its record's place here.
      for (; taken?.callIds.has(callId); callId = hashServiceRequest(domain, request)) request.expiry--;
      const signature = signServiceRequest(sessionKey.privateKey, domain, request);
      const message = serveMessage(request, signature, c.shape.json);
      // A message over the seller's cap would be refused before it is read: that is the caller's, not the seller's.
      if (message.length + PEER_LIMITS.envelopeBytes > (large?.maxBytes ?? PEER_LIMITS.serveRequestBytes)) return tooLarge(large);
      // The last moment its client's leaving stops the call.
      if (c.signal?.aborted) return gone();
      const kept: OpenReceipt = {
        callId, epoch: c.times.epoch, subscriptionId: c.subscriptionId, budgetIndex: c.budgetIndex, seller: route.seller.toString(), keyId,
        request: requestToWire(request), signature, state: 'open',
      };
      // On disk before it goes, with the key's reservation: a node that stops while it waits still counts it.
      await this.ledger.recordSent({ ...kept, problem: 'sent' }, reserved);
      sent = true;
      const over = this.deps.large;
      const sendLarge = large && over && (() => sendLargeCall(
        (id, timeoutMs) => over.send(route.peerId, message, id, timeoutMs), async () => !(await ask(callId)), callId, LARGE_CALLS.serveTimeoutMs,
      ));
      return await this.sendAndKeep(c, route, domain, request, message, kept, used, sendLarge);
    } finally {
      if (!sent) this.deps.keys.release(keyId, reserved);
    }
  }

  /**
   * What counts against a call's budget: `used` on chain, and `held`, what its calls not seen landed may still cost;
   * `landed` is what those seen landed cost. The ledger is read before the chain, so a call that lands or is seen
   * landed in between counts twice at worst, never not at all.
   */
  private async countsOf(c: BudgetCall<unknown>, before = 0n): Promise<{ used: bigint; held: bigint; landed: bigint }> {
    const held = this.ledger.heldValue(c.budgetKey);
    const landed = this.ledger.landedValue(c.budgetKey);
    const used = await this.deps.chain.budgetUsed(c.subscriptionId, c.budgetIndex);
    // What a budget used only grows. Less than the calls seen landed cost, or than the chain said `before`, comes from
    // an endpoint a block behind: the most of the three counts.
    const known = landed > before ? landed : before;
    return { used: used > known ? used : known, held, landed };
  }

  /**
   * Send a signed call and keep what comes back: its receipt, checked, or the call at its most value. `used` is what
   * the budget had used on chain before it.
   */
  private async sendAndKeep<Output>(
    c: BudgetCall<Output>,
    route: Route,
    domain: MarketplaceDomain,
    request: ServiceRequest,
    message: Uint8Array,
    kept: OpenReceipt,
    used: bigint,
    sendLarge: (() => Promise<Uint8Array>) | undefined,
  ): Promise<PaidAnswer<Output>> {
    const router = this.deps.router;
    const started = Date.now();
    let answer: ShapedResponse<unknown>;
    try {
      answer = sendLarge ? c.shape.read(decodeMessage(await sendLarge())) : await this.sendServe(route.peerId, message, kept.callId, c.shape);
    } catch {
      // No answer, or none that reads as one: the seller may have served it, and it counts as such.
      router.unreachable(route.seller);
      await this.keepUnsettled({ ...kept, problem: 'unanswered' });
      return fail(503, 'seller_unreachable', 'the seller did not answer; try again', { serviceId: c.serviceId });
    }
    router.measured(route.seller, Date.now() - started);
    if (!answer.ok) {
      if (answer.code === 'WrongPrice') router.requote(route.seller);
      // Also for a call too long for its model: another seller of it may have a larger context, and goes first then.
      else if (!answer.retry) router.demote(route.seller);
      // A call service's refusal to retry leaves its seller out for a short while; a model's, for ten minutes.
      else if (answer.code !== 'EpochEnding' && c.shape.needs.call) router.unreachable(route.seller, CALL_RETRY_MS);
      else if (answer.code !== 'EpochEnding') router.unreachable(route.seller);
      const tooLong = isTooLong(answer, c.shape, route.large);
      await this.keepUnsettled({ ...kept, problem: tooLong ? TOO_LONG : answer.code });
      if (tooLong) return tooManyTokens(route.large?.contextTokens);
      return fail(502, 'seller_refused', `the seller refused the call: ${answer.code}`, { sellerCode: answer.code, retry: answer.retry });
    }
    const checked = await this.checkReceipt(domain, request, kept.callId, c.budgetIndex, answer, c.shape);
    if (checked.problem) {
      // A receipt that fails a check is kept as its seller sent it, whatever its shape; the call keeps its key's reservation.
      await this.ledger.recordUnresolved({
        ...kept, receipt: answer.receipt as ReceiptWire, receiptSignature: answer.receiptSignature, state: 'refused', problem: checked.problem,
      });
      router.failed(route.seller, c.times.epoch);
      return fail(502, 'bad_receipt', `the seller's receipt failed a check: ${checked.problem}`, { problem: checked.problem });
    }
    const receipt = checked.receipt!;
    // Kept as decoded, its key charged the receipt's value in the same record; the ledger gives back the call's reservation.
    await this.ledger.recordAccepted({
      ...kept, receipt: receiptToWire(receipt), receiptSignature: answer.receiptSignature,
      receiptDigest: hashQueryInferenceReceipt(domain, receipt), state: 'held',
    }, c.times.now);
    const left = c.budget.value - used - this.ledger.heldValue(c.budgetKey);
    const served: ServedForCaller = {
      callId: kept.callId, receipt, seller: route.seller, budgetLeft: left > 0n ? left : 0n, ...(answer.usage ? { usage: answer.usage } : {}),
    };
    return { kind: 'completion', status: 200, body: c.shape.answer(answer.result, served) };
  }

  /** The checks of the module comment, of a receipt as it came: decoded first, then `problem` names the first that failed. */
  private async checkReceipt(
    domain: MarketplaceDomain,
    request: ServiceRequest,
    callId: string,
    budgetIndex: number,
    answer: Exclude<ShapedResponse<unknown>, ServeRefusal>,
    shape: CallShape,
  ): Promise<{ receipt?: QueryInferenceReceipt; problem?: string }> {
    let receipt: QueryInferenceReceipt;
    try {
      receipt = receiptFromWire(answer.receipt);
    } catch {
      return { problem: 'malformed' };
    }
    if (receipt.requestDigest !== callId) return { problem: 'other_request' };
    if (answer.budgetIndex !== budgetIndex) return { problem: 'other_budget' };
    if (receipt.units > request.maxUnits) return { problem: 'units_over_max' };
    if (receipt.valueWei !== receipt.units * request.pricePerUnit || receipt.valueWei > request.maxValueWei) return { problem: 'value_mismatch' };
    if (receipt.completedAt < request.issuedAt || receipt.completedAt > request.expiry) return { problem: 'outside_time' };
    if (receipt.resultCommitment !== shape.commitmentOf(answer.result)) return { problem: 'result_mismatch' };
    const signer = receiptSignerOf(domain, receipt, answer.receiptSignature);
    if (!signer) return { problem: 'bad_signature' };
    const verdict = await this.deps.chain.verifyACKIdentityDetailed(signer, request.seller);
    // An RPC failure says nothing about the seller: the receipt is kept, and checked again when it lands.
    if (!verdict.valid && verdict.reason !== 'rpc-error') return { problem: 'not_a_seller_key' };
    return { receipt };
  }

  /**
   * One `serve`, with one retry under a new message id when the messenger lost the first answer. The answer is read
   * as the call's shape reads one, so one that is not a serve answer throws as no answer does.
   */
  private async sendServe(peerId: string, message: Uint8Array, callId: string, shape: CallShape): Promise<ShapedResponse<unknown>> {
    for (let attempt = 0; ; attempt++) {
      const bytes = await this.deps.send(peerId, message, `${callId}:${attempt}`);
      if (attempt === 0 && new TextDecoder().decode(bytes) === 'RESPONSE_GONE') continue;
      return shape.read(decodeMessage(bytes));
    }
  }

  /** A call its seller refused or never answered, kept; past `MAX_UNSETTLED_PER_SELLER` in its epoch, the seller is out for the rest of it. */
  private async keepUnsettled(r: UnresolvedReceipt): Promise<void> {
    this.unsettled(r);
    await this.ledger.recordUnresolved(r);
  }

  private unsettled(r: HeldReceipt): void {
    if (this.ledger.unsettledBy(r) >= MAX_UNSETTLED_PER_SELLER) this.deps.router.failed(BigInt(r.seller), r.epoch);
  }
  private async rowsOf(epoch: number): Promise<ReconciledRow[]> {
    const chain = this.deps.chain;
    const subscriptionId = subscriptionIdOf(this.deps.buyerWallet, epoch);
    const receipts = this.ledger.callsOf(epoch).filter(isKept);
    if (!(await chain.subscriptionExists(subscriptionId))) return [];
    const budgets = await chain.getBudgets(subscriptionId);
    const used = await usedOf(this.deps.chain, receipts);
    const domain = await this.domainOf();
    const landed = await this.landedFor(subscriptionId);
    const recovered = await migrateReceipts(this.ledger, this.deps.chain, receipts, domain, landed, used);
    const prepared = receipts.map(r => {
      const digest = recovered.get(r.callId);
      return digest ? { ...r, receiptDigest: digest } : r;
    });
    return reconcileSubscription(domain, prepared, landed, (r) => used.has(r.callId),
      (i) => budgets[i]?.serviceId.toLowerCase() ?? '');
  }

  /** The groups landed for a subscription, read on from where the last read ended. */
  private async landedFor(subscriptionId: string): Promise<LandedGroup[]> {
    const before = this.scans.get(subscriptionId);
    // The first read starts at the block of the funding, or at the settlement's deployment when that is not known.
    const from = before ? before.toBlock + 1 : (await this.deps.store.fundingBlock(subscriptionId)) ?? undefined;
    const next = await this.deps.chain.listReceiptsLanded(subscriptionId, from);
    const groups = [...(before?.groups ?? []), ...next.groups.filter((g) => !before || g.blockNumber > before.toBlock)];
    this.scans.set(subscriptionId, { toBlock: Math.max(before?.toBlock ?? -1, next.toBlock), groups });
    return groups;
  }

  /**
   * Keep an ended epoch's reconciliation, and drop its calls and nonce counters: the ledger's compaction. A nonce that
   * landed with no call served charges its key the most one of its calls allowed, which is all this node can tell of
   * what landed for it, in the same rewrite; one that did not land charges nothing, and one with a call served, whose
   * receipt was charged when it came, nothing more.
   */
  private async finalize(epoch: number): Promise<void> {
    const rows = await this.rowsOf(epoch);
    const unknown = byNonce(this.ledger.callsOf(epoch)).map(nonceCost).filter((n) => n.charged === undefined);
    const landed = await usedOf(this.deps.chain, unknown.map((n) => n.call));
    const charges = unknown.filter(({ call }) => landed.has(call.callId)).map(({ call, most }) => ({ keyId: call.keyId, value: most, at: call.request.issuedAt }));
    const subscriptionId = subscriptionIdOf(this.deps.buyerWallet, epoch);
    await this.ledger.finalize(epoch, subscriptionId, rows, charges);
    this.scans.delete(subscriptionId);
    for (const key of this.sessionKeys.keys()) if (key.startsWith(subscriptionId)) this.sessionKeys.delete(key);
  }

  /** The subscription's session key, opened once and kept in memory; `null` when this node does not hold it. */
  private async sessionKeyOf(subscriptionId: string, onChain: string): Promise<ethers.Wallet | null> {
    const kept = this.sessionKeys.get(subscriptionId);
    if (kept) return kept;
    if ((await this.deps.store.sessionKeyAddress(subscriptionId)) !== ethers.getAddress(onChain)) return null;
    const key = await this.deps.store.sessionKeyFor(subscriptionId);
    this.sessionKeys.set(subscriptionId, key);
    return key;
  }

  private async domainOf(): Promise<MarketplaceDomain> {
    return (await this.deps.chain.getMarketplaceContracts()).requestDomain;
  }
}
