// SPDX-License-Identifier: Apache-2.0

/**
 * The plan's schedule (`GET /api/marketplace/plan/schedule`): every payment
 * the renewal job will make, as it decides them (`renewsEpoch`, `upgradeNow`),
 * from the running epoch, while the job may still pay for it, to the epoch
 * after which it stops. An epoch already funded is paid, under whichever plan
 * funded it; a plan in force at once also adds to it the services it lacks.
 * The running epoch and the next are checked as the job's funding of them, or
 * its top-up, would be (a dry run), so a payment the job would refuse shows
 * as refused, with its code. The chain funds no epoch past the next, so later
 * ones are estimated: the plan's value, less an account's discount as it is now.
 * Consecutive epochs alike are one step. Amounts are decimal strings of wei
 * with `…Trac` siblings; times are chain seconds.
 */
import { subscriptionIdOf, type MarketplaceChainAdapter, type Subscription } from '@origintrail-official/dkg-chain';
import { renewsEpoch, type Buyer } from './buyer.js';
import { valueOf, type FundingSource, type PlannedService, type StandingPlan } from './plan.js';
import { amount, sourceView, type SourceView } from './views.js';

/** Paid already; to be paid by the job; refused as things stand; or funded by nothing. */
export type PayState = 'paid' | 'scheduled' | 'refused' | 'none';

/** One step of what the renewal job will pay: an epoch, or a run of epochs alike. */
export interface PayStep {
  fromEpoch: number;
  /** The run's last epoch; null for the open end after the plan's last epoch. */
  toEpoch: number | null;
  state: PayState;
  /** When the first of these epochs starts. */
  at: number;
  /**
   * When the job pays the first of them: at once for the running epoch, else the prefund lead before it starts, but
   * not before the epoch before it starts, as the job funds only the epoch under way and the next.
   */
  paysAt?: number;
  /** What each epoch costs, and the run in all. */
  each?: string;
  eachTrac?: string;
  total?: string;
  totalTrac?: string;
  /** The budgets each epoch has, or a top-up adds. */
  budgets?: number;
  source?: SourceView;
  /** The refusal the job would meet now, by its code. */
  refusal?: string;
}

/** `GET /plan/schedule`. */
export interface PaySchedule {
  /** The running epoch. */
  epoch: number;
  /** The plan's first epoch; null for a plan in force at once. */
  fromEpoch: number | null;
  renew: boolean;
  renewUntilEpoch: number | null;
  steps: PayStep[];
  /** What the plan's source holds now, to set against the steps: the wallet's TRAC, or the account's allowance. */
  sourceHolds: { trac: string; tracTrac: string } | null;
}

/** A step before it is joined with the steps like it, with its cost and source as values. */
interface Row {
  from: number;
  to: number | null;
  state: PayState;
  each?: bigint;
  budgets?: number;
  source?: FundingSource;
  refusal?: string;
  paysAt?: number;
}

const sourceOf = (s: Subscription): FundingSource => (s.accountId === 0n ? { kind: 'wallet' } : { kind: 'account', accountId: s.accountId });

/** What `services` cost from `source` now: their value, less an account's discount. */
export async function costFrom(chain: MarketplaceChainAdapter, source: FundingSource, services: readonly PlannedService[]): Promise<bigint> {
  const value = valueOf(services);
  return source.kind === 'wallet' ? value : (await chain.previewCost(source.accountId, value)).cost;
}

const alike = (a: Row, b: Row): boolean => a.state === b.state && a.each === b.each && a.budgets === b.budgets && a.refusal === b.refusal
  && a.source?.kind === b.source?.kind && (a.source?.kind !== 'account' || b.source?.kind !== 'account' || a.source.accountId === b.source.accountId);

/** What the plan's source holds now; null when it cannot be read. */
async function holdsOf(buyer: Buyer, source: FundingSource): Promise<bigint | null> {
  try {
    if (source.kind === 'wallet') return (await buyer.chain.getWalletBalances(buyer.buyerWallet)).trac;
    const window = await buyer.chain.currentWindowAllowance(source.accountId);
    return window.baseRemaining + window.topUpBuffer;
  } catch {
    return null;
  }
}

/** The renewal job's payments under `plan`: the running epoch's and the next one's as checked now, later ones estimated. */
export async function scheduleView(buyer: Buyer, plan: StandingPlan | null): Promise<PaySchedule> {
  const chain = buyer.chain;
  const times = await chain.getEpochTimes();
  const running = times.epoch;
  if (!plan) return { epoch: running, fromEpoch: null, renew: false, renewUntilEpoch: null, steps: [], sourceHolds: null };
  const length = times.endsAt - times.startsAt;
  const startOf = (epoch: number) => (epoch === running ? times.startsAt : times.endsAt + (epoch - running - 1) * length);
  // The job funds only the epoch under way and the next: a later epoch not before the one before it starts.
  const paysAt = (epoch: number) =>
    (epoch === running ? times.now : Math.max(times.now, startOf(epoch - 1), startOf(epoch) - buyer.config.prefundLeadSeconds));
  const rows: Row[] = [];
  let end = running;
  const push = (row: Row & { to: number }) => {
    rows.push(row);
    end = Math.max(end, row.to);
  };

  // The running epoch, while the job may still fund it or add to it, and the next one: as the chain stands now.
  for (const epoch of [running, running + 1]) {
    const renews = renewsEpoch(plan, epoch, times);
    const subscription = await chain.getSubscription(subscriptionIdOf(buyer.buyerWallet, epoch));
    if (subscription) {
      const budgets = await chain.getBudgets(subscription.subscriptionId);
      // The running epoch's subscription is this epoch's, not a payment to come.
      if (epoch !== running) push({ from: epoch, to: epoch, state: 'paid', each: subscription.cost, budgets: budgets.length, source: sourceOf(subscription) });
      // What the job adds, checked as its top-up would be; and each top-up it waits for, as it was sent, whatever the plan says now.
      const { add, open } = renews ? await buyer.upgradeNow(plan, subscription.subscriptionId, budgets) : { add: [], open: [] };
      const row = { from: epoch, to: epoch, source: sourceOf(subscription), paysAt: paysAt(epoch) };
      if (add.length > 0) {
        const { cost, refusal } = await buyer.dryRunTopUp(subscription.subscriptionId, add);
        push({ ...row, state: refusal ? 'refused' : 'scheduled', each: cost, budgets: add.length, ...(refusal ? { refusal: refusal.code } : {}) });
      }
      for (const { cost, services } of open) push({ ...row, state: 'refused', refusal: 'TopUpOutcomeUnknown', budgets: services, ...(cost !== undefined ? { each: cost } : {}) });
    } else if (renews) {
      const check = await buyer.dryRun({ epoch, source: plan.source, services: plan.services });
      push({
        from: epoch, to: epoch, state: check.refusal ? 'refused' : 'scheduled', each: check.cost, budgets: plan.services.length, source: plan.source,
        ...(check.refusal ? { refusal: check.refusal.code } : {}), paysAt: paysAt(epoch),
      });
    } else if (epoch !== running) {
      push({ from: epoch, to: epoch, state: 'none' });
    }
  }

  // Later epochs: the plan's, from its first, estimated.
  // A plan that renews names its last epoch.
  const last = plan.renew ? plan.renewUntilEpoch! : running + 1;
  const first = Math.max(running + 2, plan.fromEpoch ?? running + 2);
  if (first > running + 2 && last >= running + 2) push({ from: running + 2, to: Math.min(first, last + 1) - 1, state: 'none' });
  if (first <= last) {
    let each = valueOf(plan.services);
    try {
      each = await costFrom(chain, plan.source, plan.services);
    } catch {
      // An account whose discount cannot be read now: its value. The check of the next epoch names the reason.
    }
    push({ from: first, to: last, state: 'scheduled', each, budgets: plan.services.length, source: plan.source, paysAt: paysAt(first) });
  }
  // After them, nothing: the epoch after which the job stops.
  rows.push({ from: end + 1, to: null, state: 'none' });

  // Consecutive rows alike are one step.
  const joined: Row[] = [];
  for (const row of rows) {
    const before = joined[joined.length - 1];
    // Only the last row is open-ended, so the one before any row has an end.
    if (before && before.to! + 1 === row.from && alike(before, row)) before.to = row.to;
    else joined.push({ ...row });
  }
  const sources = new Map<string, SourceView>();
  const viewOf = async (source: FundingSource): Promise<SourceView> => {
    const key = source.kind === 'wallet' ? 'wallet' : source.accountId.toString();
    if (!sources.has(key)) sources.set(key, await sourceView(chain, source));
    return sources.get(key)!;
  };
  const steps: PayStep[] = [];
  for (const row of joined) {
    steps.push({
      fromEpoch: row.from,
      toEpoch: row.to,
      state: row.state,
      at: startOf(row.from),
      ...(row.paysAt !== undefined ? { paysAt: row.paysAt } : {}),
      ...(row.each !== undefined ? amount('each', row.each) : {}),
      // A scheduled run has a cost and an end.
      ...(row.state === 'scheduled' ? amount('total', row.each! * BigInt(row.to! - row.from + 1)) : {}),
      ...(row.budgets !== undefined ? { budgets: row.budgets } : {}),
      ...(row.source ? { source: await viewOf(row.source) } : {}),
      ...(row.refusal ? { refusal: row.refusal } : {}),
    });
  }
  const holds = await holdsOf(buyer, plan.source);
  return {
    epoch: running,
    fromEpoch: plan.fromEpoch ?? null,
    renew: plan.renew,
    renewUntilEpoch: plan.renewUntilEpoch ?? null,
    steps,
    sourceHolds: holds === null ? null : amount('trac', holds),
  };
}
