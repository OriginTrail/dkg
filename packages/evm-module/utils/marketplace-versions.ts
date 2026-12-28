// The version rules of the marketplace contracts (OT-RFC-27) that hold
// between builds, each stated once: which `ServiceSubscriptions` and
// `PublishingConviction` builds work as a pair, and from which builds
// `ServiceSpendingStorage` is written and read. Pure: nothing here reads a
// chain or words a message. Step 000 of the deploy
// (`conviction-service-deploy.ts`) and the OT-RFC-27 scripts
// (`scripts/rfc27/contracts.ts`) both evaluate their versions here, each with
// its own comparison of versions (`AtLeast`): the deploy reads a missing part
// as 0, and the scripts take nothing but `major.minor.patch`.

/** Whether `version` is `minimum` or later, as the caller compares versions. */
export type AtLeast = (version: string, minimum: string) => boolean;

/**
 * Why a `ServiceSubscriptions` needs a `PublishingConviction` of its tier, and
 * the other way round:
 *   - `scheduledOptIn`: from 1.3.0 an account scheduled in full can opt in, and
 *     a `PublishingConviction` before 10.3.0 refuses to spend for it, so every
 *     funding of its services reverts;
 *   - `serviceBaseRemaining`: from 1.4.0 `currentWindowAllowance` reads
 *     `PublishingConviction.serviceBaseRemaining`, which 10.4.0 added; from
 *     10.4.0 an account scheduled in full spends its base on services, which
 *     only 1.4.0 or later reports;
 *   - `treasuryFee`: from 1.5.0 the treasury fee is taken on the `feeBasis`
 *     that `coverServiceCost` returns, which runs while a treasury is set only
 *     from 10.5.0; from 10.5.0 that fee is left to the `ServiceSubscriptions`
 *     that calls it, so one before 1.5.0 books the whole cost and pays the
 *     treasury nothing.
 */
export type ServicePairReason = 'scheduledOptIn' | 'serviceBaseRemaining' | 'treasuryFee';

/**
 * One release of the pair: from `subscriptions` on, `ServiceSubscriptions`
 * needs `PublishingConviction` `publishing` or later, for `reason`; where
 * `twoWay`, from `publishing` on `PublishingConviction` needs
 * `ServiceSubscriptions` `subscriptions` or later as well.
 */
export type ServicePairTier = {
  subscriptions: string;
  publishing: string;
  reason: ServicePairReason;
  twoWay: boolean;
};

/**
 * The releases of the pair, oldest first. Before the first, builds from
 * `SERVICE_PAIR_BASE` on go together. 1.3.0 and 10.3.0 were never released,
 * and their tier binds one way only: a `PublishingConviction` from 10.3.0 on
 * still goes with a `ServiceSubscriptions` before 1.3.0, as the testnet kept
 * them.
 */
export const SERVICE_PAIR_TIERS: readonly ServicePairTier[] = [
  { subscriptions: '1.3.0', publishing: '10.3.0', reason: 'scheduledOptIn', twoWay: false },
  { subscriptions: '1.4.0', publishing: '10.4.0', reason: 'serviceBaseRemaining', twoWay: true },
  { subscriptions: '1.5.0', publishing: '10.5.0', reason: 'treasuryFee', twoWay: true },
];

/**
 * The oldest `ServiceSubscriptions` and `PublishingConviction` the marketplace
 * runs on, the builds the testnet started with: a `PublishingConviction`
 * before 10.2.0 books every account's allowance to the staker pool up front, so
 * an account funding through `ServiceSubscriptions` would count twice.
 */
export const SERVICE_PAIR_BASE = { subscriptions: '1.2.0', publishing: '10.2.0' } as const;

/**
 * What a pair lacks, from each side; an empty object for a pair that works.
 *   - `publishing`: what `ServiceSubscriptions` needs of `PublishingConviction`.
 *     `needs` is the `publishing` of the newest tier the `ServiceSubscriptions`
 *     has reached, and `reason` that of the oldest of those tiers the
 *     `PublishingConviction` misses: what fails first.
 *   - `subscriptions`: what `PublishingConviction` needs of
 *     `ServiceSubscriptions`, by the two-way tiers only. `needs` is the
 *     `subscriptions` of the newest two-way tier the `PublishingConviction` has
 *     reached, and `reasons` those of each such tier the `ServiceSubscriptions`
 *     misses, oldest first.
 */
export type ServicePairGaps = {
  publishing?: { needs: string; reason: ServicePairReason };
  subscriptions?: { needs: string; reasons: ServicePairReason[] };
};

/** What `ServiceSubscriptions` `subscriptions` and `PublishingConviction` `publishing` lack to work together (`SERVICE_PAIR_TIERS`). */
export function servicePairGaps(subscriptions: string, publishing: string, atLeast: AtLeast): ServicePairGaps {
  const gaps: ServicePairGaps = {};

  const reached = SERVICE_PAIR_TIERS.filter((t) => atLeast(subscriptions, t.subscriptions));
  const missed = reached.find((t) => !atLeast(publishing, t.publishing));
  if (missed !== undefined) gaps.publishing = { needs: reached[reached.length - 1].publishing, reason: missed.reason };

  const binding = SERVICE_PAIR_TIERS.filter((t) => t.twoWay && atLeast(publishing, t.publishing));
  const short = binding.filter((t) => !atLeast(subscriptions, t.subscriptions));
  if (short.length > 0) {
    gaps.subscriptions = { needs: binding[binding.length - 1].subscriptions, reasons: short.map((t) => t.reason) };
  }

  return gaps;
}

/**
 * The service-spending storage's writer and readers: from 10.4.0 a
 * `PublishingConviction` records each base service spend in
 * `ServiceSpendingStorage`, as moved from the publishing pool; from 10.2.0 a
 * `StakingV10` and a `StakingKPI` read each epoch's publishing pool net of
 * those spends. An older reader beside the storage would count them in full: a
 * claim would pay them twice.
 */
export const SERVICE_SPENDING_RECORDED_FROM = '10.4.0';
export const SERVICE_SPENDING_READ_FROM = '10.2.0';
