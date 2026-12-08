// SPDX-License-Identifier: Apache-2.0

/**
 * The buyer (OT-RFC-27): it funds subscriptions from the buyer wallet, out of
 * that wallet's TRAC or a Conviction Account that granted it, and keeps the
 * standing plan funded.
 *
 * - **Checks before sending.** A funding or top-up is checked first against
 *   what the chain says now: the pool is live, the epoch is the current one or
 *   the next, and for a wallet, its TRAC covers the value. For an account, the
 *   checks of the contracts, in their order: the account can pay for services
 *   (not expired, no treasury wired, and not scheduled in full unless
 *   `ServiceSubscriptions` 1.4.0 or later and `PublishingConviction` 10.4.0
 *   or later are registered), service spending is on, the
 *   grant to the buyer wallet is live and lasts past the subscription's start,
 *   the cost fits the grant's limit, and it fits the billing window's allowance
 *   (for an account scheduled in full, its base up to the cap per window, and
 *   its top-up buffer). A refusal is a
 *   `MarketplaceRefusal` named after
 *   the contract error it stands for. The send then simulates the transaction
 *   before signing it, so a refusal the checks missed is still never sent. A
 *   caller's own checks (`beforeSend`) run in the buyer's queue once nothing
 *   but the send is left, so no other funding or top-up comes between them.
 * - **Session keys.** Each subscription gets a fresh session key, stored
 *   encrypted before its funding is sent.
 * - **The job.** At every tick the buyer decides from the chain alone: it funds
 *   the current epoch when it has no subscription, funds the next one within
 *   `prefundLeadSeconds` of the boundary, and tops up a subscription with the
 *   plan's services it lacks. It funds or tops up the epoch under way only
 *   while enough of it is left (`renewsEpochUnderWay`): a subscription costs
 *   its full value however little of its epoch is left. A plan saved from an
 *   epoch on (`fromEpoch`) funds nothing before that epoch, and leaves an epoch
 *   already funded as it is, paid under the plan before it; a plan without one
 *   is in force at once (`renewsEpoch`, `upgradeOf`). A crash or a failed send
 *   heals at the next tick, since a buyer has one subscription per epoch. A
 *   renewal that fails raises an alert, once per epoch and refusal code. Ticks,
 *   plan changes and plans put in force at once decide one at a time
 *   (`planDecision`), so no tick acts on a plan a change is replacing, and no
 *   change saves its plan over one saved while it was under way; and a tick
 *   reads a subscription's budgets in the buyer's queue, once the fundings and
 *   top-ups before it are done, so it never adds a service one of them added.
 * - **Top-ups once per key.** A top-up sent with a key (`topUpOnce`) is sent
 *   at most once for that key: a repeat gets the first answer. Its cost, what
 *   its transaction paid, is kept with the key (`topUpOnceWithCost`), so a
 *   repeat names the same cost. One whose answer was lost, by an error after
 *   its transaction may have gone or a restart, is never sent again: a repeat
 *   reads the subscription, and answers that it went through once its budgets
 *   show it, at the cost its checks found in the buyer's queue just before it
 *   was sent, or that its outcome is still unknown (`TopUpOutcomeUnknown`).
 *   One that went, or that a repeat found on chain, whose answer cannot be
 *   recorded is refused as `TopUpNotRecorded`, naming it: its key stays sent,
 *   so a repeat reads the subscription and sends nothing twice.
 *   One refused before it went (its checks, or the contract in simulation)
 *   leaves the key free for a repeat. The keys of a subscription are kept
 *   until its epoch ends, when a top-up is refused anyway. A key sent with
 *   `keepAfterEpoch`, for a request that names its subscription as the running
 *   epoch's (a plan change's addition), is kept for good: a repeat of that
 *   request in a later epoch names another subscription, and is refused as a
 *   reused key, never sent there. A key that a top-up without
 *   `keepAfterEpoch` used first is refused to such a request, as a reused key
 *   too: it ends with its epoch.
 *
 * Every funding is bounded by the plan, which names each epoch's budgets and
 * the last epoch to fund; by the grant's limit and expiry for an account; and
 * by the buyer wallet's TRAC for a wallet. The wallet's allowance to
 * `ServiceSubscriptionsWallet`, when short, is raised to what the plan needs
 * through its last epoch.
 */
import { join } from 'node:path';
import { ethers } from 'ethers';
import {
  HubContractNotFoundError,
  enrichEvmError,
  subscriptionIdOf,
  type EpochTimes,
  type MarketplaceChainAdapter,
  type ServiceBudget,
  type Subscription,
  type SubscriptionFunding,
  type SubscriptionTopUp,
  type V10PublishingConvictionAccountInfo,
} from '@origintrail-official/dkg-chain';
import type { ResolvedMarketplaceConfig } from './config.js';
import { Journal } from './journal.js';
import { budgetsOf, planDigestOf, planFunds, readablePlan, serviceToWire, valueOf, type FundingSource, type PlannedService, type StandingPlan } from './plan.js';
import type { BuyerStore } from './store.js';

/**
 * The share of an epoch, and the least time, that must be left of the epoch under way for the renewal job to fund
 * it or add to it. A subscription costs its full value however little of its epoch is left, and calls stop a few
 * minutes before the end (the sellers' 180 s, and the gateway's margin before that); closer to the end the job
 * waits for the next epoch, which it prefunds `prefundLeadSeconds` ahead.
 */
export const RENEWAL_MIN_SHARE = 0.25;
export const RENEWAL_MIN_SECONDS = 900;

/** Whether the renewal job funds, or adds to, the epoch under way at `times`. */
export function renewsEpochUnderWay(times: EpochTimes): boolean {
  const left = times.endsAt - times.now;
  return left >= Math.max(RENEWAL_MIN_SECONDS, (times.endsAt - times.startsAt) * RENEWAL_MIN_SHARE);
}

/**
 * Whether the renewal job funds `epoch`, or adds to it, while the chain is at `times`: an epoch the plan funds, the
 * one under way only while enough of it is left. The job, the plan's next renewal and its schedule all ask this.
 */
export function renewsEpoch(plan: StandingPlan, epoch: number, times: EpochTimes): boolean {
  return planFunds(plan, epoch) && (epoch !== times.epoch || renewsEpochUnderWay(times));
}

/**
 * What the renewal job adds to a funded subscription whose budgets are `budgets`: the plan's services it lacks, for a
 * plan in force at once. A plan saved from an epoch on adds nothing: an epoch funded before keeps what it has.
 */
export function upgradeOf(plan: StandingPlan, budgets: readonly { serviceId: string }[]): PlannedService[] {
  if (plan.fromEpoch !== undefined) return [];
  return plan.services.filter((s) => !budgets.some((b) => b.serviceId.toLowerCase() === s.serviceId));
}

/** What a top-up sent with a key answers: its transaction, or none when the chain showed it went through but not by which. */
export interface KeyedTopUp {
  txHash: string | null;
  blockNumber: number | null;
}

/**
 * A keyed top-up's answer with its cost (`topUpOnceWithCost`): what its transaction paid, or, when the chain showed it
 * went through but not by which, what its checks found in the buyer's queue just before it was sent. Null for a top-up
 * recorded before its key kept a cost.
 */
export interface CostedTopUp extends KeyedTopUp {
  cost: bigint | null;
}

/**
 * The record of a top-up's key: sent (with the budgets before it, the cost its checks found, and whether it outlives
 * its epoch), answered (with what its transaction paid), or refused before it went. A record written before keys kept
 * a cost has none.
 */
type TopUpRecord =
  | { type: 'sent'; key: string; request: string; subscriptionId: string; epoch: number; before: Record<string, string>; cost?: string; keepAfterEpoch?: true }
  | { type: 'done'; key: string; txHash: string | null; blockNumber: number | null; cost?: string }
  | { type: 'refused'; key: string };

/** A key's answer as its record keeps it. */
type TopUpDone = Omit<Extract<TopUpRecord, { type: 'done' }>, 'type' | 'key'>;

/** What the node knows of a key: the request it names, its epoch, budgets before it and cost, whether it outlives its epoch, and its answer once known. */
type TopUpKey = { request: string; subscriptionId: string; epoch: number; before: Record<string, string>; cost?: string; keepAfterEpoch?: true; done?: TopUpDone };

/** A refusal the buyer's checks found, named after the contract error it stands for. */
export class MarketplaceRefusal extends Error {
  constructor(readonly code: string, readonly args: readonly string[] = []) {
    super(`${code}(${args.join(', ')})`);
    this.name = 'MarketplaceRefusal';
  }
}

/**
 * A keyed top-up that went, or that a repeat of its key found on chain, whose answer could not be recorded
 * (`topUpOnceWithCost`): it names the top-up, and its key stays sent, so a repeat reads the subscription and sends
 * nothing twice. Its message is the recording's error's.
 */
export class TopUpNotRecorded extends Error {
  constructor(readonly topUp: CostedTopUp, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'TopUpNotRecorded';
  }
}

/** The code and arguments of a refusal or a contract revert; `null` for any other error. */
export function refusalOf(err: unknown): { code: string; args: string[] } | null {
  if (err instanceof MarketplaceRefusal) return { code: err.code, args: [...err.args] };
  const name = enrichEvmError(err);
  if (!name) return null;
  const args = (err as { revert?: { args?: ArrayLike<unknown> } }).revert?.args;
  return { code: name, args: args ? Array.from(args, String) : [] };
}

export interface FundingRequest {
  epoch: number;
  source: FundingSource;
  services: PlannedService[];
}

export interface FundingCheck {
  epoch: number;
  source: FundingSource;
  value: bigint;
  cost: bigint;
  discountBps: number;
  refusal?: { code: string; args: string[] };
}

export interface BuyerAlert {
  epoch: number;
  code: string;
  message: string;
}

export interface BuyerDeps {
  chain: MarketplaceChainAdapter;
  store: BuyerStore;
  config: ResolvedMarketplaceConfig;
  /** The node's operational wallets, which it can send from; by default the buyer wallet alone. */
  nodeWallets?: readonly string[];
  /** Told of each renewal that fails, once per epoch and refusal code. */
  onAlert?: (alert: BuyerAlert) => void;
  log?: (message: string) => void;
}

export class Buyer {
  readonly chain: MarketplaceChainAdapter;
  readonly store: BuyerStore;
  readonly config: ResolvedMarketplaceConfig;
  readonly nodeWallets: readonly string[];
  /** The last renewal outcome per epoch: `null` for success. */
  readonly renewals = new Map<number, { at: number; refusal: { code: string; args: string[] } | null }>();
  private queue: Promise<unknown> = Promise.resolve();
  private planQueue: Promise<unknown> = Promise.resolve();
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking: Promise<void> | undefined;
  /** The keys of top-ups sent with one, in `top-ups.jsonl` beside the plan. */
  private readonly topUpLog: Journal<TopUpRecord>;
  private topUpKeys: Promise<Map<string, TopUpKey>> | undefined;

  constructor(private readonly deps: BuyerDeps) {
    this.chain = deps.chain;
    this.store = deps.store;
    this.config = deps.config;
    this.nodeWallets = (deps.nodeWallets ?? [deps.config.buyerWallet]).map((w) => ethers.getAddress(w));
    this.topUpLog = new Journal(join(deps.store.dir, 'top-ups.jsonl'));
  }

  get buyerWallet(): string {
    return this.config.buyerWallet;
  }

  /** Writes `message` to the node's log, as the buyer writes its own lines. */
  log(message: string): void {
    this.deps.log?.(`[marketplace] ${message}`);
  }

  // ------------------------------------------------------------- fundings

  /** A dry run: what a funding would cost, and the refusal it would meet, without sending anything. */
  async dryRun(request: FundingRequest): Promise<FundingCheck> {
    return this.check(request, await this.chain.getEpochTimes());
  }

  /**
   * Fund the buyer's subscription for `request.epoch`. `beforeSend` runs in the buyer's queue once nothing but the
   * send is left: checks of the caller's own, which stop the send by throwing.
   */
  async fund(request: FundingRequest, beforeSend?: () => Promise<void>): Promise<SubscriptionFunding> {
    return this.exclusive(async () => {
      const check = await this.check(request, await this.chain.getEpochTimes());
      if (check.refusal) throw new MarketplaceRefusal(check.refusal.code, check.refusal.args);
      const subscriptionId = subscriptionIdOf(this.buyerWallet, request.epoch);
      const sessionKey = (await this.store.sessionKeyFor(subscriptionId)).address;
      const budgets = budgetsOf(request.services);
      const planDigest = planDigestOf(request.epoch, this.buyerWallet, budgets);
      const from = { from: this.buyerWallet };
      if (request.source.kind === 'wallet') await this.ensureAllowance(check.value, request.epoch);
      await beforeSend?.();
      const funded = request.source.kind === 'wallet'
        ? await this.chain.fundFromWallet({ epoch: request.epoch, sessionKey, planDigest, budgets }, from)
        : await this.chain.fundFromAccount({ accountId: request.source.accountId, epoch: request.epoch, sessionKey, planDigest, budgets }, from);
      // Where reading what landed for it starts; without it, reading starts at the settlement's deployment.
      await this.store.recordFunding(funded.subscriptionId, funded.blockNumber).catch((err: unknown) => {
        this.deps.log?.(`[marketplace] the funding block of ${funded.subscriptionId} was not kept: ${err instanceof Error ? err.message : String(err)}`);
      });
      return funded;
    });
  }

  /**
   * A dry run of a top-up: what adding `services` would cost, and the refusal
   * it would meet, without sending anything. A subscription that is not found
   * or not the buyer's is refused, as the top-up is.
   */
  async dryRunTopUp(subscriptionId: string, services: PlannedService[]): Promise<FundingCheck> {
    return (await this.topUpCheck(subscriptionId, services)).check;
  }

  /**
   * Add `services` to the buyer's subscription: value to the budgets it has,
   * and the services it lacks as new budgets. A service it has keeps its class
   * and price cap.
   */
  async topUp(subscriptionId: string, services: PlannedService[]): Promise<SubscriptionTopUp> {
    return this.exclusive(() => this.sendTopUp(subscriptionId, services));
  }

  /**
   * A top-up sent at most once for `key` (the module comment's "Top-ups once per key"). A key that names another
   * request is refused with `IdempotencyKeyReused`. `beforeSend` is as for `fund`, and runs before the key is recorded
   * as sent: a refusal there leaves the key free. `keepAfterEpoch` keeps the key after its subscription's epoch ends,
   * for a caller that chose the subscription as the running epoch's; a key sent before without it is refused to such a
   * caller (`IdempotencyKeyReused`).
   */
  async topUpOnce(
    subscriptionId: string,
    services: PlannedService[],
    key: string,
    beforeSend?: () => Promise<void>,
    options: { keepAfterEpoch?: boolean } = {},
  ): Promise<KeyedTopUp> {
    const { txHash, blockNumber } = await this.topUpOnceWithCost(subscriptionId, services, key, beforeSend, options);
    return { txHash, blockNumber };
  }

  /** `topUpOnce`, answered with the top-up's cost too (`CostedTopUp`): a repeat of the key names the same cost. */
  async topUpOnceWithCost(
    subscriptionId: string,
    services: PlannedService[],
    key: string,
    beforeSend?: () => Promise<void>,
    options: { keepAfterEpoch?: boolean } = {},
  ): Promise<CostedTopUp> {
    const id = subscriptionId.toLowerCase();
    const request = JSON.stringify({ subscriptionId: id, services: [...services].sort(byServiceId).map(serviceToWire) });
    return this.exclusive(async () => {
      const keys = await this.topUpKeysNow();
      const kept = keys.get(key);
      // A key sent to end with its epoch is not one to keep after it: it would be free again in a later epoch.
      if (kept && (kept.request !== request || (options.keepAfterEpoch === true && kept.keepAfterEpoch !== true))) {
        throw new MarketplaceRefusal('IdempotencyKeyReused', [key]);
      }
      if (kept?.done) return costedTopUpOf(kept.done);
      if (kept) {
        // Sent before, and its answer lost: never sent again. The budgets say whether it went through; its cost is the
        // one its checks found before it was sent.
        if (!(await this.showsTopUp(id, kept.before, services))) throw new MarketplaceRefusal('TopUpOutcomeUnknown', [key]);
        const done: TopUpDone = { txHash: null, blockNumber: null, ...(kept.cost !== undefined ? { cost: kept.cost } : {}) };
        return this.recordAnswer(keys, key, done);
      }
      let sent: SubscriptionTopUp;
      try {
        sent = await this.sendTopUp(id, services, async (epoch, stored, cost) => {
          await beforeSend?.();
          await this.recordTopUp(keys, {
            type: 'sent', key, request, subscriptionId: id, epoch,
            before: Object.fromEntries(stored.map((b) => [b.serviceId.toLowerCase(), b.value.toString()])),
            cost: cost.toString(),
            ...(options.keepAfterEpoch ? { keepAfterEpoch: true as const } : {}),
          });
        });
      } catch (err) {
        // A revert (in simulation, or mined) added nothing: the key is free again. Any other error leaves it sent.
        if (keys.has(key) && enrichEvmError(err)) await this.recordTopUp(keys, { type: 'refused', key });
        throw err;
      }
      const done: TopUpDone = { txHash: sent.hash, blockNumber: sent.blockNumber, cost: sent.cost.toString() };
      return this.recordAnswer(keys, key, done);
    });
  }

  // ------------------------------------------------------------------ job

  /**
   * Run `fn` after every plan decision before it: the job's ticks, plan changes (`changePlan`) and plans put in force at
   * once (`savePlan`) go one at a time, so a change that adds to the running epoch and then saves its plan is never split
   * by a tick acting on the plan it replaces, nor by a plan saved that its own would replace. Their fundings and top-ups
   * still go through the buyer's queue, with every other.
   */
  planDecision<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.planQueue.then(fn, fn);
    this.planQueue = run.catch(() => undefined);
    return run;
  }

  /** Fund, prefund and top up as the plan says and the chain shows, as one plan decision (`planDecision`). */
  async tick(): Promise<void> {
    return this.planDecision(async () => {
      const plan = await this.store.readPlan();
      if (!plan?.renew || plan.renewUntilEpoch === undefined) return;
      const times = await this.chain.getEpochTimes();
      const left = times.endsAt - times.now;
      const epochs = left <= this.config.prefundLeadSeconds ? [times.epoch, times.epoch + 1] : [times.epoch];
      for (const epoch of epochs) {
        if (!renewsEpoch(plan, epoch, times)) continue;
        try {
          await this.renew(plan, epoch);
          this.renewals.set(epoch, { at: times.now, refusal: null });
        } catch (err) {
          this.renewalFailed(epoch, times.now, err);
        }
      }
    });
  }

  start(): void {
    if (this.timer) return;
    const run = () => {
      if (this.ticking) return;
      this.ticking = this.tick()
        .catch((err: unknown) => this.deps.log?.(`[marketplace] buyer tick failed: ${err instanceof Error ? err.message : String(err)}`))
        .finally(() => { this.ticking = undefined; });
    };
    run();
    this.timer = setInterval(run, this.config.tickSeconds * 1_000);
    this.timer.unref?.();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    await this.ticking;
  }

  // ------------------------------------------------------------- internal

  private async renew(plan: StandingPlan, epoch: number): Promise<void> {
    const subscriptionId = subscriptionIdOf(this.buyerWallet, epoch);
    if (!(await this.chain.subscriptionExists(subscriptionId))) {
      const funded = await this.fund({ epoch, source: plan.source, services: plan.services });
      this.deps.log?.(`[marketplace] funded epoch ${epoch}: subscription ${funded.subscriptionId}, cost ${ethers.formatEther(funded.cost)} TRAC`);
      return;
    }
    // An upgrade: the plan's services that the subscription lacks, for a plan in force at once. The budgets are read in
    // the buyer's queue, once the fundings and top-ups before are done: a service one of them added is not added again.
    const added = await this.exclusive(async () => {
      const missing = upgradeOf(plan, await this.chain.getBudgets(subscriptionId));
      return missing.length === 0 ? undefined : { missing, topUp: await this.sendTopUp(subscriptionId, missing) };
    });
    if (added) this.deps.log?.(`[marketplace] added ${added.missing.length} service(s) to epoch ${epoch}, cost ${ethers.formatEther(added.topUp.cost)} TRAC`);
  }

  private renewalFailed(epoch: number, at: number, err: unknown): void {
    const refusal = refusalOf(err) ?? { code: 'Error', args: [err instanceof Error ? err.message : String(err)] };
    const before = this.renewals.get(epoch)?.refusal;
    this.renewals.set(epoch, { at, refusal });
    // By code alone: the arguments of one reason move (a balance, an RPC error's message).
    if (before?.code === refusal.code) return;
    const message = `the plan's subscription for epoch ${epoch} was not funded: ${refusal.code}(${refusal.args.join(', ')})`;
    this.deps.log?.(`[marketplace] ${message}`);
    this.deps.onAlert?.({ epoch, code: refusal.code, message });
  }

  /** A top-up's checks, then its send; `beforeSend` runs once nothing but the send is left, told the cost the checks found. */
  private async sendTopUp(
    subscriptionId: string,
    services: PlannedService[],
    beforeSend?: (epoch: number, stored: readonly ServiceBudget[], cost: bigint) => Promise<void>,
  ): Promise<SubscriptionTopUp> {
    const { subscription, stored, additions, check } = await this.topUpCheck(subscriptionId, services);
    if (check.refusal) throw new MarketplaceRefusal(check.refusal.code, check.refusal.args);
    const planDigest = planDigestOf(subscription.epoch, this.buyerWallet, merged(stored, additions));
    const from = { from: this.buyerWallet };
    if (check.source.kind === 'wallet') await this.ensureAllowance(check.value, subscription.epoch);
    await beforeSend?.(subscription.epoch, stored, check.cost);
    return check.source.kind === 'wallet'
      ? this.chain.topUpFromWallet(subscriptionId, additions, planDigest, from)
      : this.chain.topUpFromAccount(subscriptionId, additions, planDigest, from);
  }

  /** Whether the subscription's budgets show `services` added to what they held `before`. */
  private async showsTopUp(subscriptionId: string, before: Record<string, string>, services: readonly PlannedService[]): Promise<boolean> {
    const now = new Map((await this.chain.getBudgets(subscriptionId)).map((b) => [b.serviceId.toLowerCase(), b.value]));
    return services.every((s) => {
      const id = s.serviceId.toLowerCase();
      return (now.get(id) ?? 0n) >= BigInt(before[id] ?? '0') + s.value;
    });
  }

  /**
   * The top-up keys, read once. Those of a subscription whose epoch has ended are dropped, the journal rewritten
   * without them: a top-up of it is refused whatever its key. A key kept after its epoch (`keepAfterEpoch`) stays.
   */
  private topUpKeysNow(): Promise<Map<string, TopUpKey>> {
    if (!this.topUpKeys) {
      const loading = (async () => {
        const keys = new Map<string, TopUpKey>();
        for (const r of await this.topUpLog.read()) applyTopUp(keys, r);
        const { epoch } = await this.chain.getEpochTimes();
        const live = new Map([...keys].filter(([, k]) => k.epoch >= epoch || k.keepAfterEpoch === true));
        if (live.size < keys.size) {
          await this.topUpLog.replace([...live].flatMap(([key, k]): TopUpRecord[] => [
            {
              type: 'sent', key, request: k.request, subscriptionId: k.subscriptionId, epoch: k.epoch, before: k.before,
              ...(k.cost !== undefined ? { cost: k.cost } : {}),
              ...(k.keepAfterEpoch ? { keepAfterEpoch: true as const } : {}),
            },
            ...(k.done ? [{ type: 'done' as const, key, ...k.done }] : []),
          ]));
        }
        return live;
      })();
      loading.catch(() => {
        if (this.topUpKeys === loading) this.topUpKeys = undefined;
      });
      this.topUpKeys = loading;
    }
    return this.topUpKeys;
  }

  /** A key's record: on disk, then in `keys`. */
  private async recordTopUp(keys: Map<string, TopUpKey>, r: TopUpRecord): Promise<void> {
    await this.topUpLog.append(r);
    applyTopUp(keys, r);
  }

  /** A key's answer, recorded: one that cannot be is refused as `TopUpNotRecorded`, naming it, and the key stays sent. */
  private async recordAnswer(keys: Map<string, TopUpKey>, key: string, done: TopUpDone): Promise<CostedTopUp> {
    try {
      await this.recordTopUp(keys, { type: 'done', key, ...done });
    } catch (err) {
      throw new TopUpNotRecorded(costedTopUpOf(done), err);
    }
    return costedTopUpOf(done);
  }

  /** Raise the wallet's allowance to `ServiceSubscriptionsWallet` when it cannot pay `value`. */
  private async ensureAllowance(value: bigint, epoch: number): Promise<void> {
    const allowance = await this.chain.getServiceSubscriptionsWalletAllowance(this.buyerWallet);
    if (allowance >= value) return;
    // A plan.json that cannot be read as a plan counts no epochs: `value` is approved, so a plan change can replace it.
    const plan = await readablePlan(this.store);
    // The epochs the plan funds from this one on: none before its first.
    const first = Math.max(epoch, plan?.fromEpoch ?? epoch);
    const planned = plan?.renew && plan.source.kind === 'wallet' && plan.renewUntilEpoch !== undefined && plan.renewUntilEpoch >= first
      ? valueOf(plan.services) * BigInt(plan.renewUntilEpoch - first + 1)
      : 0n;
    await this.chain.approveServiceSubscriptionsWallet(planned > value ? planned : value, { from: this.buyerWallet });
  }

  /** A top-up's subscription, the budgets it has, what `services` add to them, and the checks of the addition. */
  private async topUpCheck(subscriptionId: string, services: PlannedService[]) {
    const times = await this.chain.getEpochTimes();
    const subscription = await this.chain.getSubscription(subscriptionId);
    if (!subscription) throw new MarketplaceRefusal('SubscriptionNotFound', [subscriptionId]);
    if (ethers.getAddress(subscription.buyer) !== this.buyerWallet) {
      throw new MarketplaceRefusal('NotSubscriptionBuyer', [subscriptionId, this.buyerWallet]);
    }
    const stored = await this.chain.getBudgets(subscriptionId);
    const additions = budgetsOf(services).map((b) => {
      const same = stored.find((s) => s.serviceId.toLowerCase() === b.serviceId.toLowerCase());
      return same ? { ...b, serviceClass: same.serviceClass, maxPricePerUnit: same.maxPricePerUnit } : b;
    });
    const source: FundingSource = subscription.accountId === 0n ? { kind: 'wallet' } : { kind: 'account', accountId: subscription.accountId };
    const newBudgets = additions.filter((b) => !stored.some((s) => s.serviceId.toLowerCase() === b.serviceId.toLowerCase())).length;
    const check = await this.check({ epoch: subscription.epoch, source, services: additions }, times, { subscription, budgets: stored.length + newBudgets });
    return { subscription, stored, additions, check };
  }

  /** The checks of the module comment, against the chain as it is now. */
  private async check(
    request: FundingRequest,
    times: EpochTimes,
    topUp?: { subscription: Subscription; budgets: number },
  ): Promise<FundingCheck> {
    const value = valueOf(request.services);
    const result: FundingCheck = { epoch: request.epoch, source: request.source, value, cost: value, discountBps: 0 };
    const refuse = (code: string, ...args: unknown[]): FundingCheck => ({ ...result, refusal: { code, args: args.map(String) } });
    const state = await this.chain.batchState();
    if (state.paused) return refuse('QueryInferencePaused');
    if (state.activationEpoch === 0 || times.epoch < state.activationEpoch) {
      return refuse('QueryInferenceNotActive', state.activationEpoch, times.epoch);
    }
    const subscriptionId = subscriptionIdOf(this.buyerWallet, request.epoch);
    if (topUp) {
      if (times.now >= topUp.subscription.endsAt) return refuse('SubscriptionEnded', subscriptionId, topUp.subscription.endsAt);
    } else if (request.epoch !== times.epoch && request.epoch !== times.epoch + 1) {
      return refuse('InvalidFundingRequest', 'epoch');
    } else if (await this.chain.subscriptionExists(subscriptionId)) {
      return refuse('SubscriptionAlreadyFunded', subscriptionId);
    }
    if ((topUp?.budgets ?? request.services.length) > (await this.chain.maxBudgetsPerSubscription())) {
      return refuse('InvalidFundingRequest', 'budgetCount');
    }
    const startsAt = topUp?.subscription.startsAt ?? (request.epoch === times.epoch ? times.now : times.endsAt);

    if (request.source.kind === 'wallet') {
      const { trac } = await this.chain.getWalletBalances(this.buyerWallet);
      return trac < value ? refuse('ERC20InsufficientBalance', this.buyerWallet, trac, value) : result;
    }

    const accountId = request.source.accountId;
    const account = await this.chain.getPublishingConvictionAccountInfo(accountId);
    if (!account) return refuse('ERC721NonexistentToken', accountId);
    ({ cost: result.cost, discountBps: result.discountBps } = await this.chain.previewCost(accountId, value));
    const standing = await accountStanding(this.chain, accountId, account, times.now);
    if (standing.refusal) return { ...result, refusal: standing.refusal };
    const grant = await this.chain.getGrant(accountId, this.buyerWallet);
    if (!grant) return refuse('NotABuyer', accountId, this.buyerWallet);
    if (ethers.getAddress(grant.owner) !== ethers.getAddress(account.owner)) return refuse('GrantedByFormerOwner', accountId, this.buyerWallet);
    if (grant.revokedAt !== 0) return refuse('GrantRevoked', accountId, this.buyerWallet);
    if (times.now >= grant.expiresAt) return refuse('GrantExpired', accountId, this.buyerWallet);
    if (grant.expiresAt <= startsAt) return refuse('GrantEndsBeforeSubscription', accountId, this.buyerWallet, grant.expiresAt, startsAt);
    if (topUp) {
      // The grant the subscription was funded under decides which of its requests count.
      const end = await this.chain.grantEnd(accountId, this.buyerWallet, topUp.subscription.grantNonce);
      if (times.now >= end) return refuse('GrantExpired', accountId, this.buyerWallet);
      if (end <= startsAt) return refuse('GrantEndsBeforeSubscription', accountId, this.buyerWallet, end, startsAt);
    }
    const total = result.cost + (topUp?.subscription.cost ?? 0n);
    if (total > grant.maxCostPerEpoch) return refuse('LimitExceeded', 'maxCostPerEpoch', grant.maxCostPerEpoch, total);
    const window = await this.chain.currentWindowAllowance(accountId);
    if (window.expired) return refuse('AccountExpired', accountId, account.expiresAtEpoch);
    const available = window.baseRemaining + window.topUpBuffer;
    if (result.cost > available) {
      const short = [accountId, times.epoch, result.cost, available];
      return standing.baseCapped ? refuse('InsufficientAllowance', ...short, BASE_CAPPED) : refuse('InsufficientAllowance', ...short);
    }
    return result;
  }

  /** Run `fn` after every funding or top-up before it, so two never race for one wallet or epoch. */
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }
}

/**
 * The last argument of an `InsufficientAllowance` refusal for an account
 * scheduled in full, whose base pays for services only up to a cap per billing
 * window: the contracts' own four arguments come first, `available` being what
 * the cap leaves of the window's base, and the top-up buffer. The base comes
 * again with the next window; a top-up adds to the buffer at once.
 */
export const BASE_CAPPED = 'baseCapped';

/** Whether an account can pay for services before any grant is looked at, and what it pays from. */
export interface AccountStanding {
  /**
   * Why it cannot, as the contracts refuse it: scheduled in full while the
   * registered builds refuse such an account, a treasury wired, or service
   * spending off; `null` when none holds.
   */
  refusal: { code: string; args: string[] } | null;
  /**
   * It is live, scheduled in full, and the builds serve it: it pays for services from its window's base up to the
   * cap per window, which `currentWindowAllowance` reports as the base left, and then from its top-up buffer.
   */
  baseCapped: boolean;
}

/**
 * The account's standing at `now`, the latest block's time. An account that
 * PublishingConviction 10.0.8 or 10.1.0 scheduled in full is one whose lock
 * is live and whose cursor is at the lock, as the contracts tell it. Once
 * `ServiceSubscriptions` 1.4.0 or later and `PublishingConviction` 10.4.0 or
 * later are registered, it pays for services from its window's base, up to the
 * cap per window the Hub owner sets (0 when they are deployed), and then from
 * its top-up buffer, as `currentWindowAllowance` reports; before that it is
 * refused. Throws when a version cannot be read for any reason other than
 * the two that mean an older build (see `servesScheduledAccounts`), so a read
 * that fails never lets such an account pay.
 */
export async function accountStanding(
  chain: MarketplaceChainAdapter,
  accountId: bigint,
  account: V10PublishingConvictionAccountInfo,
  now: number,
): Promise<AccountStanding> {
  // An expired account is past the test, and neither the lock nor a version is read for it.
  const scheduled = now < account.expiresAtTimestamp
    && account.lastSettledWindow >= (await chain.getConvictionAccountLockDurationEpochs(accountId));
  if (scheduled && !(await servesScheduledAccounts(chain))) {
    return { refusal: { code: 'EmissionAlreadyScheduled', args: [String(accountId)] }, baseCapped: false };
  }
  const standing = (refusal: AccountStanding['refusal']): AccountStanding => ({ refusal, baseCapped: scheduled });
  const treasury = await chain.getProtocolTreasury();
  if (treasury !== ethers.ZeroAddress) return standing({ code: 'ServiceFundingPausedTreasuryWired', args: [treasury] });
  const spending = await chain.getServiceSpending(accountId);
  if (spending.enabledAt === 0 || spending.owner !== ethers.getAddress(account.owner)) {
    return standing({ code: 'ServiceSpendingDisabled', args: [String(accountId)] });
  }
  return standing(null);
}

/**
 * Whether the Hub names a `ServiceSubscriptions` 1.4.0 or later and a
 * `PublishingConviction` 10.4.0 or later: the pair that funds an account
 * scheduled in full from its base within the cap and its top-up buffer, which
 * neither does alone. `ServiceSubscriptions` is read first, and
 * `PublishingConviction` only when it is new enough. 1.3.0 and 10.3.0, which
 * paid from the buffer alone, were never released, and count as older.
 */
async function servesScheduledAccounts(chain: MarketplaceChainAdapter): Promise<boolean> {
  return versionAtLeast(await versionOrOlder(() => chain.getServiceSubscriptionsVersion()), [1, 4, 0])
    && versionAtLeast(await versionOrOlder(() => chain.getPublishingConvictionVersion()), [10, 4, 0]);
}

/**
 * A contract's version, or `null` for an older build: the Hub names no such
 * contract, or its `version()` call reverts. Any other error, such as a
 * transport fault, says nothing about the build and is thrown.
 */
async function versionOrOlder(read: () => Promise<string>): Promise<string | null> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof HubContractNotFoundError || isRevert(err)) return null;
    throw err;
  }
}

/**
 * Whether a failed call reverted. ethers turns every JSON-RPC error answering
 * an `eth_call` into a `CALL_EXCEPTION`, a rate limit or "header not found"
 * among them, and keeps the provider's own error at `info.error`. A revert
 * carries its data, or a provider message that says it reverted when the
 * provider stripped the data, as a Hub lookup of a missing name can arrive.
 */
function isRevert(err: unknown): boolean {
  if (!ethers.isError(err, 'CALL_EXCEPTION')) return false;
  if (err.data != null) return true;
  const message: unknown = err.info?.error?.message;
  return typeof message === 'string' && /revert/i.test(message);
}

/** Whether `version` is `major.minor.patch` and at least `minimum`; anything else counts as older. */
function versionAtLeast(version: string | null, minimum: readonly [number, number, number]): boolean {
  const parts = typeof version === 'string' ? /^(\d+)\.(\d+)\.(\d+)$/.exec(version) : null;
  if (!parts) return false;
  for (let i = 0; i < 3; i++) {
    const v = Number(parts[i + 1]);
    if (v !== minimum[i]) return v > minimum[i];
  }
  return true;
}

const byServiceId = (a: { serviceId: string }, b: { serviceId: string }) => (BigInt(a.serviceId) < BigInt(b.serviceId) ? -1 : 1);

/** A top-up key's record folded into the keys: sent, answered, or refused before it went (the key free again). */
function applyTopUp(keys: Map<string, TopUpKey>, r: TopUpRecord): void {
  if (r.type === 'sent') {
    const { request, subscriptionId, epoch, before } = r;
    keys.set(r.key, {
      request, subscriptionId, epoch, before,
      ...(r.cost !== undefined ? { cost: r.cost } : {}),
      ...(r.keepAfterEpoch === true ? { keepAfterEpoch: true as const } : {}),
    });
  } else if (r.type === 'refused') {
    keys.delete(r.key);
  } else {
    const kept = keys.get(r.key);
    if (kept) kept.done = { txHash: r.txHash, blockNumber: r.blockNumber, ...(r.cost !== undefined ? { cost: r.cost } : {}) };
  }
}

/** A key's answer as `topUpOnceWithCost` gives it: its cost null when its record has none. */
function costedTopUpOf(done: TopUpDone): CostedTopUp {
  return { txHash: done.txHash, blockNumber: done.blockNumber, cost: done.cost === undefined ? null : BigInt(done.cost) };
}

/** The budgets after a top-up: each stored one with its addition, then the new ones. */
function merged(stored: readonly ServiceBudget[], additions: readonly ServiceBudget[]): ServiceBudget[] {
  const out = stored.map((s) => {
    const added = additions.find((a) => a.serviceId.toLowerCase() === s.serviceId.toLowerCase());
    return added ? { ...s, value: s.value + added.value } : { ...s };
  });
  for (const a of additions) {
    if (!stored.some((s) => s.serviceId.toLowerCase() === a.serviceId.toLowerCase())) out.push(a);
  }
  return out;
}
