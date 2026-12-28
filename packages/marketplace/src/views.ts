// SPDX-License-Identifier: Apache-2.0

/**
 * What the node API's buyer routes (`/api/marketplace`) return, in the shapes
 * of the UI data contract: the buyer's subscriptions and their budgets, a dry
 * run, the standing plan and its next renewal, the buyer wallet's funding,
 * the accounts it can use, and what a browser wallet needs to act as an
 * account's owner. Amounts are decimal strings of wei, each with a `…Trac`
 * sibling; times are chain seconds. The plan comes with the running epoch's
 * automatic top-ups: what each budget held of its own, what the top-ups
 * added, the most they may, and when it is expected to run out and be topped
 * up at its rate.
 */
import { ethers } from 'ethers';
import {
  BUYER_GRANT_TYPES,
  SERVICE_CLASS_QUERY,
  subscriptionIdOf,
  type BuyerGrant,
  type EpochTimes,
  type MarketplaceChainAdapter,
  type Subscription,
  type TxResult,
} from '@origintrail-official/dkg-chain';
import { DEFAULT_TOP_UP_LIMIT, topUpLimitBps, topUpOutlook } from './auto-top-up.js';
import { SOFT_CEILING_PERCENT, type BudgetExposure } from './gateway-book.js';
import { MarketplaceRefusal, accountStanding, renewsEpoch, type AccountStanding, type Buyer, type FundingCheck } from './buyer.js';
import { serviceToWire, topUpLimitAt, type FundingSource, type StandingPlan } from './plan.js';

/** `{ [name]: wei, [name + unit]: the amount in whole tokens }`. */
export function amount<N extends string, U extends string = 'Trac'>(
  name: N,
  wei: bigint,
  unit: U = 'Trac' as U,
): Record<N | `${N}${U}`, string> {
  return { [name]: wei.toString(), [`${name}${unit}`]: ethers.formatEther(wei) } as Record<N | `${N}${U}`, string>;
}

const sameAddress = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function txView(tx: TxResult): { txHash: string; blockNumber: number } {
  return { txHash: tx.hash, blockNumber: tx.blockNumber };
}

/** Where a funding pays from, as the views name it: the wallet, or an account with its discount. */
export type SourceView = { kind: 'wallet' } | { kind: 'account'; accountId: string; discountBps: number };

export async function sourceView(chain: MarketplaceChainAdapter, source: FundingSource, discountBps?: number): Promise<SourceView> {
  if (source.kind === 'wallet') return { kind: 'wallet' as const };
  const bps = discountBps ?? (await chain.getPublishingConvictionAccountInfo(source.accountId))?.discountBps ?? 0;
  return { kind: 'account' as const, accountId: source.accountId.toString(), discountBps: bps };
}

/** A budget's receipts this node holds and has not seen landed, as the gateway counts them. */
export type HeldValue = (subscriptionId: string, budgetIndex: number) => bigint | BudgetExposure;

/** A subscription and its budgets: what each used and has left on chain, what the node holds, and its soft ceiling. */
export async function subscriptionView(chain: MarketplaceChainAdapter, s: Subscription, held?: HeldValue) {
  const budgets = await chain.getBudgets(s.subscriptionId);
  const source: FundingSource = s.accountId === 0n ? { kind: 'wallet' } : { kind: 'account', accountId: s.accountId };
  return {
    subscriptionId: s.subscriptionId,
    epoch: s.epoch,
    startsAt: s.startsAt,
    endsAt: s.endsAt,
    source: await sourceView(chain, source, s.discountBps),
    ...amount('value', s.value),
    ...amount('cost', s.cost),
    sessionKey: s.sessionKey,
    budgets: await Promise.all(budgets.map(async (b, budgetIndex) => {
      const [used, left] = await Promise.all([
        chain.budgetUsed(s.subscriptionId, budgetIndex),
        chain.budgetLeft(s.subscriptionId, budgetIndex),
      ]);
      const exposure = held?.(s.subscriptionId, budgetIndex) ?? 0n;
      return {
        budgetIndex,
        serviceId: b.serviceId,
        // As the chain stored it: a top-up repeats it, whatever the catalog says of the service now.
        serviceClass: b.serviceClass === SERVICE_CLASS_QUERY ? 'query' : 'inference',
        ...amount('value', b.value),
        ...amount('maxPricePerUnit', b.maxPricePerUnit),
        ...amount('used', used),
        ...amount('held', typeof exposure === 'bigint' ? exposure : exposure.held),
        ...amount('heldReserved', typeof exposure === 'bigint' ? 0n : exposure.reserved),
        ...amount('left', left),
        ...amount('softCeiling', (b.value * SOFT_CEILING_PERCENT) / 100n),
      };
    })),
  };
}

/** The buyer's subscriptions in `epochs`, those it has. */
export async function subscriptionsView(buyer: Buyer, epochs: readonly number[], held?: HeldValue) {
  const subscriptions = [];
  for (const epoch of epochs) {
    const s = await buyer.chain.getSubscription(subscriptionIdOf(buyer.buyerWallet, epoch));
    if (s) subscriptions.push(await subscriptionView(buyer.chain, s, held));
  }
  return { subscriptions };
}

export async function dryRunView(chain: MarketplaceChainAdapter, check: FundingCheck) {
  return {
    epoch: check.epoch,
    source: await sourceView(chain, check.source, check.discountBps),
    ...amount('value', check.value),
    ...amount('cost', check.cost),
    discountBps: check.discountBps,
    ...(check.refusal ? { refusal: check.refusal } : {}),
  };
}

/**
 * The plan and its next renewal: the epoch the job funds next, from when, at
 * what cost, and the refusal it would meet now, its code and its arguments.
 * No `next` once the plan ends or stops renewing, before its first epoch, or
 * while both epochs the job can fund are funded. `fromEpoch` is the first
 * epoch of a plan saved from one.
 */
export async function planView(buyer: Buyer, plan: StandingPlan) {
  const times = await buyer.chain.getEpochTimes();
  let next: { epoch: number; at: number; cost: string; costTrac: string; refusal?: string; refusalArgs?: string[] } | undefined;
  for (const epoch of [times.epoch, times.epoch + 1]) {
    // As the renewal job decides.
    if (!renewsEpoch(plan, epoch, times)) continue;
    if (await buyer.chain.subscriptionExists(subscriptionIdOf(buyer.buyerWallet, epoch))) continue;
    const check = await buyer.dryRun({ epoch, source: plan.source, services: plan.services });
    const at = epoch === times.epoch ? times.now : Math.max(times.now, times.endsAt - buyer.config.prefundLeadSeconds);
    next = { epoch, at, ...amount('cost', check.cost), ...(check.refusal ? { refusal: check.refusal.code, refusalArgs: check.refusal.args } : {}) };
    break;
  }
  const topUps = await topUpsView(buyer, plan, times);
  return {
    services: plan.services.map((s) => ({ ...serviceToWire(s), ...amount('value', s.value), ...amount('maxPricePerUnit', s.maxPricePerUnit) })),
    source: await sourceView(buyer.chain, plan.source),
    renew: plan.renew,
    ...(plan.renewUntilEpoch !== undefined ? { renewUntilEpoch: plan.renewUntilEpoch } : {}),
    // As given, or the default a plan saved without one has.
    topUpLimit: plan.topUpLimit ?? DEFAULT_TOP_UP_LIMIT,
    ...(plan.fromEpoch !== undefined ? { fromEpoch: plan.fromEpoch } : {}),
    ...(next ? { next } : {}),
    ...(topUps ? { topUps } : {}),
  };
}

/**
 * The running epoch's automatic top-ups, budget by budget (the module comment), and what stops the next (a refusal
 * that closed its key, or a top-up whose outcome is not known) or else the last one's refusal, until a decision found
 * nothing blocking; none before the node's calls are attached, or without a subscription. A time is null when the
 * budget lasts until its calls stop (the epoch's end, or its grant's) at its rate, or when no top-up would come.
 */
async function topUpsView(buyer: Buyer, plan: StandingPlan, times: EpochTimes) {
  const read = await buyer.topUpUses(times);
  if (!read) return undefined;
  const limit = topUpLimitAt(plan, times.epoch);
  const last = buyer.topUps.get(times.epoch);
  const refusal = read.blocked ?? (last?.past ? null : last?.refusal);
  return {
    epoch: times.epoch,
    ...(refusal ? { refusal: refusal.code, refusalArgs: refusal.args } : {}),
    services: read.uses.map((u) => {
      const outlook = topUpOutlook(u, read.times, limit);
      return {
        serviceId: u.serviceId,
        ...amount('own', u.own),
        ...amount('toppedUp', u.toppedUp),
        ...amount('limit', (u.own * topUpLimitBps(limit)) / 10_000n),
        runsOutAt: outlook?.runsOutAt ?? null,
        topUpAt: read.blocked ? null : (outlook?.topUpAt ?? null),
      };
    }),
  };
}

function grantView(buyer: string, grant: BuyerGrant, owner: string, now: number) {
  return {
    buyer,
    ...amount('maxCostPerEpoch', grant.maxCostPerEpoch),
    expiresAt: grant.expiresAt,
    revokedAt: grant.revokedAt,
    live: grant.revokedAt === 0 && now < grant.expiresAt && sameAddress(grant.owner, owner),
  };
}

/**
 * One account: whether it can pay for services and, when not, the contracts'
 * reason; whether its owner's service spending is on (`serviceSpending`), read
 * apart from that reason, since the owner can turn it off under any refusal;
 * its discount and this window's allowance, marked `baseCapped` for an
 * account scheduled in full, whose base pays for services only up to the cap
 * per window, so the base left is what the cap leaves; the
 * grant to the buyer wallet; and its buyer wallets and publisher wallets, two
 * separate lists. When the node could not read whether a live account can
 * pay (a version, the treasury or its service spending, on a transport
 * fault), `capabilityUnknown` says so, in place of a refusal: a later read
 * may tell. When it could not read the opt-in, `serviceSpending` is left out.
 * The node logs each failed read.
 */
export async function accountView(buyer: Buyer, accountId: bigint) {
  const chain = buyer.chain;
  const info = await chain.getPublishingConvictionAccountInfo(accountId);
  if (!info) throw new MarketplaceRefusal('ERC721NonexistentToken', [String(accountId)]);
  const [window, buyers, publisherWallets, { now }] = await Promise.all([
    chain.currentWindowAllowance(accountId),
    chain.getAccountBuyers(accountId),
    chain.getPublishingConvictionAgents(accountId),
    chain.getEpochTimes(),
  ]);
  const buyerWallets = await Promise.all(buyers.map(async (b) => grantView(b, (await chain.getGrant(accountId, b))!, info.owner, now)));
  let standing: AccountStanding | undefined;
  try {
    standing = await accountStanding(chain, accountId, info, now);
  } catch (err) {
    buyer.log(`could not tell whether account ${accountId} can pay for services: ${err instanceof Error ? err.message : String(err)}`);
    standing = undefined;
  }
  // Whether the owner's opt-in is on, read apart from the standing: the owner can turn it off under any refusal.
  let serviceSpending: boolean | undefined;
  try {
    const spending = await chain.getServiceSpending(accountId);
    serviceSpending = spending.enabledAt !== 0 && sameAddress(spending.owner, info.owner);
  } catch (err) {
    buyer.log(`could not read whether account ${accountId}'s service spending is on: ${err instanceof Error ? err.message : String(err)}`);
  }
  const expired = window.expired ? 'AccountExpired' : undefined;
  // An expired account is refused whatever else the node could read.
  const refusal = expired ?? standing?.refusal?.code;
  const unknown = standing === undefined && refusal === undefined;
  const grant = buyerWallets.find((g) => sameAddress(g.buyer, buyer.buyerWallet));
  return {
    accountId: accountId.toString(),
    ownedByNode: buyer.nodeWallets.some((w) => sameAddress(w, info.owner)),
    serviceCapable: !unknown && refusal === undefined,
    ...(unknown ? { capabilityUnknown: true } : {}),
    ...(refusal ? { refusal } : {}),
    ...(serviceSpending === undefined ? {} : { serviceSpending }),
    discountBps: info.discountBps,
    window: {
      index: window.window,
      ...amount('baseRemaining', window.baseRemaining),
      ...amount('topUpBuffer', window.topUpBuffer),
      expired: window.expired,
      ...(standing?.baseCapped ? { baseCapped: true } : {}),
    },
    ...(grant ? { grant } : {}),
    buyerWallets,
    publisherWallets,
  };
}

/**
 * How long the accounts and funding views wait for the account list. Listing the accounts that granted
 * the buyer wallet reads the chain's event logs, and on a public RPC the first read after a start can
 * take minutes; past this wait, or once the read has failed, a view answers with the list it last read and
 * `accountsPending: true`.
 */
export const ACCOUNT_LIST_WAIT_MS = 5_000;

/**
 * A buyer's account list: the ids read last, why the last read that finished failed (until a read succeeds), and the
 * read in flight, which every view waiting for the list shares.
 */
interface AccountListRefresh {
  last?: bigint[];
  failure?: unknown;
  running?: Promise<bigint[] | null>;
}

/** How a failed account-list read reads in a view's `accountsError`. */
function accountListFailureOf(failure: unknown): string {
  const message = failure instanceof Error ? failure.message : String(failure);
  return message.length > 300 ? `${message.slice(0, 297)}...` : message;
}

const accountListRefreshes = new WeakMap<Buyer, AccountListRefresh>();

/**
 * The buyer's refresh, with a read of the account ids in flight: the one already running, or a new one. A read that
 * fails answers `null`, with the reason in `failure`; one that succeeds clears it. The next view starts another once both
 * lists have been answered: when one fails at once, the other may still be reading, and asking for it again would only add to that.
 */
function refreshAccountIds(buyer: Buyer): { refresh: AccountListRefresh; running: Promise<bigint[] | null> } {
  let refresh = accountListRefreshes.get(buyer);
  if (!refresh) {
    refresh = {};
    accountListRefreshes.set(buyer, refresh);
  }
  if (refresh.running) return { refresh, running: refresh.running };
  const owner = refresh;
  const reads = [
    buyer.chain.listPublishingConvictionAccountsForWallets([...buyer.nodeWallets]),
    buyer.chain.listBuyerAccounts(buyer.buyerWallet),
  ] as const;
  const running = Promise.all(reads).then(([related, granted]) => {
    // The accounts one of the node's wallets owns, not those it only publishes for.
    const owned = related.filter((a) => a.relation !== 'agent').map((a) => a.accountId);
    const ids = [...new Set([...owned, ...granted])].sort((a, b) => (a < b ? -1 : 1));
    owner.last = ids;
    owner.failure = undefined;
    return ids;
  }).catch((err: unknown) => {
    owner.failure = err;
    return null;
  });
  owner.running = running;
  void Promise.allSettled([running, ...reads]).then(() => { owner.running = undefined; });
  return { refresh: owner, running };
}

/**
 * The ids of the accounts the node owns and of those that granted the buyer wallet, or the last ones read if the read
 * fails or takes longer than `waitMs`, with why the last read that finished failed, if it did.
 */
async function accountIdsOf(buyer: Buyer, waitMs: number): Promise<{ ids: bigint[]; pending: boolean; failure?: unknown }> {
  const { refresh, running } = refreshAccountIds(buyer);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), waitMs);
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    const ids = await Promise.race([running, waited]);
    if (ids !== null) return { ids, pending: false };
    // A read still running keeps what it reads, so a later view answers from it.
    return { ids: refresh.last ?? [], pending: true, ...(refresh.failure !== undefined ? { failure: refresh.failure } : {}) };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The accounts any of the node's wallets owns, and those that granted the buyer wallet.
 * `accountsPending` is true when the list was still being read after `waitMs`, or its read failed: `accounts` is then the
 * list read last, which may be empty, and `accountsError` says why the last read that finished failed, when it did and no
 * read has succeeded since.
 */
export async function accountsView(buyer: Buyer, waitMs = ACCOUNT_LIST_WAIT_MS) {
  const { ids, pending, failure } = await accountIdsOf(buyer, waitMs);
  const accounts = await Promise.all(ids.map(async (id) => {
    try {
      return await accountView(buyer, id);
    } catch (err) {
      // The list read last can name an account that a chain reorganisation has removed since.
      if (pending && err instanceof MarketplaceRefusal && err.code === 'ERC721NonexistentToken') return null;
      throw err;
    }
  }));
  return {
    accounts: accounts.filter((account) => account !== null),
    accountsPending: pending,
    ...(failure !== undefined ? { accountsError: accountListFailureOf(failure) } : {}),
  };
}

/** The buyer wallet, its balances and its allowance to `ServiceSubscriptionsWallet`, and the accounts it can use (see `accountsView`). */
export async function fundingView(buyer: Buyer, waitMs = ACCOUNT_LIST_WAIT_MS) {
  const chain = buyer.chain;
  const [times, balances, allowance, { accounts, accountsPending, accountsError }] = await Promise.all([
    chain.getEpochTimes(),
    chain.getWalletBalances(buyer.buyerWallet),
    chain.getServiceSubscriptionsWalletAllowance(buyer.buyerWallet),
    accountsView(buyer, waitMs),
  ]);
  return {
    buyerWallet: {
      address: buyer.buyerWallet,
      ...amount('eth', balances.eth, 'Ether'),
      ...amount('trac', balances.trac),
      ...amount('walletContractAllowance', allowance),
    },
    accounts,
    accountsPending,
    ...(accountsError !== undefined ? { accountsError } : {}),
    epoch: times.epoch,
    epochEndsAt: times.endsAt,
  };
}

/** What a browser wallet needs to sign and send an account owner's actions. */
export async function contractsView(buyer: Buyer) {
  const [m, pca] = await Promise.all([buyer.chain.getMarketplaceContracts(), buyer.chain.getPublishingConvictionContracts()]);
  return {
    chainId: m.chainId,
    buyerWallet: buyer.buyerWallet,
    addresses: {
      ServiceSubscriptions: m.serviceSubscriptions,
      ServiceSubscriptionsWallet: m.serviceSubscriptionsWallet,
      ServiceSubscriptionsStorage: m.serviceSubscriptionsStorage,
      QueryInferenceSettlement: m.queryInferenceSettlement,
      QueryInferenceStorage: m.queryInferenceStorage,
      DKGPublishingConvictionNFT: pca.nft,
      Token: pca.token,
    },
    grantDomain: m.grantDomain,
    grantTypes: BUYER_GRANT_TYPES,
  };
}
