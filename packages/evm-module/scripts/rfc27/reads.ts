// OT-RFC-27 script support: what the contracts pay, computed from views. A
// claim's payment as StakingKPI's nets preview it, a position's share of the
// query/inference pool, an epoch's money, value and pool as storage keeps them,
// and a node's gross worked out without the contract.

import { ethers } from 'ethers';

import { Fault, stakeFactorOf } from '../../test/helpers/query-inference';
import { atLeastVersion, type Contracts } from './contracts';

const SCALE18 = 10n ** 18n;
const BPS = 10_000n;

/** A batch's refusal for group `g`, in the words of `decodeError`. */
export const groupFault = (g: number, fault: keyof typeof Fault): string => `GroupFault(${g}, ${Fault[fault]})`;
/** A batch's refusal for item `i` of group `g`, in the words of `decodeError`. */
export const receiptFault = (g: number, i: number, fault: keyof typeof Fault): string => `ReceiptFault(${g}, ${i}, ${Fault[fault]})`;

/**
 * The stake factor a batch should capture, from the stake alone: the node's live
 * effective stake, or its challenge's snapshot if that took one and is lower,
 * against the maximum stake. A check compares a batch with this, so a factor
 * that went wrong on its way into the batch can't vouch for itself.
 */
export const stakeFactorFrom = (s: { live: bigint; snapshotSet: boolean; snapshot: bigint; maximumStake: bigint }): bigint =>
  stakeFactorOf(s.snapshotSet && s.snapshot < s.live ? s.snapshot : s.live, s.maximumStake);

/** A batch's captured factor is right: what the stake gives, and above 0, since a seller with no stake gives no reason to trust either side. */
export const capturedFactorHolds = (captured: bigint, expected: bigint): boolean => expected > 0n && captured === expected;

/** `stakeFactorFrom` over what the chain holds for `node` now. */
export async function expectedStakeFactor(c: Contracts, node: bigint): Promise<bigint> {
  return stakeFactorFrom({
    live: await c.css.getNodeEffectiveStake(node),
    snapshotSet: await c.rss.nodeChallengeStakeSnapshotSet(node),
    snapshot: await c.rss.nodeChallengeStakeSnapshot(node),
    maximumStake: await c.params.maximumStake(),
  });
}

export type EpochReward = { epoch: bigint; scored: boolean; score: bigint; nodeScore: bigint; net: bigint; reward: bigint };
export type ClaimPreview = { total: bigint; per: EpochReward[] };

/** A position's delegator key in RandomSamplingStorage. */
export const delegatorKey = (tokenId: bigint): string => ethers.zeroPadValue(ethers.toBeHex(tokenId), 32);

/**
 * A position's boost as `StakingV10._claim` applies it: its multiplier, the
 * second its lock expires, and the epoch that second falls in. A tier-0
 * position has none: its expiry is 0, and it earns at its raw stake.
 */
export type Boost = { multiplier18: bigint; expiryTimestamp: bigint; expiryEpoch: bigint };

/** The boost position `tokenId` holds now. */
export async function boostOf(c: Contracts, tokenId: bigint): Promise<Boost> {
  const p = await c.css.getPosition(tokenId);
  const expiryTimestamp = BigInt(p.expiryTimestamp);
  return {
    multiplier18: BigInt(p.multiplier18),
    expiryTimestamp,
    expiryEpoch: expiryTimestamp === 0n ? 0n : await c.chronos.epochAtTimestamp(expiryTimestamp),
  };
}

/**
 * What a position's score in an epoch grows by since it last settled there:
 * the node's score per stake now (`cur`) and at that settlement (`last`), and,
 * in the epoch the position's lock expires, at the second before it
 * (`beforeExpiry`; 0 in every other epoch).
 */
export type ScoreSpan = { epoch: bigint; cur: bigint; last: bigint; beforeExpiry: bigint };

/**
 * The score a position of raw stake `raw` and boost `boost` earns over `s`, as
 * `StakingV10._delegatorIncrementForEpoch` integrates it: at raw ×
 * multiplier18 / 1e18 in an epoch before the one its lock expires in, at raw
 * after it, and in that epoch at the boosted rate up to the second before the
 * expiry and at raw after it. A tier-0 position earns at raw throughout.
 */
export function scoreIncrement(s: ScoreSpan, raw: bigint, boost: Boost): bigint {
  if (s.cur <= s.last) return 0n;
  const boosted = (raw * boost.multiplier18) / SCALE18;
  if (boost.expiryTimestamp === 0n) return (raw * (s.cur - s.last)) / SCALE18;
  if (s.epoch < boost.expiryEpoch) return (boosted * (s.cur - s.last)) / SCALE18;
  if (s.epoch > boost.expiryEpoch || boosted === raw || s.beforeExpiry <= s.last) {
    return (raw * (s.cur - s.last)) / SCALE18;
  }
  return (boosted * (s.beforeExpiry - s.last)) / SCALE18 + (raw * (s.cur - s.beforeExpiry)) / SCALE18;
}

/**
 * The node's score per stake in `epoch` at the second before `boost`'s lock
 * expires, where `epoch` is the one it expires in; else 0.
 */
async function beforeExpiryIn(c: Contracts, node: bigint, epoch: bigint, boost: Boost): Promise<bigint> {
  if (boost.expiryTimestamp === 0n || epoch !== boost.expiryEpoch) return 0n;
  return c.rss.findScorePerStakeAt(node, epoch, boost.expiryTimestamp - 1n);
}

/** What a claim reads of one epoch: the score-per-stake inputs of the position, the node's score, the net. */
type EpochInputs = ScoreSpan & { settled: bigint; nodeScore: bigint; net: bigint };

/** Each epoch's inputs from views; `nets` overrides StakingKPI's net, by epoch, with nets read earlier. */
async function inputsOf(
  c: Contracts,
  tokenId: bigint,
  node: bigint,
  from: bigint,
  to: bigint,
  boost: Boost,
  nets?: ReadonlyMap<bigint, bigint>,
): Promise<EpochInputs[]> {
  const key = delegatorKey(tokenId);
  const out: EpochInputs[] = [];
  for (let e = from; e <= to; e++) {
    const cur = await c.rss.getEpochLastScorePerStake(node, e);
    if (cur === 0n) {
      out.push({ epoch: e, cur, settled: 0n, last: 0n, beforeExpiry: 0n, nodeScore: 0n, net: 0n });
      continue;
    }
    out.push({
      epoch: e,
      cur,
      settled: await c.rss.getEpochNodeDelegatorScore(e, node, key),
      last: await c.rss.getDelegatorLastSettledNodeEpochScorePerStake(e, node, key),
      beforeExpiry: await beforeExpiryIn(c, node, e, boost),
      nodeScore: await c.rss.getNodeEpochScore(e, node),
      net: nets?.get(e) ?? (await c.kpi.getNetNodeRewards(node, e)),
    });
  }
  return out;
}

/**
 * An epoch's reward to a position of raw stake `raw` and boost `boost`, as
 * `StakingV10._claim` computes it: its settled score plus what it earned since
 * it last settled (`scoreIncrement`), times the node's net over its score.
 */
const rewardIn = (x: EpochInputs, raw: bigint, boost: Boost): EpochReward => {
  if (x.cur === 0n) return { epoch: x.epoch, scored: false, score: 0n, nodeScore: 0n, net: 0n, reward: 0n };
  const score = x.settled + scoreIncrement(x, raw, boost);
  const reward = x.nodeScore === 0n || score === 0n ? 0n : (score * x.net) / x.nodeScore;
  return { epoch: x.epoch, scored: true, score, nodeScore: x.nodeScore, net: x.net, reward };
};

/**
 * What one claim pays position `tokenId`, of raw stake `raw`, on `node` for
 * epochs from..to, at the boost it holds now (`boostOf`: a lock's multiplier
 * until it expires), with StakingKPI's nets, or `nets` read earlier.
 */
export async function claimPreview(
  c: Contracts,
  tokenId: bigint,
  node: bigint,
  from: bigint,
  to: bigint,
  raw: bigint,
  nets?: ReadonlyMap<bigint, bigint>,
): Promise<ClaimPreview> {
  const boost = await boostOf(c, tokenId);
  const per = (await inputsOf(c, tokenId, node, from, to, boost, nets)).map((x) => rewardIn(x, raw, boost));
  return { total: per.reduce((a, r) => a + r.reward, 0n), per };
}

/** The score position `tokenId`, of raw stake `raw`, holds so far in `epoch` on `node`, at the boost it holds now. */
export async function positionScore(c: Contracts, tokenId: bigint, node: bigint, epoch: bigint, raw: bigint): Promise<bigint> {
  const key = delegatorKey(tokenId);
  const boost = await boostOf(c, tokenId);
  const cur = await c.rss.getEpochLastScorePerStake(node, epoch);
  const settled = await c.rss.getEpochNodeDelegatorScore(epoch, node, key);
  const last = await c.rss.getDelegatorLastSettledNodeEpochScorePerStake(epoch, node, key);
  const beforeExpiry = await beforeExpiryIn(c, node, epoch, boost);
  return settled + scoreIncrement({ epoch, cur, last, beforeExpiry }, raw, boost);
}

/** StakingKPI's net of `node` in each epoch from..to, and whether a claim has split the epoch yet. */
export async function kpiNets(c: Contracts, node: bigint, from: bigint, to: bigint): Promise<{ nets: Map<bigint, bigint>; split: Map<bigint, boolean> }> {
  const nets = new Map<bigint, bigint>();
  const split = new Map<bigint, boolean>();
  for (let e = from; e <= to; e++) {
    nets.set(e, await c.kpi.getNetNodeRewards(node, e));
    split.set(e, await c.css.isOperatorFeeClaimedForEpoch(node, e));
  }
  return { nets, split };
}

export type PoolShare = {
  nodeScore: bigint;
  publishingShare: bigint;
  feeBps: bigint;
  netWithPool: bigint;
  netWithoutPool: bigint;
  rewardWithPool: bigint;
  rewardWithoutPool: bigint;
  poolShare: bigint;
};

/**
 * The publishing pool of epoch `e` as `StakingV10` pays it: from 10.2.0, net of
 * what accounts scheduled in full spent from it on services from their base, as
 * the Hub's `ServiceSpendingStorage` records where it holds one, and 0 when that
 * is the larger. An older `StakingV10` reads the pool in full.
 */
export async function publishingPoolOf(c: Contracts, e: bigint): Promise<bigint> {
  const pool = await c.es.getEpochPool(1, e);
  if (!atLeastVersion(await c.sv10.version(), '10.2.0')) return pool;
  const storage = await c.sv10.serviceSpendingStorage();
  if (storage === ethers.ZeroAddress) return pool;
  const spending = new ethers.Contract(storage, ['function epochServiceSpend(uint256) view returns (uint96)'], c.es.runner);
  const spent: bigint = await spending.getFunction('epochServiceSpend').staticCall(e);
  return pool > spent ? pool - spent : 0n;
}

/** A position's reward in epoch `e` with the pool and without it: the share of the pool it is paid. */
export async function poolShareOf(c: Contracts, node: bigint, e: bigint, score: bigint, net: bigint): Promise<PoolShare> {
  const nodeScore = await c.rss.getNodeEpochScore(e, node);
  const allScore = await c.rss.getAllNodesEpochScore(e);
  const stakerPool = await publishingPoolOf(c, e);
  const publishingShare = allScore === 0n ? 0n : (stakerPool * nodeScore) / allScore;
  const feeBps = await c.ps.getOperatorFeePercentageByTimestampReverse(node, (await c.chronos.timestampForEpoch(e + 1n)) - 1n);
  const maxFee = await c.params.maxOperatorFee();
  const netWithoutPool = publishingShare - (publishingShare * feeBps) / maxFee;
  const rewardWithPool = nodeScore === 0n ? 0n : (score * net) / nodeScore;
  const rewardWithoutPool = nodeScore === 0n ? 0n : (score * netWithoutPool) / nodeScore;
  return { nodeScore, publishingShare, feeBps, netWithPool: net, netWithoutPool, rewardWithPool, rewardWithoutPool, poolShare: rewardWithPool - rewardWithoutPool };
}

/** An epoch as storage keeps it, and the pool `epochPool` reads from it. */
export type EpochNumbers = {
  epoch: bigint;
  walletFunding: bigint;
  accountFunding: bigint;
  /** What was funded for the epoch's own subscriptions. */
  money: bigint;
  totalServed: bigint;
  totalWeighted: bigint;
  /** The λ the epoch took when its first value counted; 0 until then. */
  lambdaBps: bigint;
  pool: bigint;
};

export async function epochNumbers(c: Contracts, e: bigint): Promise<EpochNumbers> {
  const funded = await c.qis.fundingIn(e);
  const totals = await c.qis.getEpochTotals(e);
  return {
    epoch: e,
    walletFunding: funded.wallet,
    accountFunding: funded.account,
    money: funded.wallet + funded.account,
    totalServed: totals.totalServed,
    totalWeighted: totals.totalWeighted,
    lambdaBps: totals.lambdaBps,
    pool: await c.qs.epochPool(e),
  };
}

/**
 * The rollover rule over consecutive epochs from activation, worked out without
 * the contract: an epoch with no value has a pool of 0, and its money waits for
 * the next epoch with value, whose pool takes all of it. `waiting` is what is
 * still waiting after the last epoch.
 */
export function poolsFromMoney(epochs: readonly { money: bigint; totalServed: bigint }[]): { pools: bigint[]; waiting: bigint } {
  let waiting = 0n;
  const pools = epochs.map((x) => {
    waiting += x.money;
    if (x.totalServed === 0n) return 0n;
    const pool = waiting;
    waiting = 0n;
    return pool;
  });
  return { pools, waiting };
}

/** A node's gross from a pool, worked out without the contract: each term floored on its own, the second by R when no node has a score. */
export function grossOf(pool: bigint, lambdaBps: bigint, node: { servedValue: bigint; weightedValue: bigint }, totals: { totalServed: bigint; totalWeighted: bigint }): bigint {
  if (node.servedValue === 0n) return 0n;
  const first = (pool * (BPS - lambdaBps) * node.servedValue) / (BPS * totals.totalServed);
  const second = totals.totalWeighted === 0n ? (pool * lambdaBps * node.servedValue) / (BPS * totals.totalServed) : (pool * lambdaBps * node.weightedValue) / (BPS * totals.totalWeighted);
  return first + second;
}
