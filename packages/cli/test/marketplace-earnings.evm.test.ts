// SPDX-License-Identifier: Apache-2.0
/**
 * The seller's earnings on the evm-module's Hardhat chain, through
 * GET /api/marketplace/seller/earnings: a seller in this process, on the EVM
 * adapter as the daemon builds it, serves a buyer's subscription and lands
 * its receipts. The earnings then show
 *   - this epoch's reward as the chain's gross (QueryInferenceSettlement),
 *     its pool, and the split by the operator fee ProfileStorage holds;
 *   - the landing gas as the batch's receipt gives it: gas used at its gas
 *     price;
 *   - once the epoch ends, the same for it, with the fee in force at its last
 *     second, while the next epoch takes a fee set since;
 *   - its operator fee over the largest fee the chain has now until a claim
 *     takes it, and from then on its part of the split the claim made;
 *   - this epoch and an ended one marked as no claim can be made of them while
 *     the largest fee is 0, which the chain's split divides by, their numbers
 *     kept;
 *   - none of the pool's reward as paid for an ended epoch whose first claim
 *     was made while the settlement was out of the Hub.
 * One snapshot for the file, reverted at its end.
 */
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Contract, Wallet, ethers } from 'ethers';
import {
  EVMChainAdapter,
  SERVICE_CLASS_INFERENCE,
  marketplaceChainOf,
  signServiceRequest,
  type MarketplaceChainAdapter,
  type MarketplaceDomain,
  type ServiceRequest,
} from '@origintrail-official/dkg-chain';
import { DEFAULT_LANDING, Seller, requestToWire, serviceIdOf, type Connector, type Earnings } from '@origintrail-official/dkg-marketplace';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { createProvider, getSharedContext, revertSnapshot, takeSnapshot } from '../../chain/test/evm-test-context.js';
import { HARDHAT_KEYS, makeAdapterConfig, mintTokens } from '../../chain/test/hardhat-harness.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const MODEL = 'urn:test:model:earnings';
const SERVICE = serviceIdOf(MODEL);
const PRICE = 1_000n;
const BODY = { messages: [{ role: 'user' as const, content: '' }], max_tokens: 8 };
/** Each call: 6 units in and 4 out, 10,000 wei at the price. */
const CALL = 10n * PRICE;
const backend: Connector = { kind: 'openai', complete: async () => ({ content: 'synthetic answer', promptTokens: 6, completionTokens: 4 }) };
const BPS = 10_000n;

let snapshot: string;
let dir: string;
let buyerChain: MarketplaceChainAdapter;
let domain: MarketplaceDomain;
let session: ethers.HDNodeWallet;
let subscriptionId: string;

const provider = () => createProvider();
const chainOf = (key: string) => marketplaceChainOf(new EVMChainAdapter(makeAdapterConfig(getSharedContext().rpcUrl, getSharedContext().hubAddress, key)))!;
const trac = (wei: bigint) => ethers.formatEther(wei);

async function travelTo(timestamp: number): Promise<void> {
  const latest = (await provider().getBlock('latest'))!.timestamp;
  if (timestamp > latest) await provider().send('evm_increaseTime', [timestamp - latest]);
  await provider().send('evm_mine', []);
}

/** A contract the Hub names, written by the Hub owner, standing in for the contracts that write it. */
async function asHubOwner(name: string, abi: string[]): Promise<Contract> {
  const hub = new Contract(getSharedContext().hubAddress, ['function getContractAddress(string) view returns (address)'], provider());
  return new Contract(await hub.getContractAddress(name), abi, new Wallet(HARDHAT_KEYS.DEPLOYER, provider()));
}

/** The node's first proof of the current epoch, as RandomSampling records it. */
async function giveScore(identityId: bigint): Promise<void> {
  const rss = await asHubOwner('RandomSamplingStorage', [
    'function addToNodeEpochScore(uint256 epoch, uint72 identityId, uint256 score)',
    'function addToAllNodesEpochScore(uint256 epoch, uint256 score)',
  ]);
  const { epoch } = await buyerChain.getEpochTimes();
  await (await rss.addToNodeEpochScore(epoch, identityId, 10n ** 18n)).wait();
  await (await rss.addToAllNodesEpochScore(epoch, 10n ** 18n)).wait();
}

/** `fee` of 10,000 as the node's operator fee from now on, as Profile records it. */
async function setOperatorFee(identityId: bigint, fee: number): Promise<void> {
  const profiles = await asHubOwner('ProfileStorage', ['function addOperatorFee(uint72 identityId, uint16 feePercentage, uint256 effectiveDate)']);
  await (await profiles.addOperatorFee(identityId, fee, (await provider().getBlock('latest'))!.timestamp)).wait();
}

/** Fund this epoch from the buyer's wallet, with a new session key. */
async function fund(value: bigint): Promise<void> {
  await mintTokens(provider(), getSharedContext().hubAddress, HARDHAT_KEYS.DEPLOYER, new Wallet(HARDHAT_KEYS.EXTRA1).address, value);
  await buyerChain.approveServiceSubscriptionsWallet(value);
  session = Wallet.createRandom();
  const { epoch } = await buyerChain.getEpochTimes();
  ({ subscriptionId } = await buyerChain.fundFromWallet({
    epoch, sessionKey: session.address, planDigest: ethers.ZeroHash,
    budgets: [{ serviceId: SERVICE, serviceClass: SERVICE_CLASS_INFERENCE, value, maxPricePerUnit: 10n ** 12n }],
  }));
}

/** Serve `n` calls with nonces from `from`. */
async function serve(seller: Seller, n: number, from: number): Promise<void> {
  await provider().send('evm_mine', []);
  const { now } = await buyerChain.getEpochTimes();
  for (let i = 0; i < n; i++) {
    const request: ServiceRequest = {
      subscriptionId, serviceId: SERVICE, seller: seller.gate.identityId, nonce: BigInt(from + i), pricePerUnit: PRICE,
      maxUnits: 100n, maxValueWei: 100n * PRICE, issuedAt: now, expiry: now + 600,
    };
    const answer = await seller.serve({ request: requestToWire(request), signature: signServiceRequest(session.privateKey, domain, request), body: BODY });
    expect(answer.ok, JSON.stringify(answer)).toBe(true);
  }
}

/** A seller in this process, on the EVM adapter as the daemon builds it, with its files in `at`, started. */
async function startSeller(at: string): Promise<Seller> {
  await mkdir(at, { recursive: true });
  const seller = new Seller({
    chain: chainOf(HARDHAT_KEYS.CORE_OP), dir: at, signer: new Wallet(HARDHAT_KEYS.CORE_OP).address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300,
    services: [{ model: MODEL, serviceId: SERVICE, pricePerUnit: PRICE, capacity: null, provenance: 'upstream-claimed', connector: backend }],
    // Hardhat's base fee is above the testnet ceilings.
    landing: { ...DEFAULT_LANDING, baseFeeCeiling: 10n ** 15n, lastStretchBaseFeeCeiling: 10n ** 15n },
  });
  await seller.load();
  await seller.tick();
  return seller;
}

/** Land what the seller served, once its batch can go. */
async function land(seller: Seller): Promise<void> {
  await travelTo((await provider().getBlock('latest'))!.timestamp + 31);
  seller.lander.landNow();
  const report = await seller.lander.tick();
  if (!('sent' in report)) throw new Error(`nothing landed: ${JSON.stringify(report)}`);
}

/** The chain's split of the node's reward for an epoch, as a claim makes it (`StakingKPI.getNetNodeRewards`). */
async function netNodeRewards(identityId: bigint, epoch: number): Promise<bigint> {
  const kpi = await asHubOwner('StakingKPI', ['function getNetNodeRewards(uint72 identityId, uint256 epoch) view returns (uint256)']);
  return kpi.getNetNodeRewards(identityId, epoch);
}

/** The first claim for the node and epoch, written as the Hub owner, standing in for StakingV10's: the split it keeps. */
async function claimWith(identityId: bigint, epoch: number, net: bigint): Promise<void> {
  const stakes = await asHubOwner('ConvictionStakingStorage', [
    'function setIsOperatorFeeClaimedForEpoch(uint72 identityId, uint256 epoch, bool isClaimed)',
    'function setNetNodeEpochRewards(uint72 identityId, uint256 epoch, uint256 amount)',
  ]);
  await (await stakes.setIsOperatorFeeClaimedForEpoch(identityId, epoch, true)).wait();
  await (await stakes.setNetNodeEpochRewards(identityId, epoch, net)).wait();
}

/** GET /api/marketplace/seller/earnings, as the node admin. */
async function earningsOf(seller: Seller): Promise<Earnings> {
  const res: any = Object.assign(new EventEmitter(), { statusCode: 0, body: '' });
  res.writeHead = (status: number) => { res.statusCode = status; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; };
  const path = '/api/marketplace/seller/earnings';
  const req: any = Object.assign(new EventEmitter(), { method: 'GET', url: path });
  await handleMarketplaceRoutes({
    req, res, url: new URL(`http://127.0.0.1${path}`), path, marketplaceSeller: seller, actor: { authentication: requestAuthentication({ kind: 'nodeOperator' }) },
  } as unknown as RequestContext);
  expect(res.statusCode, res.body).toBe(200);
  return JSON.parse(res.body) as Earnings;
}

describe("the seller's earnings on Hardhat", () => {
  beforeAll(async () => {
    snapshot = await takeSnapshot();
    dir = await mkdtemp(join(tmpdir(), 'mkt-earnings-'));
    buyerChain = chainOf(HARDHAT_KEYS.EXTRA1);
    domain = (await buyerChain.getMarketplaceContracts()).requestDomain;
  }, 120_000);
  afterAll(async () => {
    await revertSnapshot(snapshot);
    await rm(dir, { recursive: true, force: true });
  });

  it("shows the chain's reward, pool and fee split and the batch's gas, this epoch and once it ended", async () => {
    await fund(10n ** 21n);
    const seller = await startSeller(dir);
    const id = seller.gate.identityId;
    await giveScore(id);
    await setOperatorFee(id, 2_000);

    await serve(seller, 3, 0);
    await travelTo((await provider().getBlock('latest'))!.timestamp + 31);
    seller.lander.landNow();
    const report = await seller.lander.tick();
    if (!('sent' in report)) throw new Error(`nothing landed: ${JSON.stringify(report)}`);
    expect(report.sent.map((b) => b.items)).toEqual([3]);
    const receipt = (await provider().getTransactionReceipt(report.sent[0]!.txHash))!;
    const gas = receipt.gasUsed * receipt.gasPrice;
    expect(gas).toBeGreaterThan(0n);
    await serve(seller, 1, 3);

    const { epoch, endsAt } = await buyerChain.getEpochTimes();
    const [gross, pool] = [await buyerChain.queryInferenceGross(epoch, id), await buyerChain.epochPool(epoch)];
    expect(gross).toBeGreaterThan(0n);
    const fee = (gross * 2_000n) / BPS;
    expect(await earningsOf(seller)).toMatchObject({
      epoch,
      served: { calls: 4, value: String(4n * CALL) },
      landed: { receipts: 3, value: String(3n * CALL) },
      counted: { value: String(3n * CALL) },
      pool: { value: String(pool) },
      reward: { value: String(gross) },
      proved: true,
      operatorFeeBps: 2_000,
      operator: { value: String(fee) },
      delegators: { value: String(gross - fee) },
      waiting: { receipts: 1, value: String(CALL) },
      ended: [],
      costs: { landing: { batches: 1, gas: String(gas), gasEther: trac(gas), unpriced: 0 }, offers: { extended: 0, trac: '0' } },
    });

    // The epoch ends, and a new fee is set in the next one: the ended epoch keeps the fee of its last second.
    await travelTo(endsAt + 1);
    await seller.tick();
    await setOperatorFee(id, 3_000);
    const later = await earningsOf(seller);
    expect(later).toMatchObject({ epoch: epoch + 1, operatorFeeBps: 3_000, landed: { receipts: 0 }, costs: { landing: { batches: 0 } } });
    expect(later.ended).toEqual([{
      epoch,
      pool: String(pool), poolTrac: trac(pool),
      landed: String(3n * CALL), landedTrac: trac(3n * CALL),
      shareBps: Number((gross * BPS) / pool),
      reward: String(gross), rewardTrac: trac(gross),
      operatorFee: String(fee), operatorFeeTrac: trac(fee),
      gas: String(gas), gasEther: trac(gas),
      proved: true,
      claimBlocked: false,
      claimedWithoutPool: false,
    }]);

    // The largest fee drops to 5,000: the ended epoch's fee, not claimed, follows it, as a claim would take it now.
    const parameters = await asHubOwner('ParametersStorage', ['function setMaxOperatorFee(uint16 maxOperatorFee)']);
    await (await parameters.setMaxOperatorFee(5_000)).wait();
    const atHalf = (gross * 2_000n) / 5_000n;
    expect((await earningsOf(seller)).ended).toMatchObject([{ epoch, operatorFee: String(atHalf) }]);
    // A claim takes it at that, and the chain keeps the split it made: the node's whole reward, and what StakingKPI says
    // the delegators keep of it, written as the Hub owner, standing in for StakingV10's first claim.
    const net = await netNodeRewards(id, epoch);
    await claimWith(id, epoch, net);
    const epochs = await asHubOwner('EpochStorageV8', ['function getEpochPool(uint256 shardId, uint256 epoch) view returns (uint96)']);
    const samples = await asHubOwner('RandomSamplingStorage', [
      'function getNodeEpochScore(uint256 epoch, uint72 identityId) view returns (uint256)',
      'function getAllNodesEpochScore(uint256 epoch) view returns (uint256)',
    ]);
    const nodeReward = ((await epochs.getEpochPool(1, epoch)) * (await samples.getNodeEpochScore(epoch, id))) / (await samples.getAllNodesEpochScore(epoch)) + gross;
    // The largest fee goes back to 10,000: the claimed epoch keeps this pool's part of the claim's split.
    await (await parameters.setMaxOperatorFee(10_000)).wait();
    const claimed = (gross * (nodeReward - net)) / nodeReward;
    expect(claimed).not.toBe((gross * 2_000n) / BPS);
    expect((await earningsOf(seller)).ended).toMatchObject([{ epoch, operatorFee: String(claimed), operatorFeeTrac: trac(claimed) }]);
  });

  it('marks this epoch and an ended one as no claim can be made of them while the largest fee is 0, keeping their numbers', async () => {
    await fund(10n ** 21n);
    const seller = await startSeller(join(dir, 'largest-fee-0'));
    const id = seller.gate.identityId;
    await giveScore(id);
    await setOperatorFee(id, 2_000);
    await serve(seller, 2, 0);
    await land(seller);
    const { epoch, endsAt } = await buyerChain.getEpochTimes();
    const gross = await buyerChain.queryInferenceGross(epoch, id);
    expect(gross).toBeGreaterThan(0n);

    // At a largest fee of 0, the chain's split of the node's reward, which a claim makes the same way, divides by 0.
    const parameters = await asHubOwner('ParametersStorage', ['function setMaxOperatorFee(uint16 maxOperatorFee)']);
    await (await parameters.setMaxOperatorFee(0)).wait();
    await expect(netNodeRewards(id, epoch)).rejects.toThrow(/DIVIDE_BY_ZERO/);
    expect(await earningsOf(seller)).toMatchObject({
      epoch, proved: true, claimBlocked: true, operatorFeeBps: 0, operator: { value: '0' }, delegators: { value: String(gross) },
    });
    // Ended and not claimed: the same.
    await travelTo(endsAt + 1);
    await seller.tick();
    await expect(netNodeRewards(id, epoch)).rejects.toThrow(/DIVIDE_BY_ZERO/);
    expect((await earningsOf(seller)).ended).toMatchObject([{ epoch, proved: true, claimBlocked: true, reward: String(gross), operatorFee: '0' }]);

    // The largest fee set again: the chain splits the epoch, and a claim can be made.
    await (await parameters.setMaxOperatorFee(10_000)).wait();
    expect(await netNodeRewards(id, epoch)).toBeGreaterThan(0n);
    const fee = (gross * 2_000n) / BPS;
    expect((await earningsOf(seller)).ended).toMatchObject([{ epoch, claimBlocked: false, reward: String(gross), operatorFee: String(fee) }]);
  });

  it("shows none of the pool's reward as paid for an ended epoch whose first claim was made while the settlement was out of the Hub", async () => {
    await fund(10n ** 21n);
    const seller = await startSeller(join(dir, 'settlement-out'));
    const id = seller.gate.identityId;
    await giveScore(id);
    await setOperatorFee(id, 2_000);
    const { epoch, endsAt } = await buyerChain.getEpochTimes();
    // Publishing tokens in the epoch's pool too, added as the Hub owner, standing in for the contracts that add them.
    const epochs = await asHubOwner('EpochStorageV8', ['function addTokensToEpochRange(uint256 shardId, uint256 startEpoch, uint256 endEpoch, uint96 tokenAmount)']);
    await (await epochs.addTokensToEpochRange(1, epoch, epoch, 10n ** 21n)).wait();
    await serve(seller, 2, 0);
    await land(seller);
    const gross = await buyerChain.queryInferenceGross(epoch, id);
    expect(gross).toBeGreaterThan(0n);
    await travelTo(endsAt + 1);
    await seller.tick();

    // The settlement leaves the Hub: the chain's split of the ended epoch then takes publishing's share alone.
    const hub = new Contract(getSharedContext().hubAddress, [
      'function getContractAddress(string contractName) view returns (address)',
      'function removeContractByName(string contractName)',
      'function setContractAddress(string contractName, address newContractAddress)',
    ], new Wallet(HARDHAT_KEYS.DEPLOYER, provider()));
    const settlement: string = await hub.getContractAddress('QueryInferenceSettlement');
    const withPool = await netNodeRewards(id, epoch);
    await (await hub.removeContractByName('QueryInferenceSettlement')).wait();
    const net = await netNodeRewards(id, epoch);
    expect(net).toBeGreaterThan(0n);
    expect(net).toBeLessThan(withPool);
    // The epoch's first claim, made then, keeps that split for good.
    await claimWith(id, epoch, net);

    // Back in the Hub: the epoch's gross reads as before, but the claim paid none of it.
    await (await hub.setContractAddress('QueryInferenceSettlement', settlement)).wait();
    expect(await buyerChain.queryInferenceGross(epoch, id)).toBe(gross);
    expect(await netNodeRewards(id, epoch)).toBe(net);
    expect((await earningsOf(seller)).ended).toMatchObject([{
      epoch, proved: true, reward: '0', rewardTrac: trac(0n), operatorFee: '0', claimBlocked: false, claimedWithoutPool: true,
    }]);
  });
});
