// SPDX-License-Identifier: Apache-2.0
/**
 * The buyer's statements against MockChainAdapter, with the gateway's
 * reconciliation and ledger stood in for: of the newest STATEMENTS_LIMIT
 * epochs, the running one and each the node went to fund (a session key stored
 * or a funding recorded), newest first, so a funding whose block was not
 * recorded keeps its statement once its epoch ends; what each paid and from
 * where, what landed and counted, held and stayed unused; an epoch made final
 * read from what the ledger keeps, an ended epoch with no calls not read at
 * all, both kept once built; the epochs the gateway still reconciles read
 * again each time; what a top-up added, paid and value both; and totals that
 * add up every line, each counting and holding.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, marketplaceChainOf, subscriptionIdOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { Buyer, BuyerStore, STATEMENTS_LIMIT, statementsView, type ReconciledRow, type StatementSources } from '../src/index.js';

const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const TRAC = 10n ** 18n;
const DAY = 86_400;
const A = `0x${'0a'.repeat(32)}`;
const B = `0x${'0b'.repeat(32)}`;
const tx = (n: number) => `0x${n.toString(16).padStart(64, '0')}`;
const wei = (trac: bigint) => ({ wei: String(trac * TRAC), trac: ethers.formatEther(trac * TRAC) });

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let buyer: Buyer;
let finals: Map<number, ReconciledRow[]>;
let live: Map<number, ReconciledRow[]>;
let calls: Map<number, unknown[]>;
let gateway: StatementSources & { reconciliation: ReturnType<typeof vi.fn> };

/**
 * A reconciliation row: `held` receipts held and `landed` landed, with what they hold; what landed counted its whole
 * value unless `landed` names what counted.
 */
function row(budgetIndex: number, serviceId: string, seller: number, held: [number, bigint], landed: [number, bigint, number[], bigint?]): ReconciledRow {
  const counted = landed[3] ?? landed[1];
  return {
    subscriptionId: '0x', budgetIndex, serviceId, seller,
    held: { count: held[0], value: String(held[1] * TRAC), valueTrac: ethers.formatEther(held[1] * TRAC) },
    landed: {
      count: landed[0], matched: landed[0], value: String(landed[1] * TRAC), valueTrac: ethers.formatEther(landed[1] * TRAC),
      counted: String(counted * TRAC), countedTrac: ethers.formatEther(counted * TRAC), txs: landed[2].map(tx),
    },
  };
}

const service = (serviceId: string, trac: bigint) => ({ serviceId, serviceClass: 1, value: trac * TRAC, maxPricePerUnit: 1000n });
const fundRunning = async (services = [service(A, 10n)]) =>
  buyer.fund({ epoch: Number((await chain.getEpochTimes()).epoch), source: { kind: 'wallet' }, services });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-statements-'));
  mock = new MockChainAdapter('mock:31337', SIGNER.address);
  chain = marketplaceChainOf(mock)!;
  buyer = new Buyer({ chain, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  finals = new Map();
  live = new Map();
  calls = new Map();
  gateway = {
    reconciliation: vi.fn(async (epoch: number) => ({ rows: live.get(epoch) ?? [] })),
    keys: { ledger: { final: (epoch: number) => finals.get(epoch), callsOf: (epoch: number) => (calls.get(epoch) ?? []) as never } },
  };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('the statements', () => {
  it('are none before the node funds an epoch', async () => {
    expect(await statementsView(buyer, gateway)).toEqual({ statements: [] });
  });

  it("give the running epoch's so far: paid, held and landed, with no value unused yet", async () => {
    await fundRunning([service(A, 10n), service(B, 6n)]);
    const { epoch } = await chain.getEpochTimes();
    live.set(epoch, [row(0, A, 7, [2, 1n], [5, 3n, [1, 2]]), row(1, B, 9, [1, 0n], [0, 0n, []])]);
    expect(await statementsView(buyer, gateway)).toEqual({
      statements: [{
        epoch, final: false, source: { kind: 'wallet' },
        paid: wei(16n).wei, paidTrac: wei(16n).trac, value: wei(16n).wei, valueTrac: wei(16n).trac,
        counted: wei(3n).wei, countedTrac: wei(3n).trac, held: wei(1n).wei, heldTrac: wei(1n).trac, unused: '0', unusedTrac: '0.0',
        calls: 8,
        lines: [
          { serviceId: A, seller: 7, calls: 7, counted: wei(3n).wei, countedTrac: wei(3n).trac, txs: [tx(1), tx(2)] },
          { serviceId: B, seller: 9, calls: 1, counted: '0', countedTrac: '0.0', txs: [] },
        ],
      }],
    });
  });

  it('give each funded epoch newest first, ended ones final, and keep those that never change', async () => {
    const first = Number((await chain.getEpochTimes()).epoch);
    for (let i = 0; i < 3; i++) {
      await fundRunning([service(A, 10n + BigInt(i))]);
      mock.__advanceEpoch();
    }
    await fundRunning();
    const running = first + 3;
    // The oldest was made final with its reconciliation; the next ended with no calls; the last ended one is still reconciled.
    finals.set(first, [row(0, A, 7, [1, 1n], [4, 6n, [3]])]);
    live.set(running - 1, [row(0, A, 7, [2, 1n], [1, 2n, [4]])]);
    live.set(running, [row(0, A, 7, [0, 0n], [2, 1n, [5]])]);
    const reads = vi.spyOn(chain, 'getSubscription');
    const { statements } = await statementsView(buyer, gateway);
    expect(statements.map((s) => [s.epoch, s.final, s.paid, s.counted, s.held, s.unused, s.calls])).toEqual([
      [running, false, wei(10n).wei, wei(1n).wei, '0', '0', 2],
      // Ended: nothing it held lands any more, and what no receipt counted stayed unused.
      [running - 1, true, wei(12n).wei, wei(2n).wei, '0', wei(10n).wei, 3],
      [first + 1, true, wei(11n).wei, '0', '0', wei(11n).wei, 0],
      [first, true, wei(10n).wei, wei(6n).wei, '0', wei(4n).wei, 5],
    ]);
    expect(gateway.reconciliation.mock.calls.map(([e]) => e).sort()).toEqual([running - 1, running]);
    expect(reads).toHaveBeenCalledTimes(4);
    // Again: the two that never change are kept; the others are read again.
    expect((await statementsView(buyer, gateway)).statements).toEqual(statements);
    expect(reads).toHaveBeenCalledTimes(6);
    expect(gateway.reconciliation).toHaveBeenCalledTimes(4);
  });

  it('give what counted, not what landed, per line and in all, and the rest of the value unused', async () => {
    const first = Number((await chain.getEpochTimes()).epoch);
    await fundRunning([service(A, 3n), service(B, 7n)]);
    mock.__advanceEpoch();
    // Receipts worth 5 TRAC landed on the 3 TRAC budget: 3 of it counted.
    finals.set(first, [row(0, A, 7, [0, 0n], [4, 5n, [7], 3n])]);
    expect((await statementsView(buyer, gateway)).statements).toEqual([expect.objectContaining({
      epoch: first, final: true, value: wei(10n).wei,
      counted: wei(3n).wei, countedTrac: wei(3n).trac, unused: wei(7n).wei, unusedTrac: wei(7n).trac, calls: 4,
      lines: [{ serviceId: A, seller: 7, calls: 4, counted: wei(3n).wei, countedTrac: wei(3n).trac, txs: [tx(7)] }],
    })]);
  });

  it('add up every line, what each counted and held, and leave unused what none of them counted once the epoch ends', async () => {
    await fundRunning([service(A, 10n), service(B, 6n)]);
    const { epoch } = await chain.getEpochTimes();
    // Two lines, each counting and holding: 3 and 2 TRAC counted, 1 and 2 TRAC held.
    const rows = [row(0, A, 7, [1, 1n], [2, 3n, [1]]), row(1, B, 9, [2, 2n], [1, 2n, [2]])];
    const lines = [
      { serviceId: A, seller: 7, calls: 3, counted: wei(3n).wei, countedTrac: wei(3n).trac, txs: [tx(1)] },
      { serviceId: B, seller: 9, calls: 3, counted: wei(2n).wei, countedTrac: wei(2n).trac, txs: [tx(2)] },
    ];
    live.set(epoch, rows);
    expect((await statementsView(buyer, gateway)).statements).toEqual([expect.objectContaining({
      epoch, final: false, value: wei(16n).wei,
      counted: wei(5n).wei, countedTrac: wei(5n).trac, held: wei(3n).wei, heldTrac: wei(3n).trac, unused: '0', calls: 6, lines,
    })]);

    // Ended and made final: what they held never lands, and of the 16 TRAC, what neither counted stayed unused.
    mock.__advanceEpoch();
    finals.set(epoch, rows);
    expect((await statementsView(buyer, gateway)).statements).toEqual([expect.objectContaining({
      epoch, final: true, value: wei(16n).wei,
      counted: wei(5n).wei, held: '0', unused: wei(11n).wei, unusedTrac: wei(11n).trac, calls: 6, lines,
    })]);
  });

  it('keep the statement of a funding whose block was not recorded once its epoch ends', async () => {
    const first = Number((await chain.getEpochTimes()).epoch);
    vi.spyOn(buyer.store, 'recordFunding').mockRejectedValueOnce(new Error('ENOSPC: no space left on device'));
    const funded = await fundRunning();
    expect(await buyer.store.fundingBlock(funded.subscriptionId)).toBeNull();
    expect((await statementsView(buyer, gateway)).statements).toMatchObject([{ epoch: first, final: false, paid: wei(10n).wei }]);
    mock.__advanceEpoch();
    expect((await statementsView(buyer, gateway)).statements).toMatchObject([{ epoch: first, final: true, paid: wei(10n).wei, unused: wei(10n).wei }]);
  });

  it('look no further back than STATEMENTS_LIMIT epochs, the running one first', async () => {
    await fundRunning();
    for (let i = 0; i < STATEMENTS_LIMIT; i++) mock.__advanceEpoch();
    const { epoch: running } = await chain.getEpochTimes();
    const reads = vi.spyOn(chain, 'getSubscription');
    expect(await statementsView(buyer, gateway)).toEqual({ statements: [] });
    expect(reads.mock.calls).toEqual([[subscriptionIdOf(SIGNER.address, running)]]);
  });

  it('reconcile an ended epoch with calls the gateway has not made final yet, each time', async () => {
    const first = Number((await chain.getEpochTimes()).epoch);
    await fundRunning();
    mock.__advanceEpoch();
    mock.__advanceEpoch();
    calls.set(first, [{}]);
    live.set(first, [row(0, A, 7, [0, 0n], [3, 2n, [6]])]);
    expect((await statementsView(buyer, gateway)).statements).toMatchObject([{ epoch: first, final: true, counted: wei(2n).wei, calls: 3 }]);
    await statementsView(buyer, gateway);
    expect(gateway.reconciliation).toHaveBeenCalledTimes(2);
  });

  it('name an account and its discount, and what it paid less it', async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    await chain.setServiceSpending(accountId, true);
    const { now } = await chain.getEpochTimes();
    await chain.addBuyer({ accountId, buyer: SIGNER.address, maxCostPerEpoch: 1_000n * TRAC, expiresAt: now + 90 * DAY, nonce: await chain.grantNonce(accountId) }, '0x', '0x');
    const { epoch } = await chain.getEpochTimes();
    const funded = await buyer.fund({ epoch, source: { kind: 'account', accountId }, services: [service(A, 10n)] });
    const [statement] = (await statementsView(buyer, gateway)).statements;
    const { discountBps } = (await chain.getPublishingConvictionAccountInfo(accountId))!;
    expect(statement).toMatchObject({ source: { kind: 'account', accountId: String(accountId), discountBps }, paid: String(funded.cost), value: wei(10n).wei });
    expect(funded.cost).toBeLessThan(10n * TRAC);
  });

  it('give what a top-up added, paid and value both, and what stayed unused of the topped-up value once the epoch ends', async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    await chain.setServiceSpending(accountId, true);
    const { now, epoch } = await chain.getEpochTimes();
    await chain.addBuyer({ accountId, buyer: SIGNER.address, maxCostPerEpoch: 1_000n * TRAC, expiresAt: now + 90 * DAY, nonce: await chain.grantNonce(accountId) }, '0x', '0x');
    const { discountBps } = (await chain.getPublishingConvictionAccountInfo(accountId))!;
    expect(discountBps).toBeGreaterThan(0);
    const costOf = (trac: bigint) => (trac * TRAC * BigInt(10_000 - discountBps)) / 10_000n;
    const paid = (value: bigint) => ({ paid: String(value), paidTrac: ethers.formatEther(value) });
    // 10 TRAC from the account, at its discount.
    const funded = await buyer.fund({ epoch, source: { kind: 'account', accountId }, services: [service(A, 10n)] });
    expect(funded.cost).toBe(costOf(10n));
    expect((await statementsView(buyer, gateway)).statements).toMatchObject([{ epoch, final: false, ...paid(costOf(10n)), value: wei(10n).wei, valueTrac: wei(10n).trac }]);

    // A top-up of 5 TRAC, at the same discount: the statement gives both, in all.
    const topped = await buyer.topUp(funded.subscriptionId, [service(A, 5n)]);
    expect(topped.cost).toBe(costOf(5n));
    live.set(epoch, [row(0, A, 7, [1, 1n], [2, 3n, [1]])]);
    expect((await statementsView(buyer, gateway)).statements).toMatchObject([{
      epoch, final: false, ...paid(costOf(10n) + costOf(5n)), value: wei(15n).wei, valueTrac: wei(15n).trac,
      counted: wei(3n).wei, held: wei(1n).wei, unused: '0',
    }]);

    // Ended and made final: what no receipt counted of the 15 TRAC stayed unused.
    mock.__advanceEpoch();
    finals.set(epoch, [row(0, A, 7, [0, 0n], [3, 4n, [1, 2]])]);
    expect((await statementsView(buyer, gateway)).statements).toMatchObject([{
      epoch, final: true, ...paid(costOf(10n) + costOf(5n)), value: wei(15n).wei,
      counted: wei(4n).wei, held: '0', unused: wei(11n).wei, unusedTrac: wei(11n).trac,
    }]);
  });

  it('leave out a recorded funding of another wallet or one the chain does not show, and go back at most STATEMENTS_LIMIT epochs', async () => {
    for (let i = 0; i < STATEMENTS_LIMIT + 5; i++) mock.__advanceEpoch();
    const { epoch: running } = await chain.getEpochTimes();
    const other = ethers.getAddress(`0x${'0c'.repeat(20)}`);
    const recorded = Object.fromEntries([
      ...Array.from({ length: running - 1 }, (_, i) => [subscriptionIdOf(SIGNER.address, i + 1), 1]),
      [subscriptionIdOf(other, running), 1],
    ]);
    await writeFile(join(dir, 'fundings.json'), JSON.stringify(recorded));
    const reads = vi.spyOn(chain, 'getSubscription');
    expect(await statementsView(buyer, gateway)).toEqual({ statements: [] });
    expect(reads).toHaveBeenCalledTimes(STATEMENTS_LIMIT);
    expect(reads).toHaveBeenLastCalledWith(subscriptionIdOf(SIGNER.address, running - STATEMENTS_LIMIT + 1));
  });
});
