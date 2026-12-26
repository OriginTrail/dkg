// SPDX-License-Identifier: Apache-2.0

/**
 * Purchases by the node's agents (OT-RFC-27): an agent connected to the node buys a service for it, for one epoch,
 * within what the node operator allows in `marketplace.agents`.
 *
 * - **Off until the operator turns it on**, with `buying` and `maxSpendPerEpoch`: the most agents may spend on any
 *   one epoch's subscription, as paid. Only agents' purchases count against it, not the plan's or the operator's.
 * - **A quote first.** A quote names the epoch and its times, whether the purchase funds that epoch's subscription
 *   or adds to it, the service's class and price cap, the value and what it costs, where it pays from, what agents
 *   may still spend on that epoch, and that the money goes to that epoch's service pool when it is sent and is not
 *   refunded. Its id commits to all of it and to what the subscription holds of the service now. A purchase names
 *   the quote it buys, and is refused when that quote no longer holds: as it comes in, and again in the buyer's
 *   queue just before it is sent, since its epoch can start or come close to its end while it waits there.
 * - **One epoch, the next by default.** A purchase funds, or adds to, the subscription of the one epoch it names:
 *   the running one only when the user asked for it, and while at least `RENEWAL_MIN_SECONDS` of it are left, as
 *   the renewal job needs. It never writes the plan, so it never sets the renewal job to pay for anything.
 * - **What the operator named.** Agents pay from the operator's `source`, the buyer wallet by default, and never add
 *   to a subscription funded from another source. A new budget's price cap is the highest price its sellers offer
 *   for that epoch; a budget the subscription has keeps its own.
 * - **Once per key.** A purchase is sent at most once for its idempotency key, its quote's id unless it names one:
 *   it is recorded before it is sent, in `agent-purchases.jsonl` beside the plan, and a repeat gets the first
 *   answer, or what the chain shows when that answer was lost. One refused before it went frees its key and what it
 *   counted against the cap; one whose outcome is not known keeps counting until its epoch ends.
 */
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { SERVICE_CLASS_QUERY, subscriptionIdOf, type Subscription } from '@origintrail-official/dkg-chain';
import { BASE_CAPPED, MarketplaceRefusal, RENEWAL_MIN_SECONDS, refusalOf, type Buyer, type KeyedTopUp } from './buyer.js';
import { liveOffers } from './catalog.js';
import type { MarketplaceConfig } from './config.js';
import { MIN_REQUEST_SECONDS, type Gateway } from './gateway.js';
import { Journal } from './journal.js';
import { serviceIdOf } from './offers.js';
import { PlanError, parseSource, parseWei, sourceToWire, type FundingSource, type FundingSourceWire, type PlannedService } from './plan.js';
import { DEFAULT_STOP_SERVING_SECONDS } from './seller.js';
import { addedNothing } from './top-up-keys.js';
import { amount } from './views.js';

export const AGENT_PURCHASES_FILE = 'agent-purchases.jsonl';

/** `marketplace.agents` as the node uses it. */
export interface AgentSettings {
  buying: boolean;
  /** TRAC wei; 0 while none is set. */
  maxSpendPerEpoch: bigint;
  source: FundingSource;
  callKey: string | null;
}

/** A refusal of an agent's request, with a sentence that says what to change; with the quote as it stands, when one was made. */
export class AgentRefusal extends MarketplaceRefusal {
  constructor(code: string, args: readonly string[], readonly detail: string, readonly quote?: AgentQuote) {
    super(code, args);
    this.name = 'AgentRefusal';
  }
}

const RESTART = "in the node's config, then restart the node";
const BUYING_OFF = `buying by agents is off on this node; the node operator turns it on with marketplace.agents.buying and marketplace.agents.maxSpendPerEpoch (TRAC wei) ${RESTART}`;

/** An access key's id: its prefix and 16 hex digits, or 8 for a key made by 10.1.0. */
const KEY_ID = /^dkgmk_(?:[0-9a-f]{8}|[0-9a-f]{16})$/;

/** `marketplace.agents` with its defaults; a setting the node cannot use is an `AgentSettingsInvalid` refusal that names it. */
export function resolveAgentSettings(config: MarketplaceConfig | undefined): AgentSettings {
  const agents = config?.agents as Record<string, unknown> | undefined;
  const invalid = (detail: string) => new AgentRefusal('AgentSettingsInvalid', [], `${detail}; fix it ${RESTART}`);
  if (agents === undefined) return { buying: false, maxSpendPerEpoch: 0n, source: { kind: 'wallet' }, callKey: null };
  if (typeof agents !== 'object' || agents === null || Array.isArray(agents)) throw invalid('marketplace.agents must be an object');
  if (agents.buying !== undefined && typeof agents.buying !== 'boolean') throw invalid('marketplace.agents.buying must be true or false');
  const buying = agents.buying === true;
  let maxSpendPerEpoch = 0n;
  if (agents.maxSpendPerEpoch !== undefined) {
    try {
      maxSpendPerEpoch = parseWei(agents.maxSpendPerEpoch, 'marketplace.agents.maxSpendPerEpoch');
    } catch (err) {
      throw invalid((err as Error).message);
    }
  } else if (buying) {
    throw invalid('marketplace.agents.maxSpendPerEpoch, in TRAC wei, is required while buying is on');
  }
  let source: FundingSource = { kind: 'wallet' };
  if (agents.source !== undefined) {
    try {
      source = parseSource(agents.source);
    } catch {
      throw invalid("marketplace.agents.source must be { kind: 'wallet' } or { kind: 'account', accountId }");
    }
  }
  const callKey = agents.callKey ?? null;
  if (callKey !== null && (typeof callKey !== 'string' || !KEY_ID.test(callKey))) {
    throw invalid('marketplace.agents.callKey must be the id of an access key of this node, such as dkgmk_0123456789abcdef');
  }
  return { buying, maxSpendPerEpoch, source, callKey };
}

/** What an agent asks to buy. */
export interface AgentPurchaseRequest {
  serviceId: string;
  /** TRAC wei: the budget the purchase gives the service for the epoch. */
  value: bigint;
  /** As asked: `next` (the default), `current`, or an epoch's number. */
  epoch: 'next' | 'current' | number;
  /** True only when the user asked, in the conversation, to pay for the epoch under way. */
  userAskedForRunningEpoch: boolean;
}

/** A purchase: what is bought, the quote it buys, and its idempotency key when it names one. */
export interface AgentPurchaseOrder extends AgentPurchaseRequest {
  quoteId: string;
  idempotencyKey?: string;
}

const UINT96_MAX = (1n << 96n) - 1n;
const IDEMPOTENCY_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function objectOf(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  throw new PlanError('the body must be a JSON object');
}

/** A service by its id, or by its model's URN, whose keccak256 is the id. */
function serviceOf(raw: unknown): string {
  if (typeof raw !== 'string' || raw.trim() === '') throw new PlanError('service must be a service id or a model URN');
  const service = raw.trim();
  return ethers.isHexString(service, 32) ? service.toLowerCase() : serviceIdOf(service);
}

/** The amount, given once: `value` in wei, or `valueTrac` in TRAC with up to 18 decimals. */
function amountOf(body: Record<string, unknown>): bigint {
  if ((body.value === undefined) === (body.valueTrac === undefined)) throw new PlanError('give the amount once: value in wei, or valueTrac in TRAC');
  if (body.value !== undefined) return parseWei(body.value, 'value');
  if (typeof body.valueTrac !== 'string' || !/^\d+(\.\d{1,18})?$/.test(body.valueTrac)) {
    throw new PlanError('valueTrac must be an amount of TRAC, such as 2.5');
  }
  const wei = ethers.parseEther(body.valueTrac);
  if (wei === 0n || wei > UINT96_MAX) throw new PlanError('valueTrac must be above 0 and fit 96 bits of wei');
  return wei;
}

function epochOf(raw: unknown): 'next' | 'current' | number {
  if (raw === undefined || raw === 'next') return 'next';
  if (raw === 'current') return 'current';
  const epoch = typeof raw === 'string' && /^[1-9]\d*$/.test(raw) ? Number(raw) : raw;
  if (typeof epoch === 'number' && Number.isSafeInteger(epoch) && epoch > 0) return epoch;
  throw new PlanError('epoch must be next, current or an epoch number');
}

/** A quote's request from the wire: `service`, `value` or `valueTrac`, `epoch`, `userAskedForRunningEpoch`. */
export function parseAgentPurchase(raw: unknown): AgentPurchaseRequest {
  const body = objectOf(raw);
  const asked = body.userAskedForRunningEpoch ?? false;
  if (typeof asked !== 'boolean') throw new PlanError('userAskedForRunningEpoch must be true or false');
  return { serviceId: serviceOf(body.service), value: amountOf(body), epoch: epochOf(body.epoch), userAskedForRunningEpoch: asked };
}

/** A purchase from the wire: a quote's request with the `quoteId` it buys and, optionally, an `idempotencyKey`. */
export function parseAgentOrder(raw: unknown): AgentPurchaseOrder {
  const body = objectOf(raw);
  if (typeof body.quoteId !== 'string' || !/^[0-9a-f]{64}$/.test(body.quoteId)) {
    throw new PlanError('quoteId must be the id of a quote: ask for a quote first, and buy it with the user\'s yes');
  }
  const key = body.idempotencyKey;
  if (key !== undefined && (typeof key !== 'string' || !IDEMPOTENCY_KEY.test(key))) {
    throw new PlanError('idempotencyKey must be 1 to 128 letters, digits or ._:-');
  }
  return { ...parseAgentPurchase(body), quoteId: body.quoteId, ...(key !== undefined ? { idempotencyKey: key } : {}) };
}

export interface AgentRefusalView {
  code: string;
  args: string[];
  detail: string;
}

/** A quote, as the node API returns it: amounts are decimal strings of wei with `…Trac` siblings, times chain seconds. */
export interface AgentQuote {
  quoteId: string;
  epoch: number;
  running: boolean;
  startsAt: number;
  endsAt: number;
  /** The last time a call can start in the epoch: the sellers' stop time, less the time a call may take. */
  callsUntil: number;
  kind: 'fund' | 'top-up';
  subscriptionId: string;
  serviceId: string;
  model: string;
  serviceClass: 'inference' | 'query';
  maxPricePerUnit: string;
  maxPricePerUnitTrac: string;
  sellers: Array<{ seller: number; pricePerUnit: string; pricePerUnitTrac: string }>;
  /** What the subscription holds for the service before the purchase. */
  budgetBefore: string;
  budgetBeforeTrac: string;
  value: string;
  valueTrac: string;
  cost: string;
  costTrac: string;
  discountBps: number;
  source: FundingSourceWire;
  agentSpending: { maxSpendPerEpoch: string; maxSpendPerEpochTrac: string; spent: string; spentTrac: string; left: string; leftTrac: string };
  notice: string;
  refusal?: AgentRefusalView;
}

/** A purchase made, as the node API returns it; `repeated` when it is the first answer to its key, again. */
export interface AgentPurchase {
  idempotencyKey: string;
  repeated: boolean;
  epoch: number;
  kind: 'fund' | 'top-up';
  subscriptionId: string;
  serviceId: string;
  value: string;
  valueTrac: string;
  cost: string;
  costTrac: string;
  /** `null` when the chain showed the purchase but not by which transaction. */
  txHash: string | null;
  blockNumber: number | null;
  notice: string;
}

type SentRecord = {
  type: 'sent'; key: string; request: string; epoch: number; kind: 'fund' | 'top-up';
  subscriptionId: string; serviceId: string; before: string; value: string; cost: string;
};
type DoneRecord = { type: 'done'; key: string; txHash: string | null; blockNumber: number | null };
type PurchaseRecord = SentRecord | DoneRecord | { type: 'refused'; key: string };
type KeptPurchase = { sent: SentRecord; done?: Omit<DoneRecord, 'type' | 'key'> };

/** A quote with what its purchase sends. */
interface Priced {
  quote: AgentQuote;
  service: PlannedService;
  source: FundingSource;
}

const iso = (seconds: number) => new Date(seconds * 1_000).toISOString();
const trac = (wei: bigint) => ethers.formatEther(wei);
const sameSource = (a: FundingSource, b: FundingSource) =>
  a.kind === b.kind && (a.kind === 'wallet' || a.accountId === (b as { accountId: bigint }).accountId);
const sourceOfSubscription = (s: Subscription): FundingSource => (s.accountId === 0n ? { kind: 'wallet' } : { kind: 'account', accountId: s.accountId });
/** Refusals that may follow a send: the purchase may have gone. */
const OUTCOME_UNKNOWN = new Set(['TopUpOutcomeUnknown', 'IdempotencyKeyReused']);

/** Whether a purchase that failed with `err` surely bought nothing: refused by the checks, or as `addedNothing` says. */
function sentNothing(err: unknown): boolean {
  if (err instanceof MarketplaceRefusal) return !OUTCOME_UNKNOWN.has(err.code);
  return addedNothing(err);
}

/** A refusal from the buyer's checks, said so an agent can tell the user what would change it. */
function explained(refusal: { code: string; args: string[] }, epoch?: number): AgentRefusalView {
  const [a = '', b = '', c = ''] = refusal.args;
  const its = epoch === undefined ? "the epoch's subscription" : `epoch ${epoch}'s subscription`;
  const say: Record<string, () => string> = {
    ERC20InsufficientBalance: () => `the buyer wallet ${a} holds ${trac(BigInt(b || '0'))} TRAC and the purchase needs ${trac(BigInt(c || '0'))} TRAC; send TRAC to the buyer wallet, or buy less`,
    SubscriptionAlreadyFunded: () => `${its} was funded meanwhile; ask for a new quote`,
    SubscriptionEnded: () => `${its} has ended; buy the next epoch`,
    QueryInferencePaused: () => 'the marketplace contracts are paused; try again later',
    QueryInferenceNotActive: () => `the marketplace is active on this chain from epoch ${a} on`,
    InvalidFundingRequest: () => (a === 'budgetCount' ? `${its} holds as many services as it can` : 'the chain does not take this funding'),
    LimitExceeded: () => `the account's grant to the buyer wallet allows ${trac(BigInt(b || '0'))} TRAC per epoch, and this would bring it to ${trac(BigInt(c || '0'))} TRAC; buy less, or the account's owner raises the limit`,
    InsufficientAllowance: () => (refusal.args[4] === BASE_CAPPED
      ? `the account has ${trac(BigInt(refusal.args[3] ?? '0'))} TRAC left for services in this window, its base capped per window; buy less, wait for the next window, or the account's owner tops it up`
      : `the account has ${trac(BigInt(refusal.args[3] ?? '0'))} TRAC left to spend in this window; buy less`),
  };
  const detail = say[refusal.code]?.() ?? `the chain would refuse it: ${refusal.code}(${refusal.args.join(', ')})`;
  return { code: refusal.code, args: refusal.args, detail };
}

/**
 * The refusal an agent's request met, with a sentence that says what to change, and the quote as it stands when
 * one was made: an `AgentRefusal`, or a refusal of the buyer's checks or the contracts; `null` for any other error.
 */
export function agentRefusalOf(err: unknown): (AgentRefusalView & { quote?: AgentQuote }) | null {
  if (err instanceof AgentRefusal) return { code: err.code, args: [...err.args], detail: err.detail, ...(err.quote ? { quote: err.quote } : {}) };
  const refusal = refusalOf(err);
  return refusal ? explained(refusal) : null;
}

/** The purchases of the node's agents: their quotes, and each purchase sent at most once for its key. */
export class AgentPurchases {
  private readonly journal: Journal<PurchaseRecord>;
  private kept: Promise<Map<string, KeptPurchase>> | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly buyer: Buyer) {
    this.journal = new Journal(join(buyer.store.dir, AGENT_PURCHASES_FILE));
  }

  /** What agents' purchases sent for `epoch` cost, those whose outcome is not known included. */
  async spentOn(epoch: number): Promise<bigint> {
    let spent = 0n;
    for (const k of (await this.keptNow()).values()) if (k.sent.epoch === epoch) spent += BigInt(k.sent.cost);
    return spent;
  }

  /** A quote: what the purchase would send and cost, and the refusal it would meet now. Sends nothing. */
  async quote(gateway: Gateway, settings: AgentSettings, request: AgentPurchaseRequest): Promise<AgentQuote> {
    return (await this.priced(gateway, settings, request)).quote;
  }

  /** Buy what `order` names, if its quote still holds; once for its key. */
  async buy(gateway: Gateway, settings: AgentSettings, order: AgentPurchaseOrder): Promise<AgentPurchase> {
    const key = order.idempotencyKey ?? order.quoteId;
    const request = JSON.stringify({ serviceId: order.serviceId, value: order.value.toString(), epoch: order.epoch });
    return this.exclusive(async () => {
      const keys = await this.keptNow();
      const kept = keys.get(key);
      if (kept) return this.repeat(keys, key, kept, request);
      if (!settings.buying) throw new AgentRefusal('AgentBuyingOff', [], BUYING_OFF);
      const { quote, service, source } = await this.holding(gateway, settings, order);
      const sent: SentRecord = {
        type: 'sent', key, request, epoch: quote.epoch, kind: quote.kind, subscriptionId: quote.subscriptionId,
        serviceId: quote.serviceId, before: quote.budgetBefore, value: quote.value, cost: quote.cost,
      };
      // Checked again in the buyer's queue once nothing but the send is left, and recorded only then: while it waited
      // there behind the buyer's other writes, its epoch may have started or come close to its end.
      const beforeSend = async () => {
        await this.holding(gateway, settings, order);
        await this.record(keys, sent);
      };
      let done: KeyedTopUp;
      try {
        if (quote.kind === 'fund') {
          const funded = await this.buyer.fund({ epoch: quote.epoch, source, services: [service] }, beforeSend);
          done = { txHash: funded.hash, blockNumber: funded.blockNumber };
        } else {
          // Its own key in the buyer's top-up journal: one the node API's callers cannot name, as theirs start with a
          // letter or a digit.
          done = await this.buyer.topUpOnce(quote.subscriptionId, [service], `_agent:${key}`, beforeSend);
        }
      } catch (err) {
        // A refusal before its record sent nothing and left nothing to free.
        if (keys.has(key) && sentNothing(err)) await this.record(keys, { type: 'refused', key });
        throw err;
      }
      await this.record(keys, { type: 'done', key, ...done });
      return answerOf(key, sent, done, false);
    });
  }

  /** A key seen before: its first answer, or, when that was lost, what the chain shows. Never sent again. */
  private async repeat(keys: Map<string, KeptPurchase>, key: string, kept: KeptPurchase, request: string): Promise<AgentPurchase> {
    if (kept.sent.request !== request) {
      throw new AgentRefusal('IdempotencyKeyReused', [key], `idempotency key ${key} names another purchase; buy with a key of its own`);
    }
    if (kept.done) return answerOf(key, kept.sent, kept.done, true);
    if (!(await this.shows(kept.sent))) {
      throw new AgentRefusal('PurchaseOutcomeUnknown', [key],
        `the node sent this purchase and does not know yet whether it went through; it is never sent again under this key, and it counts against what agents may spend on epoch ${kept.sent.epoch} until that epoch ends. Check the budget before buying again`);
    }
    const done = { txHash: null, blockNumber: null };
    await this.record(keys, { type: 'done', key, ...done });
    return answerOf(key, kept.sent, done, true);
  }

  /** The quote of `order` now, refused unless nothing refuses it and it is the quote the order buys. */
  private async holding(gateway: Gateway, settings: AgentSettings, order: AgentPurchaseOrder): Promise<Priced> {
    const priced = await this.priced(gateway, settings, order);
    const { quote } = priced;
    if (quote.refusal) throw new AgentRefusal(quote.refusal.code, quote.refusal.args, quote.refusal.detail, quote);
    if (quote.quoteId !== order.quoteId) {
      throw new AgentRefusal('QuoteChanged', [order.quoteId, quote.quoteId],
        'what this purchase would send or cost changed since its quote; show the user the new quote, and buy it only with their yes', quote);
    }
    return priced;
  }

  /** Whether the chain shows a purchase sent: the subscription's budget for its service at least what it held, plus its value. */
  private async shows(sent: SentRecord): Promise<boolean> {
    const chain = this.buyer.chain;
    if (!(await chain.subscriptionExists(sent.subscriptionId))) return false;
    const budget = (await chain.getBudgets(sent.subscriptionId)).find((b) => b.serviceId.toLowerCase() === sent.serviceId);
    return (budget?.value ?? 0n) >= BigInt(sent.before) + BigInt(sent.value);
  }

  /** The quote of `request` against the chain and the offers now, with the first refusal it meets. */
  private async priced(gateway: Gateway, settings: AgentSettings, request: AgentPurchaseRequest): Promise<Priced> {
    const chain = this.buyer.chain;
    const times = await chain.getEpochTimes();
    const epoch = request.epoch === 'next' ? times.epoch + 1 : request.epoch === 'current' ? times.epoch : request.epoch;
    if (epoch !== times.epoch && epoch !== times.epoch + 1) {
      throw new AgentRefusal('EpochNotOpen', [String(epoch), String(times.epoch)],
        `the node can buy only the running epoch (${times.epoch}) or the next one (${times.epoch + 1}), not epoch ${epoch}`);
    }
    const running = epoch === times.epoch;
    const startsAt = running ? times.startsAt : times.endsAt;
    const endsAt = running ? times.endsAt : times.endsAt + (times.endsAt - times.startsAt);
    const callsUntil = endsAt - DEFAULT_STOP_SERVING_SECONDS - MIN_REQUEST_SECONDS;
    const offers = (await liveOffers(gateway, [epoch]))
      .filter((o) => o.serviceId === request.serviceId)
      .sort((x, y) => (x.pricePerUnit < y.pricePerUnit ? -1 : x.pricePerUnit > y.pricePerUnit ? 1 : 0));
    if (offers.length === 0) {
      throw new AgentRefusal('ServiceNotOffered', [request.serviceId, String(epoch)],
        `no seller offers service ${request.serviceId} in epoch ${epoch}; find the services on offer, and buy one of those`);
    }
    const subscriptionId = subscriptionIdOf(this.buyer.buyerWallet, epoch);
    const subscription = await chain.getSubscription(subscriptionId);
    const stored = subscription ? (await chain.getBudgets(subscriptionId)).find((b) => b.serviceId.toLowerCase() === request.serviceId) : undefined;
    const service: PlannedService = {
      serviceId: request.serviceId,
      serviceClass: stored?.serviceClass ?? offers[0]!.serviceClass,
      value: request.value,
      maxPricePerUnit: stored?.maxPricePerUnit ?? offers[offers.length - 1]!.pricePerUnit,
    };
    const source = subscription ? sourceOfSubscription(subscription) : settings.source;
    const check = subscription
      ? await this.buyer.dryRunTopUp(subscriptionId, [service])
      : await this.buyer.dryRun({ epoch, source, services: [service] });
    const spent = await this.spentOn(epoch);
    const kind = subscription ? 'top-up' : 'fund';
    const before = stored?.value ?? 0n;
    const quoteId = createHash('sha256').update(JSON.stringify({
      buyer: this.buyer.buyerWallet, epoch, kind, subscriptionId, serviceId: service.serviceId, serviceClass: service.serviceClass,
      value: service.value.toString(), maxPricePerUnit: service.maxPricePerUnit.toString(), source: sourceToWire(source),
      cost: check.cost.toString(), before: before.toString(),
    })).digest('hex');
    const left = settings.maxSpendPerEpoch > spent ? settings.maxSpendPerEpoch - spent : 0n;
    const quote: AgentQuote = {
      quoteId, epoch, running, startsAt, endsAt, callsUntil, kind, subscriptionId,
      serviceId: service.serviceId,
      model: offers[0]!.model,
      serviceClass: service.serviceClass === SERVICE_CLASS_QUERY ? 'query' : 'inference',
      ...amount('maxPricePerUnit', service.maxPricePerUnit),
      sellers: offers.map((o) => ({ seller: Number(o.seller), ...amount('pricePerUnit', o.pricePerUnit) })),
      ...amount('budgetBefore', before),
      ...amount('value', service.value),
      ...amount('cost', check.cost),
      discountBps: check.discountBps,
      source: sourceToWire(source),
      agentSpending: { ...amount('maxSpendPerEpoch', settings.maxSpendPerEpoch), ...amount('spent', spent), ...amount('left', left) },
      notice: '',
    };
    quote.notice = noticeOf(quote, this.buyer.buyerWallet);
    const refusal = ((): AgentRefusalView | undefined => {
      if (!settings.buying) return { code: 'AgentBuyingOff', args: [], detail: BUYING_OFF };
      if (subscription && !sameSource(source, settings.source)) {
        return {
          code: 'AgentSourceMismatch', args: [String(epoch)],
          detail: `epoch ${epoch}'s subscription pays from ${sourceName(source, this.buyer.buyerWallet)}, and agents pay from ${sourceName(settings.source, this.buyer.buyerWallet)}; the node operator can add to it, or name its source in marketplace.agents.source ${RESTART}`,
        };
      }
      if (running && !request.userAskedForRunningEpoch) {
        return {
          code: 'RunningEpochNotAsked', args: [String(epoch)],
          detail: `epoch ${epoch} is running now; pay for it only when the user asked to pay for the running epoch, and say so with userAskedForRunningEpoch, or buy the next epoch (${epoch + 1})`,
        };
      }
      if (running && endsAt - times.now < RENEWAL_MIN_SECONDS) {
        return {
          code: 'EpochEnding', args: [String(epoch), String(endsAt)],
          detail: `epoch ${epoch} ends at ${iso(endsAt)}, too soon to pay for it (calls stop at ${iso(callsUntil)}); buy the next epoch (${epoch + 1})`,
        };
      }
      if (stored && stored.maxPricePerUnit < offers[0]!.pricePerUnit) {
        return {
          code: 'PriceCapBelowOffers', args: [String(epoch), stored.maxPricePerUnit.toString(), offers[0]!.pricePerUnit.toString()],
          detail: `epoch ${epoch}'s subscription caps this service at ${stored.maxPricePerUnit} wei per unit, below every seller's price (from ${offers[0]!.pricePerUnit} wei); value added to it could not be spent`,
        };
      }
      if (check.refusal) return explained(check.refusal, epoch);
      if (spent + check.cost > settings.maxSpendPerEpoch) {
        return {
          code: 'AgentSpendCapReached', args: [String(epoch), settings.maxSpendPerEpoch.toString(), spent.toString(), check.cost.toString()],
          detail: `agents may spend ${trac(settings.maxSpendPerEpoch)} TRAC on epoch ${epoch}, have spent ${trac(spent)} TRAC, and this costs ${trac(check.cost)} TRAC; buy at most ${trac(left)} TRAC, or the node operator raises marketplace.agents.maxSpendPerEpoch ${RESTART}`,
        };
      }
      return undefined;
    })();
    if (refusal) quote.refusal = refusal;
    return { quote, service, source };
  }

  /** The records, read once; those of an epoch already ended are dropped, the journal rewritten without them. */
  private keptNow(): Promise<Map<string, KeptPurchase>> {
    if (!this.kept) {
      const loading = (async () => {
        const kept = new Map<string, KeptPurchase>();
        for (const r of await this.journal.read()) apply(kept, r);
        const { epoch } = await this.buyer.chain.getEpochTimes();
        const live = new Map([...kept].filter(([, k]) => k.sent.epoch >= epoch));
        if (live.size < kept.size) {
          await this.journal.replace([...live.values()].flatMap((k): PurchaseRecord[] => [
            k.sent, ...(k.done ? [{ type: 'done' as const, key: k.sent.key, ...k.done }] : []),
          ]));
        }
        return live;
      })();
      loading.catch(() => {
        if (this.kept === loading) this.kept = undefined;
      });
      this.kept = loading;
    }
    return this.kept;
  }

  /** A record: on disk, then in `kept`. */
  private async record(kept: Map<string, KeptPurchase>, r: PurchaseRecord): Promise<void> {
    await this.journal.append(r);
    apply(kept, r);
  }

  /** Run `fn` after every purchase before it, so two never pass the cap together. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

/** A record folded into what is kept: sent, answered, or refused before it went (its key free again). */
function apply(kept: Map<string, KeptPurchase>, r: PurchaseRecord): void {
  if (r.type === 'sent') kept.set(r.key, { sent: r });
  else if (r.type === 'refused') kept.delete(r.key);
  else {
    const k = kept.get(r.key);
    if (k) k.done = { txHash: r.txHash, blockNumber: r.blockNumber };
  }
}

function sourceName(source: FundingSource, buyerWallet: string): string {
  return source.kind === 'wallet' ? `the buyer wallet ${buyerWallet}` : `account ${source.accountId}`;
}

/** What a quote says to show the user before they say yes. */
function noticeOf(q: AgentQuote, buyerWallet: string): string {
  const source = q.source.kind === 'wallet' ? `the buyer wallet ${buyerWallet}` : `account ${q.source.accountId}`;
  const what = q.kind === 'fund'
    ? `funds this node's subscription for epoch ${q.epoch} with a budget of ${q.valueTrac} TRAC for ${q.model}`
    : `adds ${q.valueTrac} TRAC for ${q.model} to this node's subscription for epoch ${q.epoch}`;
  const when = q.running
    ? `Epoch ${q.epoch} is running now; calls can use the budget until ${iso(q.callsUntil)}.`
    : `Calls can use the budget from ${iso(q.startsAt)} until ${iso(q.callsUntil)}. It buys epoch ${q.epoch} only, and does not renew.`;
  return `This purchase ${what}. It costs ${q.costTrac} TRAC, paid from ${source}. `
    + `The money goes to epoch ${q.epoch}'s service pool when it is sent, and is not refunded, whether or not the budget is used. ${when}`;
}

function answerOf(key: string, sent: SentRecord, done: Omit<DoneRecord, 'type' | 'key'>, repeated: boolean): AgentPurchase {
  const cost = BigInt(sent.cost);
  return {
    idempotencyKey: key,
    repeated,
    epoch: sent.epoch,
    kind: sent.kind,
    subscriptionId: sent.subscriptionId,
    serviceId: sent.serviceId,
    ...amount('value', BigInt(sent.value)),
    ...amount('cost', cost),
    txHash: done.txHash,
    blockNumber: done.blockNumber,
    notice: `${trac(cost)} TRAC went to epoch ${sent.epoch}'s service pool and is not refunded. The budget is for epoch ${sent.epoch} only.`,
  };
}

const purchases = new WeakMap<Buyer, AgentPurchases>();

/** The buyer's agent purchases: one per buyer, so every request shares its journal and its queue. */
export function agentPurchasesOf(buyer: Buyer): AgentPurchases {
  let kept = purchases.get(buyer);
  if (!kept) {
    kept = new AgentPurchases(buyer);
    purchases.set(buyer, kept);
  }
  return kept;
}
