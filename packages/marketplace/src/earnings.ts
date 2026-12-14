// SPDX-License-Identifier: Apache-2.0

/**
 * How the seller is paid (`GET /api/marketplace/seller/earnings`), as the
 * chain computes it (OT-RFC-27). Buyers pay the epoch's pool, not this node.
 * Once the epoch ends, the pool is shared between the nodes that sold:
 *
 *   gross = pool × (1 − λ) × R / ΣR + pool × λ × QIS / ΣQIS
 *
 * R is what a node landed and counted, at each subscription's discount; QIS is
 * that value at the node's stake factor; λ is what the epoch took when its
 * first value counted (`QueryInferenceSettlement.queryInferenceGross`). With no
 * value at a stake factor on the network, the second part takes R's share.
 * The chain pays a node nothing for an epoch in which it has no proof score,
 * and takes the operator fee in force at the epoch's last second from what it
 * pays (`StakingV10`); the delegators share the rest. That fee applies to the
 * node's whole reward, this pool's and publishing's, so this pool's part of
 * the split can differ from the chain's by a floor.
 *
 * This epoch's figures are an estimate until it ends:
 *   - served, landed and counted are the seller's ledger's, at face value:
 *     every receipt it answered, those landed, and what of them counted;
 *   - the share and the reward are the chain's;
 *   - the costs are what selling cost this epoch: the landed batches'
 *     execution gas (gasUsed at the receipt's gas price; a chain's L1 data
 *     fee, as an OP-stack chain charges, is on top and not counted), and the
 *     TRAC the offers' extensions paid.
 * Each ended epoch the ledger knows, newest first, gives its pool, what this
 * node landed, its share, the reward the chain pays for it (none without a
 * proof score), the operator fee and the landing gas. The first claim for the
 * node and epoch takes the fee over the largest fee it finds, and the chain
 * keeps the split it made: a claimed epoch's operator fee is this pool's part
 * of that split, and an unclaimed one's is taken over the largest fee the
 * chain has now, as a claim would take it. What the chain says of the epochs
 * before the last ended one never changes, so it is kept once read, but for
 * the fee, read again until a claim has taken it. What the ledger landed of
 * each, and its gas, is read each time: a batch can resolve on the node long
 * after its epoch ended.
 *
 * A claim divides by the largest fee, and fails while it is 0 or under the
 * epoch's fee: nobody can claim the epoch until it is set again. The split is
 * then shown as a fee of 0 makes it, or the operator taking the whole reward
 * under a smaller largest fee, and marked as one no claim can make now
 * (`claimBlocked`). A claim made while the query/inference settlement was out
 * of the Hub split publishing's share alone, and paid none of this pool for
 * the epoch, for good: its row shows no reward and no fee from it
 * (`claimedWithoutPool`). The chain does not say so; it is told from the net
 * the claim left (`claimedSplit` in the chain package), which cannot tell a
 * claim made under a largest fee that has changed since, nor one whose fee is
 * the largest fee: those rows show the pool as paid.
 */
import type { MarketplaceChainAdapter, NodeEpoch, OperatorFee } from '@origintrail-official/dkg-chain';
import type { BatchRecord } from './ledger.js';
import type { Seller } from './seller.js';
import { amount } from './views.js';

/** How many ended epochs the earnings list, newest first: as many as Operate lists. */
export const EARNINGS_ENDED_EPOCHS = 6;

const BPS = 10_000n;

/** A node without an identity has no fee. */
const NO_FEE: OperatorFee = { fee: 0n, max: 0n };

/** This node's share of an epoch's pool, as the chain blends it. */
export interface EarningsShare {
  /** λ in basis points: the epoch takes it when its first value counts, and keeps it. */
  lambdaBps: number;
  /** R: what this node landed and counted, at each subscription's discount; ΣR, every node's. */
  counted: string;
  countedTrac: string;
  networkCounted: string;
  networkCountedTrac: string;
  /** QIS: R at this node's stake factor; ΣQIS, every node's. */
  weighted: string;
  weightedTrac: string;
  networkWeighted: string;
  networkWeightedTrac: string;
  byValueBps: number;
  byWeightedBps: number;
  blendedBps: number;
}

/** One ended epoch: its pool, what this node landed, its share, the reward the chain pays and its fee, and the landing gas. */
export interface EarningsEpoch {
  epoch: number;
  pool: string;
  poolTrac: string;
  landed: string;
  landedTrac: string;
  /** The gross against the pool. */
  shareBps: number;
  /**
   * What the chain pays this node for the epoch: its gross, or nothing without a proof score, or when its first claim
   * left this pool out (`claimedWithoutPool`).
   */
  reward: string;
  rewardTrac: string;
  operatorFee: string;
  operatorFeeTrac: string;
  /** The landed batches' execution gas, in ETH wei. */
  gas: string;
  gasEther: string;
  /** Whether the node had a proof score in the epoch: without one, the chain paid it nothing. */
  proved: boolean;
  /**
   * Whether no claim of the epoch can be made now: the node has a proof score, no claim has taken the fee, and the
   * chain's largest fee is 0 or under the epoch's fee, which a claim fails on. The split shown is not one a claim makes.
   */
  claimBlocked: boolean;
  /**
   * Whether the epoch's first claim was made while the query/inference settlement was out of the Hub: it split
   * publishing's share alone, so the chain pays none of this pool for the epoch, and `reward` and `operatorFee` are 0.
   */
  claimedWithoutPool: boolean;
}

/** `GET /seller/earnings`. */
export interface Earnings {
  epoch: number;
  endsAt: number;
  served: { calls: number; value: string; valueTrac: string };
  landed: { receipts: number; value: string; valueTrac: string };
  counted: { value: string; valueTrac: string };
  /** The epoch's pool: the chain's once a node's value counts in it, and until then what buyers funded it with. */
  pool: { value: string; valueTrac: string };
  share: EarningsShare;
  /** The chain's gross for this node, as if the epoch ended now. */
  reward: { value: string; valueTrac: string };
  /** Whether this node has a proof score in the epoch so far: without one by its end, the chain pays it nothing. */
  proved: boolean;
  /** As `EarningsEpoch.claimBlocked`: a claim of this epoch, once it ends, would fail on the largest fee the chain has now. */
  claimBlocked: boolean;
  operatorFeeBps: number;
  operator: { value: string; valueTrac: string };
  delegators: { value: string; valueTrac: string };
  /** Receipts served this epoch that have not landed. */
  waiting: { receipts: number; value: string; valueTrac: string };
  ended: EarningsEpoch[];
  costs: {
    /** `unpriced`: landed batches whose receipts said no gas price, as those of earlier releases: their gas is not in `gas`. */
    landing: { batches: number; gas: string; gasEther: string; unpriced: number };
    offers: { extended: number; trac: string; tracTrac: string };
  };
}

/** What the chain says of a node's epoch: its record, the epoch's totals, the pool, its gross, proof and fee. */
async function chainEpoch(chain: MarketplaceChainAdapter, identityId: bigint, epoch: number) {
  const known = identityId > 0n;
  const none: NodeEpoch = { servedValue: 0n, weightedValue: 0n };
  const [node, totals, pool, gross, score, fee] = await Promise.all([
    known ? chain.getNodeEpoch(identityId, epoch) : none,
    chain.getEpochTotals(epoch),
    chain.epochPool(epoch),
    known ? chain.queryInferenceGross(epoch, identityId) : 0n,
    known ? chain.getNodeEpochScore(epoch, identityId) : 0n,
    known ? chain.getOperatorFee(identityId, epoch) : NO_FEE,
  ]);
  return { node, totals, pool, gross, proved: score > 0n, fee };
}

const isWei = (value: string | undefined): boolean => value !== undefined && /^\d+$/.test(value);

/** The landed batches' execution gas: what those with a gas price cost, and how many have none. */
function landingGas(batches: readonly BatchRecord[]): { batches: number; gas: bigint; unpriced: number } {
  const landed = batches.filter((b) => b.state === 'landed');
  // A summary's batches are read back as written: one whose gas is not a whole number counts as unpriced.
  const priced = landed.filter((b) => isWei(b.gasUsed) && isWei(b.gasPrice));
  const gas = priced.reduce((sum, b) => sum + BigInt(b.gasUsed!) * BigInt(b.gasPrice!), 0n);
  return { batches: landed.length, gas, unpriced: landed.length - priced.length };
}

const bpsOf = (part: bigint, whole: bigint): number => (whole > 0n ? Number((part * BPS) / whole) : 0);

/**
 * The operator's part of `reward`, as a claim takes it: `reward × fee / max`, floored. Where no claim can take it, none
 * when the largest fee is 0, and at most the whole reward when it is under the fee.
 */
const operatorPart = (reward: bigint, { fee, max }: OperatorFee): bigint => {
  const part = max > 0n ? (reward * fee) / max : 0n;
  return part < reward ? part : reward;
};

/** Whether no claim of an epoch with `fee` can be made now: one would divide by the largest fee, and fails at 0 or under the fee. */
const claimBlocked = (proved: boolean, { fee, max, claimed }: OperatorFee): boolean => proved && !claimed && (max === 0n || fee > max);

/** The share the chain blends: R against ΣR, QIS against ΣQIS (R's share when no node has any), by the epoch's λ. */
function shareOf(node: NodeEpoch, totals: { totalServed: bigint; totalWeighted: bigint; lambdaBps: number }): EarningsShare {
  const lambda = BigInt(totals.lambdaBps);
  const byValueBps = bpsOf(node.servedValue, totals.totalServed);
  const weighted = totals.totalWeighted > 0n;
  const byWeightedBps = weighted ? bpsOf(node.weightedValue, totals.totalWeighted) : byValueBps;
  // Each part in basis points, scaled once more by BPS, so the blend floors once.
  const part = (weight: bigint, value: bigint, total: bigint) => (total > 0n ? (weight * value * BPS) / total : 0n);
  const byValue = part(BPS - lambda, node.servedValue, totals.totalServed);
  const byWeighted = weighted ? part(lambda, node.weightedValue, totals.totalWeighted) : part(lambda, node.servedValue, totals.totalServed);
  return {
    lambdaBps: totals.lambdaBps,
    ...amount('counted', node.servedValue),
    ...amount('networkCounted', totals.totalServed),
    ...amount('weighted', node.weightedValue),
    ...amount('networkWeighted', totals.totalWeighted),
    byValueBps,
    byWeightedBps,
    blendedBps: Number((byValue + byWeighted) / BPS),
  };
}

type ChainEpoch = Awaited<ReturnType<typeof chainEpoch>>;

/**
 * What the chain says of the ended epochs that can no longer change, kept once read, by seller. Their fee is read again
 * until a claim has taken it: until then the largest fee can change, and a claim takes the one it finds.
 */
const settledEpochs = new WeakMap<Seller, Map<number, ChainEpoch>>();

/**
 * An ended epoch's operator part of `reward`. Once a claim took the fee, the chain keeps the split it made of the node's
 * whole reward, publishing's share included: this pool's part of it, `reward × (nodeReward − net) / nodeReward`,
 * floored. Until then, the fee over the largest fee `fee` was read with, now.
 */
function endedOperatorPart(reward: bigint, fee: OperatorFee): bigint {
  const split = fee.claimed;
  if (!split) return operatorPart(reward, fee);
  return split.nodeReward > 0n ? (reward * (split.nodeReward - split.net)) / split.nodeReward : 0n;
}

/** One ended epoch, as the chain pays it and as the ledger landed it now, its fee read now or claimed. */
function endedEpoch(seller: Seller, epoch: number, { pool, gross, proved, fee }: ChainEpoch): EarningsEpoch {
  const { summary, batches } = seller.ledger.epochReport(epoch);
  const withoutPool = fee.claimed?.withoutQueryInference === true;
  const reward = proved && !withoutPool ? gross : 0n;
  return {
    epoch,
    ...amount('pool', pool),
    ...amount('landed', BigInt(summary.landedValue)),
    shareBps: bpsOf(gross, pool),
    ...amount('reward', reward),
    ...amount('operatorFee', endedOperatorPart(reward, fee)),
    ...amount('gas', landingGas(batches).gas, 'Ether'),
    proved,
    claimBlocked: claimBlocked(proved, fee),
    claimedWithoutPool: withoutPool,
  };
}

/** How the seller is paid: this epoch as an estimate, the ended epochs the ledger knows, and this epoch's costs. */
export async function earningsView(seller: Seller): Promise<Earnings> {
  const chain = seller.chain;
  const [times, identityId] = await Promise.all([chain.getEpochTimes(), chain.getIdentityId()]);
  const epoch = times.epoch;
  const live = await chainEpoch(chain, identityId, epoch);
  const { summary, batches } = seller.ledger.epochReport(epoch);
  const unpaid = [...seller.ledger.inState('refused', epoch), ...seller.ledger.inState('missed', epoch)]
    .reduce((sum, c) => sum + BigInt(c.receipt.valueWei), 0n);
  const pool = live.pool > 0n ? live.pool : await chain.fundingIn(epoch).then((f) => f.wallet + f.account);
  const operator = operatorPart(live.gross, live.fee);
  const landing = landingGas(batches);
  const offers = (await seller.offers?.extensionsIn(epoch)) ?? { extended: 0, trac: 0n };

  let settled = settledEpochs.get(seller);
  if (!settled) settledEpochs.set(seller, (settled = new Map()));
  const ended: EarningsEpoch[] = [];
  for (const e of seller.ledger.epochs().filter((x) => x < epoch).slice(-EARNINGS_ENDED_EPOCHS).reverse()) {
    // A batch of the last ended epoch can still land on chain: what the chain says of that epoch is read each time.
    const kept = settled.get(e);
    // A claim can take a kept epoch's fee at any time, and fixes its split: until one has, the fee is read again.
    const onChain = !kept ? await chainEpoch(chain, identityId, e)
      : kept.fee.claimed || identityId === 0n ? kept : { ...kept, fee: await chain.getOperatorFee(identityId, e) };
    if (e < epoch - 1) settled.set(e, onChain);
    // The ledger's side is read each time: a batch can resolve on the node long after its epoch ended.
    ended.push(endedEpoch(seller, e, onChain));
  }

  return {
    epoch,
    endsAt: times.endsAt,
    served: { calls: Object.values(summary.counts).reduce((n, c) => n + c, 0), ...amount('value', BigInt(summary.heldValue) + BigInt(summary.landedValue) + unpaid) },
    landed: { receipts: summary.counts.landed, ...amount('value', BigInt(summary.landedValue)) },
    counted: amount('value', BigInt(summary.counted)),
    pool: amount('value', pool),
    share: shareOf(live.node, live.totals),
    reward: amount('value', live.gross),
    proved: live.proved,
    claimBlocked: claimBlocked(live.proved, live.fee),
    operatorFeeBps: bpsOf(live.fee.fee, live.fee.max),
    operator: amount('value', operator),
    delegators: amount('value', live.gross - operator),
    waiting: { receipts: summary.counts.served + summary.counts.sent, ...amount('value', BigInt(summary.heldValue)) },
    ended,
    costs: {
      landing: { batches: landing.batches, ...amount('gas', landing.gas, 'Ether'), unpriced: landing.unpriced },
      offers: { extended: offers.extended, ...amount('trac', offers.trac) },
    },
  };
}
