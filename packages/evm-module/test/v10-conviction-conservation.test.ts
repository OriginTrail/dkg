// Per-account conservation of a Conviction Account over a whole lock
// (OT-RFC-27, PublishingConviction 10.5.0, ServiceSubscriptions 1.5.0), as a
// property test: seeded random sequences of publishes, subscription fundings
// and their top-ups, account top-ups, settles and time jumps, through the
// lock's end and its final sweep.
//
// Only the account under test books anything in a run, so every credit of the
// run's transactions is its own. At the end:
//
//   staker-pool credits - services spent + conviction due + fees == committed + top-ups
//
// where the staker-pool credits are EpochStorage's shard-1 credits (publishing
// spends, window bookings and the top-up tail), the services spent are what
// ServiceSpendingStorage records as moved out of them, the base an account
// scheduled in full spent on services, the conviction due is
// QueryInferenceStorage's ledger over the run's epochs, and the fees are the
// treasury shard's credits plus the TRAC the treasury received, the fee of each
// service spend while a treasury is set among it (1.5.0). The vault keeps
// everything but those received fees. For an account an older build created,
// what that build had already booked for its windows counts on the left. For an
// account scheduled in full, as 10.0.8 or 10.1.0 left it, the schedule's credits
// are among the staker-pool credits. No epoch's spends ever exceed its pool,
// so StakingV10's saturation never takes part.
//
// Along the way, while the lock is live, the booking cursor stays at the
// current window, below the lock, so the account always pays at use time; that
// of an account scheduled in full stays at the lock.
//
// The runs: services and publishing with no treasury (two seeds); publishing
// only, with a treasury wired, so every fee term is live; services and
// publishing with a treasury wired, so every service spend pays its fee too;
// services and publishing until a treasury is wired halfway through the lock,
// after which every booking and every service spend carries its fee; an
// account a build older than 10.0.8 created, with a window already spent; and
// an account scheduled in full, which publishes from its base and its buffer
// and pays for services from its buffer alone while the cap on base service
// spending is 0, as deployed, and from its base too, up to the cap, once the
// Hub owner sets one: half of a window's base, or all of it, the half also
// with a treasury wired halfway, whose fee its base part of a service spend
// does not pay, as its base part of a publish does not; and an account
// scheduled in full while a treasury was wired, whose schedule booked its base
// to the staker pool less the fee, so that base pays for no service even with
// the cap at all of a window's: its buffer pays, the fee on the whole cost
// (PublishingConviction 10.5.0).

import { SignerWithAddress } from '@nomicfoundation/hardhat-ethers/signers';
import { loadFixture, time } from '@nomicfoundation/hardhat-network-helpers';
import { expect } from 'chai';
import { ContractTransactionReceipt, ContractTransactionResponse } from 'ethers';
import hre from 'hardhat';

import { STAKER_SHARD_ID, TREASURY_SHARD_ID, deployAccountStack } from './helpers/account-stack';
import {
  CLASS_INFERENCE,
  DAY,
  TRAC,
  Terms,
  budget,
  costOf,
  registerServiceContracts,
  requestOf,
  signTerms,
  subscriptionIdOf,
  valueFor,
  writeLegacyAccount,
} from './helpers/conviction-service';
import { ServiceSpendingStorage } from '../typechain';
import { deployScheduleHarness } from './helpers/scheduled-accounts';

const BUYER_KEYS = 6;

async function deployFixture() {
  const stack = await deployAccountStack();
  const { QIS, SSS, SS } = await registerServiceContracts(stack.Hub);
  await stack.Hub.setContractAddress('KnowledgeAssetsLifecycle', stack.accounts[5].address);
  const Harness = await deployScheduleHarness(stack.Hub);
  // The development deploy registers the storage with PublishingConviction, its cap at 0.
  const Spending = (await hre.ethers.getContractAt(
    'ServiceSpendingStorage',
    await stack.Hub.getContractAddress('ServiceSpendingStorage'),
  )) as unknown as ServiceSpendingStorage;
  return { ...stack, QIS, SSS, SS, Harness, Spending };
}

type Fixture = Awaited<ReturnType<typeof deployFixture>>;

/** A small seeded PRNG (mulberry32), so every sequence replays exactly. */
function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A pseudo-random amount in [0, max), with arbitrary low digits. */
const fractionOf = (rand: () => number, max: bigint): bigint =>
  max <= 0n ? 0n : (max * BigInt(Math.floor(rand() * 1_000_000_007))) / 1_000_000_007n;

type Run = {
  seed: number;
  services: boolean;
  treasury: boolean;
  /** Wire the treasury once half the lock has passed. */
  midway?: boolean;
  legacy: boolean;
  /** Scheduled in full, as 10.0.8 or 10.1.0 left it, before any spend. */
  scheduled?: boolean;
  /** The cap on the base it may spend on services per window, as a share of a window's base; 0 when unset. */
  baseCap?: 'half' | 'all';
};

describe('@integration Conviction Account conservation over a whole lock (PublishingConviction 10.5.0)', function () {
  let f: Fixture;
  let epLen: bigint;
  let lock: bigint;

  beforeEach(async () => {
    hre.helpers.resetDeploymentsJson();
    f = await loadFixture(deployFixture);
    epLen = await f.Chronos.epochLength();
    lock = await f.Params.publishingConvictionEpochs();
  });

  const runs: Run[] = [
    { seed: 1, services: true, treasury: false, legacy: false },
    { seed: 2, services: true, treasury: false, legacy: false },
    { seed: 3, services: false, treasury: true, legacy: false },
    { seed: 9, services: true, treasury: true, legacy: false },
    { seed: 5, services: true, treasury: false, midway: true, legacy: false },
    { seed: 4, services: true, treasury: false, legacy: true },
    { seed: 6, services: true, treasury: false, legacy: false, scheduled: true },
    { seed: 7, services: true, treasury: false, legacy: false, scheduled: true, baseCap: 'half' },
    { seed: 8, services: true, treasury: false, legacy: false, scheduled: true, baseCap: 'all' },
    { seed: 10, services: true, treasury: false, midway: true, legacy: false, scheduled: true, baseCap: 'half' },
    { seed: 11, services: true, treasury: true, legacy: false, scheduled: true, baseCap: 'all' },
  ];

  for (const run of runs) {
    const what = [
      run.services ? 'publishing and services' : 'publishing only',
      run.treasury ? 'with a treasury wired' : run.midway ? 'a treasury wired halfway' : 'no treasury',
      run.legacy
        ? 'an account an older build created'
        : run.scheduled
          ? run.treasury
            ? 'an account scheduled in full while a treasury was wired'
            : 'an account scheduled in full'
          : 'a new account',
      ...(run.baseCap
        ? [
            run.scheduled && run.treasury
              ? `its base paying for no service, the cap at ${run.baseCap} of a window's`
              : `its base paying for services up to ${run.baseCap} of a window's`,
          ]
        : []),
    ].join(', ');

    it(`seed ${run.seed}: ${what}`, async () => {
      const rand = prng(run.seed);
      const owner = f.accounts[20];
      const agent = f.accounts[21];
      const kal = f.accounts[5];
      const treasury = f.accounts[9];
      const buyers = f.accounts.slice(40, 40 + BUYER_KEYS);
      const receipts: ContractTransactionReceipt[] = [];
      const send = async (tx: Promise<ContractTransactionResponse>) => {
        const receipt = (await (await tx).wait())!;
        receipts.push(receipt);
        return receipt;
      };

      if (run.treasury) await f.Params.setProtocolTreasury(treasury.address);
      let treasuryLive = run.treasury;
      const treasuryBefore = await f.Token.balanceOf(treasury.address);
      const vaultBefore = await f.Token.balanceOf(await f.Vault.getAddress());
      const startEpoch = await f.Chronos.getCurrentEpoch();

      // The account: committed at a random tier, with arbitrary low digits.
      const committed = 20_000n * TRAC + fractionOf(rand, 280_000n * TRAC);
      let accountId: bigint;
      let alreadyBooked = 0n;
      let fundedByRun = committed;
      if (run.legacy) {
        // Created by a build older than 10.0.8 half a window ago, with part of
        // window 0 spent and booked by that build; its TRAC is in the vault.
        accountId = 9_000n;
        await time.increase(2n * epLen);
        const spent0 = fractionOf(rand, committed / lock);
        await writeLegacyAccount({
          pcs: f.PCS,
          nft: f.NFT,
          chronosEpochAt: (ts) => f.Chronos.epochAtTimestamp(ts),
          accountId,
          owner: owner.address,
          committed,
          createdAt: BigInt(await time.latest()) - epLen / 2n,
          lock,
          epLen,
          discountBps: 3_000n,
          spent: new Map([[0n, spent0]]),
        });
        alreadyBooked = spent0;
        fundedByRun = 0n;
        await f.Token.mint(await f.Vault.getAddress(), committed);
      } else {
        await f.Token.mint(owner.address, committed);
        await f.Token.connect(owner).approve(await f.NFT.getAddress(), committed);
        await send(f.NFT.connect(owner).createAccount(committed, 0));
        accountId = await f.NFT.totalSupply();
        if (run.scheduled) await send(f.Harness.scheduleInFull(accountId));
      }
      await f.NFT.connect(owner).registerAgent(accountId, agent.address);
      const acct = await f.PCS.getAccount(accountId);
      const bps = acct.discountBps;
      const cap = run.baseCap === 'all' ? committed / lock : run.baseCap === 'half' ? committed / lock / 2n : 0n;
      if (cap > 0n) {
        expect(await f.StakingV10.serviceSpendingStorage()).to.equal(await f.Spending.getAddress());
        await f.Params.connect(await hre.ethers.getSigner(await f.Hub.owner())).setBaseServiceCapPerWindow(cap);
      }

      const added = new Set<string>();
      const funded = new Map<string, bigint>(); // `${buyer}:${epoch}` => epoch
      if (run.services) await f.SS.connect(owner).setServiceSpending(accountId, true);
      const addBuyer = async (buyer: SignerWithAddress) => {
        if (added.has(buyer.address)) return;
        const terms: Terms = {
          accountId,
          buyer: buyer.address,
          maxCostPerEpoch: 1n << 95n,
          expiresAt: BigInt(await time.latest()) + 900n * DAY,
          nonce: await f.SSS.grantNonce(accountId),
        };
        await f.SS.connect(owner).addBuyer(terms, '0x', await signTerms(buyer, f.SS, terms));
        added.add(buyer.address);
      };

      let topUps = 0n;
      const counts = { publishes: 0, fundings: 0, subscriptionTopUps: 0, accountTopUps: 0, settles: 0 };
      /** The base of `window` not spent yet, which a publish may take. */
      const baseLeft = async (window: bigint) => {
        const spent = await f.PCS.windowSpent(accountId, window);
        return spent < committed / lock ? committed / lock - spent : 0n;
      };

      while (BigInt(await time.latest()) + 2n < acct.expiresAtTimestamp) {
        const [window, baseRemaining, topUpBuffer] = await f.SS.currentWindowAllowance(accountId);
        // Scheduled while a treasury was wired, so its schedule booked the base less the fee: none of it pays for
        // a service.
        if (run.scheduled && run.treasury) expect(baseRemaining, `window ${window}`).to.equal(0n);
        const available = baseRemaining + topUpBuffer;
        // A service spend of an account scheduled in full takes no more base
        // than the cap leaves, which does not bind its publishes.
        const publishable = run.scheduled ? (await baseLeft(window)) + topUpBuffer : available;
        const action = rand();
        if (run.midway && !treasuryLive && window >= lock / 2n) {
          await f.Params.setProtocolTreasury(treasury.address);
          treasuryLive = true;
        }
        // Since 1.5.0 services go on while a treasury is set, and pay its fee.
        const services = run.services;

        if (action < 0.3 && publishable > 0n) {
          // A publish of up to what is left, over a random KA lifetime.
          const cost = 1n + fractionOf(rand, publishable);
          await send(
            f.NFT.connect(kal).coverPublishingCost(
              agent.address,
              valueFor(cost, bps),
              await f.Chronos.getCurrentEpoch(),
              1n + BigInt(Math.floor(rand() * Number(lock))),
            ),
          );
          counts.publishes++;
        } else if (action < 0.55 && services && available > 0n) {
          // A subscription of the current epoch or the next, by a buyer
          // that has not funded it yet.
          const now = await f.Chronos.getCurrentEpoch();
          const epoch = rand() < 0.7 ? now : now + 1n;
          const buyer = buyers.find((b) => !funded.has(`${b.address}:${epoch}`));
          if (buyer) {
            await addBuyer(buyer);
            const cost = 1n + fractionOf(rand, available);
            await send(
              f.SS.connect(buyer).fundFromAccount(
                requestOf(accountId, epoch, { budgets: [budget(0, CLASS_INFERENCE, valueFor(cost, bps))] }),
              ),
            );
            funded.set(`${buyer.address}:${epoch}`, epoch);
            counts.fundings++;
          }
        } else if (action < 0.65 && services && available > 0n) {
          // A top-up of a subscription that has not ended.
          const now = await f.Chronos.getCurrentEpoch();
          const open = [...funded.entries()].find(([, e]) => e >= now);
          if (open) {
            const [key, epoch] = open;
            const buyer = buyers.find((b) => key.startsWith(b.address))!;
            const cost = 1n + fractionOf(rand, available);
            await send(
              f.SS.connect(buyer).topUpFromAccount(
                subscriptionIdOf(buyer.address, epoch),
                [budget(0, CLASS_INFERENCE, valueFor(cost, bps))],
                hre.ethers.id(`plan-${counts.subscriptionTopUps}`),
              ),
            );
            counts.subscriptionTopUps++;
          }
        } else if (action < 0.75) {
          const amount = 1n + fractionOf(rand, 3_000n * TRAC);
          await f.Token.mint(owner.address, amount);
          await f.Token.connect(owner).approve(await f.NFT.getAddress(), amount);
          await send(f.NFT.connect(owner).topUp(accountId, amount));
          topUps += amount;
          counts.accountTopUps++;
        } else if (action < 0.82) {
          await send(f.PC.settle(accountId));
          counts.settles++;
        } else {
          // A time jump: within the window, across one or two windows, or
          // further, so bookings come on time and late.
          const jump = rand() < 0.15 ? epLen * BigInt(2 + Math.floor(rand() * 2)) : fractionOf(rand, epLen);
          const to = BigInt(await time.latest()) + jump;
          if (to + 2n < acct.expiresAtTimestamp) await time.increaseTo(to);
          else break;
        }

        // While live, the cursor never passes the current window; that of an
        // account scheduled in full stays at the lock.
        const cursor = (await f.PCS.getAccount(accountId)).lastSettledWindow;
        if (run.scheduled) expect(cursor).to.equal(lock);
        else expect(cursor <= window && cursor < lock, `cursor ${cursor} in window ${window}`).to.equal(true);
      }

      // The end of the lock: the final sweep books the windows left and the
      // top-up tail; a second settle is a no-op.
      await time.increaseTo(acct.expiresAtTimestamp + 1n);
      await send(f.PC.settle(accountId));
      const after = await f.PCS.getAccount(accountId);
      expect([after.lastSettledWindow, after.fullySwept]).to.deep.equal([lock, true]);
      expect(await f.PCS.topUpBalance(accountId)).to.equal(0n);
      const noop = await send(f.PC.settle(accountId));
      expect(noop.logs).to.have.length(0);

      // The tally of the run's transactions.
      const esAddress = (await f.ES.getAddress()).toLowerCase();
      const spendingAddress = (await f.Spending.getAddress()).toLowerCase();
      const pcAddress = (await f.PC.getAddress()).toLowerCase();
      const ssAddress = (await f.SS.getAddress()).toLowerCase();
      let staker = 0n;
      let treasuryShard = 0n;
      let servicesSpent = 0n;
      let serviceFees = 0n;
      let lastSpendEpoch = 0n;
      const spentInWindow = new Map<bigint, bigint>();
      const feeBps = await f.Params.protocolTreasuryFee();
      for (const receipt of receipts) {
        // The service spend of this receipt, if any, which its fee follows.
        let spend: { cost: bigint; spentFromTopUp: bigint } | undefined;
        for (const log of receipt.logs) {
          if (log.address.toLowerCase() === pcAddress) {
            const parsed = f.PC.interface.parseLog({ topics: [...log.topics], data: log.data });
            if (parsed?.name !== 'ServiceCostCovered') continue;
            spend = { cost: parsed.args.cost, spentFromTopUp: parsed.args.spentFromTopUp };
            continue;
          }
          if (log.address.toLowerCase() === ssAddress) {
            const parsed = f.SS.interface.parseLog({ topics: [...log.topics], data: log.data });
            if (parsed?.name !== 'SubscriptionFeePaid') continue;
            serviceFees += parsed.args.fee;
            // The fee is taken on what a publish of the same split books: the whole cost, or for an account
            // scheduled in full only the part its top-up buffer paid, its base having been booked by its schedule.
            expect(spend, 'a fee with no service spend').to.not.equal(undefined);
            const basis = run.scheduled ? spend!.spentFromTopUp : spend!.cost;
            expect(parsed.args.fee).to.equal((basis * feeBps) / 10_000n);
            continue;
          }
          if (log.address.toLowerCase() === spendingAddress) {
            const parsed = f.Spending.interface.parseLog({ topics: [...log.topics], data: log.data });
            if (parsed?.name !== 'BaseServiceSpendRecorded') continue;
            servicesSpent += parsed.args.amount;
            spentInWindow.set(parsed.args.window, (spentInWindow.get(parsed.args.window) ?? 0n) + parsed.args.amount);
            const last = parsed.args.firstEpoch + BigInt(parsed.args.epochSpends.length) - 1n;
            if (last > lastSpendEpoch) lastSpendEpoch = last;
            continue;
          }
          if (log.address.toLowerCase() !== esAddress) continue;
          const parsed = f.ES.interface.parseLog({ topics: [...log.topics], data: log.data });
          if (parsed?.name !== 'TokensAddedToEpochRange') continue;
          if (parsed.args.shardId === STAKER_SHARD_ID) staker += parsed.args.tokenAmount;
          else if (parsed.args.shardId === TREASURY_SHARD_ID) treasuryShard += parsed.args.tokenAmount;
        }
      }
      let due = 0n;
      const endEpoch = (await f.Chronos.getCurrentEpoch()) + 2n;
      for (let e = startEpoch; e <= endEpoch; e++) due += await f.QIS.accountFunding(e);
      const received = (await f.Token.balanceOf(treasury.address)) - treasuryBefore;

      expect(staker - servicesSpent + due + treasuryShard + received + alreadyBooked).to.equal(committed + topUps);
      // Each window's base spent on services stays within the cap, and the spends, epoch by epoch, add up to
      // it; no epoch's spends exceed its pool.
      for (const [window, spent] of spentInWindow) {
        expect(spent <= cap, `window ${window}: ${spent} over the cap ${cap}`).to.equal(true);
        expect(await f.Spending.windowBaseServiceSpent(accountId, window)).to.equal(spent);
      }
      let spentInEpochs = 0n;
      for (let e = startEpoch; e <= lastSpendEpoch; e++) {
        const epochSpend = await f.Spending.epochServiceSpend(e);
        const pool = await f.ES.getEpochPool(STAKER_SHARD_ID, e);
        expect(pool >= epochSpend, `epoch ${e}: pool ${pool} below its spends ${epochSpend}`).to.equal(true);
        spentInEpochs += epochSpend;
      }
      expect(spentInEpochs).to.equal(servicesSpent);
      if (cap > 0n && !(run.scheduled && run.treasury)) {
        expect(servicesSpent > 0n && spentInWindow.size > 2, `${servicesSpent} over ${spentInWindow.size} windows`).to.equal(true);
      } else {
        expect(servicesSpent).to.equal(0n);
      }
      // The fee of each service spend reached the treasury with the rest it received.
      expect(received >= serviceFees).to.equal(true);
      if (run.services && run.treasury) expect(serviceFees > 0n, 'no service spend paid a fee').to.equal(true);
      if (!run.treasury && !run.midway) expect(serviceFees).to.equal(0n);
      // The vault keeps every wei but the fees the treasury received.
      expect((await f.Token.balanceOf(await f.Vault.getAddress())) - vaultBefore).to.equal(
        (run.legacy ? committed : fundedByRun) + topUps - received,
      );
      if (run.treasury) {
        expect(treasuryShard > 0n && received > 0n).to.equal(true);
        if (!run.services) expect(due).to.equal(0n);
      } else if (run.midway) {
        // An account scheduled in full books no window after its schedule, so the treasury shard takes none of it;
        // its fees are paid at once.
        expect((treasuryShard > 0n || run.scheduled === true) && received > 0n && due > 0n).to.equal(true);
      } else {
        expect(treasuryShard + received).to.equal(0n);
      }
      if (run.services) expect(due > 0n && counts.fundings > 2).to.equal(true);
      // The run exercised every kind of step.
      expect(counts.publishes > 2 && counts.accountTopUps > 0 && counts.settles > 0, JSON.stringify(counts)).to.equal(
        true,
      );
      // Sanity of the tier: the costs above were discounted.
      expect(costOf(10_000n, bps)).to.equal((10_000n * (10_000n - bps)) / 10_000n);
    });
  }
});
