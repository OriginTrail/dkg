// SPDX-License-Identifier: Apache-2.0
/**
 * The seller's earnings (earnings.ts) against MockChainAdapter's marketplace,
 * on a clock the tests set: this epoch as an estimate (served, landed and
 * counted from the ledger; the pool, the share and the reward from the chain;
 * the operator fee's split; what waits to land; the landing gas), the pool
 * buyers funded until a value counts, the ended epochs newest first with
 * nothing paid without a proof score, what the chain says of those that can
 * no longer change read once and what the ledger landed of them each time,
 * the share as the chain blends it, the operator's part at the fee over the
 * largest fee, and once a claim took an epoch's fee the split it made, the
 * landing gas of batches without a gas price counted apart, and a node
 * without an identity.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  MockChainAdapter,
  SERVICE_CLASS_INFERENCE,
  marketplaceChainOf,
  signServiceRequest,
  type EpochTimes,
  type MarketplaceChainAdapter,
  type MarketplaceDomain,
  type ServiceRequest,
} from '@origintrail-official/dkg-chain';
import { EARNINGS_ENDED_EPOCHS, Seller, earningsView, landNowView, requestToWire, serviceIdOf, type Connector, type Earnings } from '../src/index.js';

const SELLER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const SESSION = new ethers.Wallet(`0x${'33'.repeat(32)}`);
const BUYER = ethers.getAddress(`0x${'b1'.repeat(20)}`);
const MODEL = 'urn:test:model:earnings';
const A = serviceIdOf(MODEL);
const PRICE = 10n;
const HOUR = 3_600;
const BODY = { messages: [{ role: 'user' as const, content: 'synthetic question' }], max_tokens: 50 };
/** What a call is worth: its 20 tokens at the price. */
const CALL = 200n;
/** The mock's gas price, and the gas a batch of `items` uses. */
const GWEI = 10n ** 9n;
const gasOf = (items: bigint) => (60_000n + 15_000n * items) * GWEI;
const trac = (wei: bigint) => ethers.formatEther(wei);

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let domain: MarketplaceDomain;
let subscriptionId: string;
let clock: number;
let nonce: number;

const backend: Connector = { kind: 'openai', complete: async () => ({ content: 'synthetic answer', promptTokens: 12, completionTokens: 8 }) };

async function started(): Promise<Seller> {
  const seller = new Seller({
    chain, dir, signer: SELLER.address, peerId: 'seller-peer', wallets: [SELLER.address], stopServingSeconds: 180, tickSeconds: 300,
    services: [{ model: MODEL, serviceId: A, pricePerUnit: PRICE, capacity: null, provenance: 'upstream-claimed', connector: backend }],
  });
  await seller.load();
  await seller.tick();
  return seller;
}

/** A buyer's subscription for this epoch, funded from its wallet. */
async function fund(): Promise<void> {
  const { epoch } = await chain.getEpochTimes();
  subscriptionId = (await chain.fundFromWallet({
    epoch, sessionKey: SESSION.address, planDigest: ethers.ZeroHash,
    budgets: [{ serviceId: A, serviceClass: SERVICE_CLASS_INFERENCE, value: 10n ** 6n, maxPricePerUnit: 100n }],
  }, { from: BUYER })).subscriptionId;
}

async function serve(seller: Seller, n: number): Promise<void> {
  const { now } = await chain.getEpochTimes();
  for (let i = 0; i < n; i++) {
    const request: ServiceRequest = {
      subscriptionId, serviceId: A, seller: seller.gate.identityId, nonce: BigInt(nonce++), pricePerUnit: PRICE,
      maxUnits: 1_000n, maxValueWei: 10_000n, issuedAt: now, expiry: now + 600,
    };
    const answer = await seller.serve({ request: requestToWire(request), signature: signServiceRequest(SESSION.privateKey, domain, request), body: BODY });
    expect(answer.ok).toBe(true);
  }
}

/** Land what was served. */
async function land(seller: Seller): Promise<void> {
  clock += 31;
  await landNowView(seller);
}

/** End this epoch: the next one starts with a subscription of its own, and the seller ticks in it. */
async function nextEpoch(seller: Seller): Promise<void> {
  mock.__advanceEpoch();
  clock = HOUR;
  await fund();
  await seller.tick();
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-earnings-'));
  mock = new MockChainAdapter('mock:31337', SELLER.address);
  mock.setMockACKSigner(SELLER);
  await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  const real = chain.getEpochTimes.bind(chain);
  vi.spyOn(chain, 'getEpochTimes').mockImplementation(async (): Promise<EpochTimes> => {
    const t = await real();
    return { ...t, now: t.startsAt + clock };
  });
  domain = (await chain.getMarketplaceContracts()).requestDomain;
  clock = HOUR;
  nonce = 0;
  await chain.approveServiceSubscriptionsWallet(10n ** 24n, { from: BUYER });
  await fund();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("the seller's earnings", () => {
  it("shows this epoch as an estimate: the ledger's served, landed and counted, the chain's pool, share and reward, the fee's split, what waits and the landing gas", async () => {
    const seller = await started();
    await serve(seller, 3);
    await land(seller);
    await serve(seller, 1);
    const times = await chain.getEpochTimes();
    const id = seller.gate.identityId;
    const [pool, gross, node, totals] = await Promise.all([
      chain.epochPool(times.epoch), chain.queryInferenceGross(times.epoch, id), chain.getNodeEpoch(id, times.epoch), chain.getEpochTotals(times.epoch),
    ]);
    expect(gross).toBeGreaterThan(0n);
    expect(node.servedValue).toBeGreaterThan(0n);
    // The mock's operator fee is 10%.
    const operator = gross / 10n;
    expect(await earningsView(seller)).toEqual({
      epoch: times.epoch,
      endsAt: times.endsAt,
      served: { calls: 4, value: String(4n * CALL), valueTrac: trac(4n * CALL) },
      landed: { receipts: 3, value: String(3n * CALL), valueTrac: trac(3n * CALL) },
      counted: { value: String(3n * CALL), valueTrac: trac(3n * CALL) },
      pool: { value: String(pool), valueTrac: trac(pool) },
      share: {
        lambdaBps: totals.lambdaBps,
        counted: String(node.servedValue), countedTrac: trac(node.servedValue),
        networkCounted: String(totals.totalServed), networkCountedTrac: trac(totals.totalServed),
        weighted: String(node.weightedValue), weightedTrac: trac(node.weightedValue),
        networkWeighted: String(totals.totalWeighted), networkWeightedTrac: trac(totals.totalWeighted),
        // The only node that sold: all of the pool.
        byValueBps: 10_000, byWeightedBps: 10_000, blendedBps: 10_000,
      },
      reward: { value: String(gross), valueTrac: trac(gross) },
      proved: true,
      claimBlocked: false,
      operatorFeeBps: 1_000,
      operator: { value: String(operator), valueTrac: trac(operator) },
      delegators: { value: String(gross - operator), valueTrac: trac(gross - operator) },
      waiting: { receipts: 1, value: String(CALL), valueTrac: trac(CALL) },
      ended: [],
      costs: {
        landing: { batches: 1, gas: String(gasOf(3n)), gasEther: trac(gasOf(3n)), unpriced: 0 },
        offers: { extended: 0, trac: '0', tracTrac: trac(0n) },
      },
    });
  });

  it('shows the pool buyers funded until a value counts in it, and counts refused and missed receipts as served', async () => {
    const seller = await started();
    await serve(seller, 4);
    const { epoch } = await chain.getEpochTimes();
    const [refused, missed] = seller.ledger.inState('served', epoch);
    await seller.ledger.recordRefused(refused!.requestDigest, 'BudgetExceeded');
    await seller.ledger.recordMissed([missed!.requestDigest]);
    expect(await chain.epochPool(epoch)).toBe(0n);
    const funded = await chain.fundingIn(epoch);
    expect(funded.wallet + funded.account).toBeGreaterThan(0n);
    expect(await earningsView(seller)).toMatchObject({
      served: { calls: 4, value: String(4n * CALL) },
      landed: { receipts: 0, value: '0' },
      counted: { value: '0' },
      pool: { value: String(funded.wallet + funded.account) },
      share: { counted: '0', networkCounted: '0', byValueBps: 0, byWeightedBps: 0, blendedBps: 0 },
      reward: { value: '0' },
      operator: { value: '0' },
      delegators: { value: '0' },
      waiting: { receipts: 2, value: String(2n * CALL) },
      costs: { landing: { batches: 0, gas: '0', unpriced: 0 } },
    });
  });

  it('lists at most six ended epochs, newest first: the pool, what landed, the share, the reward the chain pays (none without a proof score), its fee and the landing gas', async () => {
    const seller = await started();
    const ended: number[] = [];
    for (let i = 0; i <= EARNINGS_ENDED_EPOCHS; i++) {
      await serve(seller, 1);
      await land(seller);
      ended.push((await chain.getEpochTimes()).epoch);
      await nextEpoch(seller);
    }
    const unproved = ended[2]!;
    const score = chain.getNodeEpochScore.bind(chain);
    vi.spyOn(chain, 'getNodeEpochScore').mockImplementation(async (epoch, identityId) => (epoch === unproved ? 0n : score(epoch, identityId)));
    const earnings = await earningsView(seller);
    expect(earnings.ended.map((row) => row.epoch)).toEqual(ended.slice(1).reverse());
    for (const row of earnings.ended) {
      const [pool, gross] = await Promise.all([chain.epochPool(row.epoch), chain.queryInferenceGross(row.epoch, seller.gate.identityId)]);
      expect(gross).toBeGreaterThan(0n);
      const reward = row.epoch === unproved ? 0n : gross;
      expect(row).toEqual({
        epoch: row.epoch,
        pool: String(pool), poolTrac: trac(pool),
        landed: String(CALL), landedTrac: trac(CALL),
        shareBps: Number((gross * 10_000n) / pool),
        reward: String(reward), rewardTrac: trac(reward),
        operatorFee: String(reward / 10n), operatorFeeTrac: trac(reward / 10n),
        gas: String(gasOf(1n)), gasEther: trac(gasOf(1n)),
        proved: row.epoch !== unproved,
        claimBlocked: false,
        claimedWithoutPool: false,
      });
    }
  });

  it('reads an ended epoch once it can no longer change, and the last ended epoch each time', async () => {
    const seller = await started();
    for (let i = 0; i < 3; i++) {
      await serve(seller, 1);
      await land(seller);
      await nextEpoch(seller);
    }
    const { epoch } = await chain.getEpochTimes();
    const first = await earningsView(seller);
    const reads = vi.spyOn(chain, 'queryInferenceGross');
    const again = await earningsView(seller);
    expect(reads.mock.calls.map(([e]) => e)).toEqual([epoch, epoch - 1]);
    expect(again.ended).toEqual(first.ended);
    expect(again.ended.map((row) => row.epoch)).toEqual([epoch - 1, epoch - 2, epoch - 3]);
  });

  it("takes a kept epoch's operator fee over the largest fee the chain has now, as a claim does", async () => {
    const seller = await started();
    for (let i = 0; i < 3; i++) {
      await serve(seller, 1);
      await land(seller);
      await nextEpoch(seller);
    }
    const { epoch } = await chain.getEpochTimes();
    const kept = epoch - 2;
    // Read once at a fee of 1,000 over 10,000: a tenth.
    const first = (await earningsView(seller)).ended.find((row) => row.epoch === kept)!;
    const reward = BigInt(first.reward);
    expect(reward).toBeGreaterThan(0n);
    expect(first.operatorFee).toBe(String(reward / 10n));
    // The largest fee drops to 5,000: a claim now takes a fifth, and so does the epoch's row, read from the chain no more.
    const fee = chain.getOperatorFee.bind(chain);
    vi.spyOn(chain, 'getOperatorFee').mockImplementation(async (identityId, e) => ({ ...(await fee(identityId, e)), max: 5_000n }));
    const reads = vi.spyOn(chain, 'queryInferenceGross');
    const again = (await earningsView(seller)).ended.find((row) => row.epoch === kept)!;
    expect(again).toEqual({ ...first, operatorFee: String(reward / 5n), operatorFeeTrac: trac(reward / 5n) });
    expect(reads.mock.calls.map(([e]) => e)).not.toContain(kept);
  });

  it("keeps the split a claim made of an ended epoch's reward whatever the largest fee becomes, reading a kept epoch's fee until one has", async () => {
    const seller = await started();
    for (let i = 0; i < 3; i++) {
      await serve(seller, 1);
      await land(seller);
      await nextEpoch(seller);
    }
    const { epoch } = await chain.getEpochTimes();
    const [last, claimed, later] = [epoch - 1, epoch - 2, epoch - 3];
    const fees = (earnings: Earnings) => new Map(earnings.ended.map((row) => [row.epoch, BigInt(row.operatorFee)]));
    // Kept at a fee of 1,000 over 10,000, nothing claimed: a tenth of each reward.
    const first = await earningsView(seller);
    const rewards = new Map(first.ended.map((row) => [row.epoch, BigInt(row.reward)]));
    const r = (e: number) => rewards.get(e)!;
    for (const e of [last, claimed, later]) expect(r(e) > 0n && r(e) % 20n === 0n).toBe(true);
    expect(fees(first)).toEqual(new Map([[last, r(last) / 10n], [claimed, r(claimed) / 10n], [later, r(later) / 10n]]));

    // A claim took a kept epoch's fee while the largest fee was 4,000: a quarter of the node's whole reward, four times
    // this pool's with publishing's share. The largest fee is 5,000 now.
    const splits = new Map<number, { nodeReward: bigint; net: bigint }>();
    const quarter = (nodeReward: bigint) => ({ nodeReward, net: nodeReward - nodeReward / 4n });
    splits.set(claimed, quarter(4n * r(claimed)));
    const read = chain.getOperatorFee.bind(chain);
    const feeReads = vi.spyOn(chain, 'getOperatorFee').mockImplementation(async (identityId, e) => {
      const fee = { ...(await read(identityId, e)), max: 5_000n };
      const split = splits.get(e);
      return split ? { ...fee, claimed: split } : fee;
    });
    // The claimed epoch shows its part of what the claim took, a quarter of its reward; the others a fifth, as a claim takes now.
    expect(fees(await earningsView(seller))).toEqual(new Map([[last, r(last) / 5n], [claimed, r(claimed) / 4n], [later, r(later) / 5n]]));

    // A claim of the other kept epoch shows on the next read, and the claimed epoch's fee is not read again.
    splits.set(later, quarter(r(later)));
    feeReads.mockClear();
    expect(fees(await earningsView(seller))).toEqual(new Map([[last, r(last) / 5n], [claimed, r(claimed) / 4n], [later, r(later) / 4n]]));
    expect(feeReads.mock.calls.map(([, e]) => e)).not.toContain(claimed);
  });

  it("reads what the ledger landed of an ended epoch each time: a batch the node resolves two epochs later shows in that epoch's row", async () => {
    const seller = await started();
    await serve(seller, 1);
    const { epoch: late, now } = await chain.getEpochTimes();
    const [call] = seller.ledger.inState('served', late);
    // Recorded as sent, with nothing on chain to tell the node what became of it.
    const hash = `0x${'ab'.repeat(32)}`;
    await seller.ledger.recordSent({ batchId: 'late', epoch: late, at: now, hash, wallet: SELLER.address, nonce: null, digests: [call!.requestDigest] });
    await nextEpoch(seller);
    await nextEpoch(seller);
    expect((await chain.getEpochTimes()).epoch).toBe(late + 2);
    const reads = vi.spyOn(chain, 'queryInferenceGross');
    expect((await earningsView(seller)).ended.find((row) => row.epoch === late)).toMatchObject({ landed: '0', gas: '0' });
    await seller.ledger.recordLanded('late', { hash, blockNumber: 1, gasUsed: 70_000n, gasPrice: GWEI }, [call!.requestDigest]);
    expect((await earningsView(seller)).ended.find((row) => row.epoch === late)).toMatchObject({
      landed: String(CALL), landedTrac: trac(CALL), gas: String(70_000n * GWEI), gasEther: trac(70_000n * GWEI),
    });
    // What the chain says of the epoch was read once.
    expect(reads.mock.calls.filter(([e]) => e === late)).toHaveLength(1);
  });

  it("blends the share as the chain does: R's share and QIS's by λ, floored once, R's share where no node has a QIS, and none where no node has a value", async () => {
    const seller = await started();
    const node = vi.spyOn(chain, 'getNodeEpoch').mockResolvedValue({ servedValue: 300n, weightedValue: 100n });
    const totals = vi.spyOn(chain, 'getEpochTotals').mockResolvedValue({ totalServed: 1_000n, totalWeighted: 400n, lambdaBps: 2_000 });
    expect((await earningsView(seller)).share).toEqual({
      lambdaBps: 2_000,
      counted: '300', countedTrac: trac(300n),
      networkCounted: '1000', networkCountedTrac: trac(1_000n),
      weighted: '100', weightedTrac: trac(100n),
      networkWeighted: '400', networkWeightedTrac: trac(400n),
      // 80% of 30% and 20% of 25%.
      byValueBps: 3_000, byWeightedBps: 2_500, blendedBps: 2_900,
    });
    // A third of each half: 1666.6 + 1666.6 basis points, floored once.
    node.mockResolvedValue({ servedValue: 1n, weightedValue: 1n });
    totals.mockResolvedValue({ totalServed: 3n, totalWeighted: 3n, lambdaBps: 5_000 });
    expect((await earningsView(seller)).share).toMatchObject({ byValueBps: 3_333, byWeightedBps: 3_333, blendedBps: 3_333 });
    node.mockResolvedValue({ servedValue: 300n, weightedValue: 0n });
    totals.mockResolvedValue({ totalServed: 1_000n, totalWeighted: 0n, lambdaBps: 2_000 });
    expect((await earningsView(seller)).share).toMatchObject({ byValueBps: 3_000, byWeightedBps: 3_000, blendedBps: 3_000 });
    node.mockResolvedValue({ servedValue: 0n, weightedValue: 0n });
    totals.mockResolvedValue({ totalServed: 0n, totalWeighted: 0n, lambdaBps: 0 });
    expect((await earningsView(seller)).share).toMatchObject({ byValueBps: 0, byWeightedBps: 0, blendedBps: 0 });
  });

  it("takes the operator's part as a claim does, the reward times the fee over the largest fee, not at a fee rounded to basis points", async () => {
    const seller = await started();
    await serve(seller, 1);
    await land(seller);
    const { epoch: ended } = await chain.getEpochTimes();
    await nextEpoch(seller);
    // A fee of a third of the largest fee, on a reward of 3 TRAC: a claim takes exactly 1 TRAC of it.
    const reward = 3n * 10n ** 18n;
    const operator = 10n ** 18n;
    vi.spyOn(chain, 'queryInferenceGross').mockResolvedValue(reward);
    vi.spyOn(chain, 'getOperatorFee').mockResolvedValue({ fee: 1_000n, max: 3_000n });
    const earnings = await earningsView(seller);
    expect(earnings).toMatchObject({
      operatorFeeBps: 3_333,
      operator: { value: String(operator), valueTrac: trac(operator) },
      delegators: { value: String(reward - operator), valueTrac: trac(reward - operator) },
    });
    expect(earnings.ended.find((row) => row.epoch === ended)).toMatchObject({
      proved: true, reward: String(reward), operatorFee: String(operator), operatorFeeTrac: trac(operator),
    });
  });

  it("marks the epochs no claim can be made of while the largest fee is 0 or under the epoch's fee, keeping their numbers", async () => {
    const seller = await started();
    await serve(seller, 1);
    await land(seller);
    const { epoch: ended } = await chain.getEpochTimes();
    await nextEpoch(seller);
    await serve(seller, 1);
    await land(seller);
    const { epoch } = await chain.getEpochTimes();
    const id = seller.gate.identityId;
    const [gross, endedGross] = await Promise.all([chain.queryInferenceGross(epoch, id), chain.queryInferenceGross(ended, id)]);
    expect(gross > 0n && endedGross > 0n).toBe(true);
    // The largest fee is 0: a claim divides by it. The operator's part is none, the delegators' the whole reward.
    const fee = vi.spyOn(chain, 'getOperatorFee').mockResolvedValue({ fee: 1_000n, max: 0n });
    expect(await earningsView(seller)).toMatchObject({
      proved: true, claimBlocked: true, operatorFeeBps: 0, operator: { value: '0' }, delegators: { value: String(gross) },
      ended: [{ epoch: ended, proved: true, claimBlocked: true, reward: String(endedGross), operatorFee: '0', claimedWithoutPool: false }],
    });
    // Under the epoch's fee, a claim's fee would be more than the reward: the operator's part is the whole of it, no more.
    fee.mockResolvedValue({ fee: 1_000n, max: 500n });
    expect(await earningsView(seller)).toMatchObject({
      claimBlocked: true, operator: { value: String(gross) }, delegators: { value: '0' },
      ended: [{ epoch: ended, claimBlocked: true, operatorFee: String(endedGross) }],
    });
    // At the fee itself, a claim takes the whole reward, and can be made.
    fee.mockResolvedValue({ fee: 1_000n, max: 1_000n });
    expect(await earningsView(seller)).toMatchObject({ claimBlocked: false, operator: { value: String(gross) }, ended: [{ claimBlocked: false }] });
    // A claim made before keeps its split, whatever the largest fee is now.
    const split = { nodeReward: endedGross, net: endedGross - endedGross / 10n };
    fee.mockImplementation(async (_id, e) => ({ fee: 1_000n, max: 0n, ...(e === ended ? { claimed: split } : {}) }));
    expect((await earningsView(seller)).ended).toMatchObject([{ epoch: ended, claimBlocked: false, operatorFee: String(endedGross / 10n) }]);
    // Without a proof score, a claim pays nothing and divides by nothing.
    fee.mockResolvedValue({ fee: 1_000n, max: 0n });
    vi.spyOn(chain, 'getNodeEpochScore').mockResolvedValue(0n);
    expect(await earningsView(seller)).toMatchObject({ proved: false, claimBlocked: false, ended: [{ proved: false, claimBlocked: false }] });
  });

  it('shows no reward and no fee of the pool for an ended epoch whose first claim left it out', async () => {
    const seller = await started();
    await serve(seller, 1);
    await land(seller);
    const { epoch: ended } = await chain.getEpochTimes();
    await nextEpoch(seller);
    const [pool, gross] = await Promise.all([chain.epochPool(ended), chain.queryInferenceGross(ended, seller.gate.identityId)]);
    expect(gross).toBeGreaterThan(0n);
    // The claim split publishing's share alone, 30 TRAC, at a tenth.
    const publishing = 30n * 10n ** 18n;
    vi.spyOn(chain, 'getOperatorFee').mockResolvedValue({
      fee: 1_000n, max: 10_000n, claimed: { nodeReward: publishing, net: publishing - publishing / 10n, withoutQueryInference: true },
    });
    expect((await earningsView(seller)).ended).toEqual([{
      epoch: ended,
      pool: String(pool), poolTrac: trac(pool),
      landed: String(CALL), landedTrac: trac(CALL),
      shareBps: Number((gross * 10_000n) / pool),
      reward: '0', rewardTrac: trac(0n),
      operatorFee: '0', operatorFeeTrac: trac(0n),
      gas: String(gasOf(1n)), gasEther: trac(gasOf(1n)),
      proved: true,
      claimBlocked: false,
      claimedWithoutPool: true,
    }]);
  });

  it('counts the landing gas of batches whose receipts gave a gas price, and those without one apart', async () => {
    const seller = await started();
    await serve(seller, 2);
    await land(seller);
    const submit = chain.submitReceiptBatch.bind(chain);
    vi.spyOn(chain, 'submitReceiptBatch').mockImplementation(async (groups, opts) => {
      const { gasPrice: _unsaid, ...batch } = await submit(groups, opts);
      return batch;
    });
    await serve(seller, 1);
    await land(seller);
    expect((await earningsView(seller)).costs.landing).toEqual({ batches: 2, gas: String(gasOf(2n)), gasEther: trac(gasOf(2n)), unpriced: 1 });
  });

  it('shows a node without an identity with no share, reward or fee, and reads nothing of a node from the chain', async () => {
    const seller = await started();
    vi.spyOn(chain, 'getIdentityId').mockResolvedValue(0n);
    const reads = (['getNodeEpoch', 'queryInferenceGross', 'getNodeEpochScore', 'getOperatorFee'] as const).map((name) => vi.spyOn(chain, name));
    expect(await earningsView(seller)).toMatchObject({
      share: { counted: '0', weighted: '0', byValueBps: 0, byWeightedBps: 0, blendedBps: 0 },
      reward: { value: '0' },
      proved: false,
      operatorFeeBps: 0,
      operator: { value: '0' },
      delegators: { value: '0' },
    });
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  });
});
