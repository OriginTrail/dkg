// SPDX-License-Identifier: Apache-2.0
/**
 * A service a plan gains is added to the funded epoch once (`Buyer.tick`),
 * against MockChainAdapter: after a lost answer or a restart no tick pays for
 * it again, whatever the plan says by then, while other services still go; the
 * job and the schedule say that the outcome is not known until the budgets
 * show it; a payment that surely added nothing is sent at the next tick; a
 * user's top-up counts, with a key or without; and a new epoch starts anew.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  ChainRpcTransportError, MockChainAdapter, RpcEndpointsExhaustedError, marketplaceChainOf, subscriptionIdOf, type MarketplaceChainAdapter,
} from '@origintrail-official/dkg-chain';
import { Buyer, BuyerStore, Journal, parsePlan, type BuyerAlert, type StandingPlan } from '../src/index.js';
import { scheduleView } from '../src/plan-schedule.js';

const TRAC = 10n ** 18n;
const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const [A, B, C] = ['0a', '0b', '0c'].map((byte) => `0x${byte.repeat(32)}`) as [string, string, string];

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let alerts: BuyerAlert[];
let logs: string[];

/** A buyer on the same folder: a second one is the node after a restart. */
const buyerOf = () => new Buyer({
  chain, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 },
  onAlert: (alert) => alerts.push(alert), log: (message) => logs.push(message),
});
/** A plan in force at once: each service with its TRAC. */
const planOf = (services: Record<string, bigint>): StandingPlan => parsePlan({
  services: Object.entries(services).map(([serviceId, trac]) => ({ serviceId, serviceClass: 'query', value: String(trac * TRAC), maxPricePerUnit: '7' })),
  source: { kind: 'wallet' }, renew: true, renewUntilEpoch: 5,
});
const budgets = async (epoch = 1) =>
  Object.fromEntries((await chain.getBudgets(subscriptionIdOf(SIGNER.address, epoch))).map((b) => [b.serviceId, b.value / TRAC]));
const codes = () => alerts.map((a) => a.code);
/** What the schedule says of the running epoch, then of later ones. */
const steps = async (buyer: Buyer) => (await scheduleView(buyer, await buyer.store.readPlan())).steps;

/** The next top-up is sent and its answer lost; `mine` is the chain mining it, later. */
function loseAnswer(): { mine: () => Promise<unknown> } {
  const send = chain.topUpFromWallet.bind(chain);
  let args: Parameters<typeof send> | undefined;
  vi.spyOn(chain, 'topUpFromWallet').mockImplementationOnce(async (...sent) => {
    args = sent;
    throw new ChainRpcTransportError('RPC_TIMEOUT', 'timed out after 30000ms', { txHash: `0x${'aa'.repeat(32)}` });
  });
  return { mine: () => send(...args!) };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-plan-top-up-once-'));
  mock = new MockChainAdapter('mock:31337', SIGNER.address);
  chain = marketplaceChainOf(mock)!;
  alerts = [];
  logs = [];
  const buyer = buyerOf();
  await buyer.store.writePlan(planOf({ [A]: 10n }));
  await buyer.tick();
  await buyer.store.writePlan(planOf({ [A]: 10n, [B]: 5n }));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('a service the plan gains', () => {
  it.each([['the same buyer', false], ['a restart in between', true]])('is paid once when the answer is lost, with %s', async (_, restart) => {
    const lost = loseAnswer();
    const first = buyerOf();
    await first.tick();
    const next = restart ? buyerOf() : first;
    await next.tick();
    await next.tick();
    await lost.mine();
    await next.tick();
    expect(await budgets()).toEqual({ [A]: 10n, [B]: 5n });
    expect(chain.topUpFromWallet).toHaveBeenCalledTimes(1);
    expect(next.renewals.get(1)?.refusal).toBeNull();
  });

  it('says that the outcome is not known, once, and what the chain answered', async () => {
    loseAnswer();
    const buyer = buyerOf();
    await buyer.tick();
    await buyer.tick();
    expect(codes()).toEqual(['TopUpOutcomeUnknown']);
    expect(alerts[0]!.message).toContain('not known yet whether the payment for the services the plan adds to epoch 1 went through');
    expect(logs.join('\n')).toContain('adding 1 service(s) to epoch 1: timed out after 30000ms');
    // The schedule announces no payment that will not come, beside one that will.
    await buyer.store.writePlan(planOf({ [A]: 10n, [B]: 5n, [C]: 3n }));
    expect((await steps(buyer)).slice(0, 2)).toMatchObject([
      { fromEpoch: 1, state: 'scheduled', budgets: 1, each: String(3n * TRAC) },
      { fromEpoch: 1, state: 'refused', refusal: 'TopUpOutcomeUnknown', budgets: 1, each: String(5n * TRAC) },
    ]);
  });

  it('is not paid again when the plan changes meanwhile, while a service gained later is', async () => {
    const lost = loseAnswer();
    const buyer = buyerOf();
    await buyer.tick();
    // Taken out, put in again with another amount, and another service with it.
    await buyer.store.writePlan(planOf({ [A]: 10n }));
    await buyer.tick();
    expect(buyer.renewals.get(1)?.refusal).toBeNull();
    await buyer.store.writePlan(planOf({ [A]: 10n, [B]: 8n, [C]: 3n }));
    await buyer.tick();
    expect(await budgets()).toEqual({ [A]: 10n, [C]: 3n });
    expect(buyer.renewals.get(1)?.refusal?.code).toBe('TopUpOutcomeUnknown');
    // The schedule names what was sent, not what the plan says since.
    expect((await steps(buyer))[0]).toMatchObject({ fromEpoch: 1, state: 'refused', refusal: 'TopUpOutcomeUnknown', budgets: 1, each: String(5n * TRAC) });
    await lost.mine();
    await buyer.tick();
    expect(await budgets()).toEqual({ [A]: 10n, [B]: 5n, [C]: 3n });
    expect(buyer.renewals.get(1)?.refusal).toBeNull();
  });

  it('is not paid again when it went with another one that the plan drops meanwhile, after a restart, too', async () => {
    const lost = loseAnswer();
    await buyerOf().store.writePlan(planOf({ [A]: 10n, [B]: 5n, [C]: 3n }));
    await buyerOf().tick();
    const buyer = buyerOf();
    // One row, though both services are missing.
    expect((await steps(buyer)).filter((s) => s.fromEpoch === 1)).toMatchObject([{ refusal: 'TopUpOutcomeUnknown', budgets: 2, each: String(8n * TRAC) }]);
    await buyer.store.writePlan(planOf({ [A]: 10n, [C]: 3n }));
    await buyer.tick();
    expect(chain.topUpFromWallet).toHaveBeenCalledTimes(1);
    expect(buyer.renewals.get(1)?.refusal?.code).toBe('TopUpOutcomeUnknown');
    // One payment, for both services.
    expect((await steps(buyer))[0]).toMatchObject({ fromEpoch: 1, refusal: 'TopUpOutcomeUnknown', budgets: 2, each: String(8n * TRAC) });
    await lost.mine();
    await buyer.tick();
    expect(await budgets()).toEqual({ [A]: 10n, [B]: 5n, [C]: 3n });
    expect(chain.topUpFromWallet).toHaveBeenCalledTimes(1);
  });

  it('is shown as a payment of its own beside another one whose outcome is not known either', async () => {
    loseAnswer();
    const buyer = buyerOf();
    await buyer.tick();
    loseAnswer();
    await buyer.store.writePlan(planOf({ [A]: 10n, [B]: 5n, [C]: 3n }));
    await buyer.tick();
    expect((await steps(buyer)).slice(0, 3)).toMatchObject([
      { fromEpoch: 1, refusal: 'TopUpOutcomeUnknown', budgets: 1, each: String(5n * TRAC) },
      { fromEpoch: 1, refusal: 'TopUpOutcomeUnknown', budgets: 1, each: String(3n * TRAC) },
      { fromEpoch: 2, state: 'scheduled' },
    ]);
    // An alert for each, once.
    await buyer.tick();
    await buyer.tick();
    expect(alerts.map((a) => [a.code, [B, C].filter((id) => a.message.includes(id))])).toEqual([['TopUpOutcomeUnknown', [B]], ['TopUpOutcomeUnknown', [C]]]);
  });

  it.each([['nothing to add beside them', false], ['another addition that fails its checks', true]])(
    'has an alert for each of two payments that were open before the first look, once, with %s', async (_, addition) => {
      const [buyer, id, D] = [buyerOf(), subscriptionIdOf(SIGNER.address, 1), `0x${'0d'.repeat(32)}`];
      const sends: Array<ReturnType<typeof loseAnswer>> = [];
      for (const [serviceId, key] of [[B, 'mine-b'], [C, 'mine-c']] as const) {
        sends.push(loseAnswer());
        await expect(buyer.topUpOnce(id, planOf({ [serviceId]: 2n }).services, key)).rejects.toThrow('timed out');
      }
      const { trac } = await chain.getWalletBalances(SIGNER.address);
      await buyer.store.writePlan(planOf({ [A]: 10n, [B]: 5n, [C]: 3n, ...(addition ? { [D]: trac / TRAC + 1n } : {}) }));
      for (let tick = 0; tick < 3; tick += 1) await buyer.tick();
      const unknown = alerts.filter((a) => a.code === 'TopUpOutcomeUnknown').map((a) => /\((.*)\)$/.exec(a.message)![1]);
      expect(unknown).toEqual(['mine-b', 'mine-c']);
      expect(codes().filter((code) => code !== 'TopUpOutcomeUnknown')).toEqual(addition ? ['ERC20InsufficientBalance'] : []);
      expect(buyer.renewals.get(1)?.refusal?.code).toBe(addition ? 'ERC20InsufficientBalance' : 'TopUpOutcomeUnknown');
      // Nothing went but the two, and each of them counts once it lands.
      expect(chain.topUpFromWallet).toHaveBeenCalledTimes(2);
      for (const { mine } of sends) await mine();
      await buyer.store.writePlan(planOf({ [A]: 10n, [B]: 5n, [C]: 3n }));
      await buyer.tick();
      expect(await budgets()).toEqual({ [A]: 10n, [B]: 2n, [C]: 2n });
      expect(buyer.renewals.get(1)?.refusal).toBeNull();
    },
  );

  it('is not paid again while an endpoint does not show it yet, and nothing is said', async () => {
    const buyer = buyerOf();
    const before = await chain.getBudgets(subscriptionIdOf(SIGNER.address, 1));
    await buyer.tick();
    const sends = vi.spyOn(chain, 'topUpFromWallet');
    const reads = vi.spyOn(chain, 'getBudgets').mockResolvedValue(before);
    await buyer.tick();
    expect(sends).not.toHaveBeenCalled();
    expect(alerts).toEqual([]);
    // Nor does the schedule announce it.
    expect((await steps(buyer))[0]).toMatchObject({ fromEpoch: 2, state: 'scheduled' });
    reads.mockRestore();
    expect(await budgets()).toEqual({ [A]: 10n, [B]: 5n });
  });

  it.each([['with a key', 'mine'], ['without one', undefined]])("is not paid beside a user's own top-up %s whose outcome is not known", async (_, key) => {
    const lost = loseAnswer();
    const buyer = buyerOf();
    const id = subscriptionIdOf(SIGNER.address, 1);
    const { services } = planOf({ [B]: 2n });
    await expect(key ? buyer.topUpOnce(id, services, key) : buyer.topUp(id, services)).rejects.toThrow('timed out');
    await buyer.tick();
    expect(chain.topUpFromWallet).toHaveBeenCalledTimes(1);
    expect(codes()).toEqual(['TopUpOutcomeUnknown']);
    await lost.mine();
    await buyer.tick();
    expect(await budgets()).toEqual({ [A]: 10n, [B]: 2n });
  });

  it('can be added by hand when its payment never arrives, and the job is content', async () => {
    loseAnswer();
    const buyer = buyerOf();
    await buyer.tick();
    await buyer.topUpOnce(subscriptionIdOf(SIGNER.address, 1), planOf({ [B]: 4n }).services, 'by-hand');
    await buyer.tick();
    expect(await budgets()).toEqual({ [A]: 10n, [B]: 4n });
    expect(buyer.renewals.get(1)?.refusal).toBeNull();
  });

  it.each([
    ['the wallet has no gas', () => Object.assign(new Error('insufficient funds for gas'), { code: 'INSUFFICIENT_FUNDS' }), 'Error'],
    // As the chain adapter's receipt wait throws it: a receipt, and no revert data.
    ['it was mined and reverted', () => Object.assign(new Error('marketplace topUpFromWallet tx 0xab was mined but reverted (status=0)'), {
      code: 'CALL_EXCEPTION', receipt: { status: 0, hash: '0xab' },
    }), 'Error'],
    ['no endpoint took it', () => new RpcEndpointsExhaustedError('broadcast failed', { mayHaveBeenAccepted: false }), 'Error'],
  ])('is paid at the next tick when %s', async (_, error, code) => {
    vi.spyOn(chain, 'topUpFromWallet').mockRejectedValueOnce(error());
    const buyer = buyerOf();
    await buyer.tick();
    expect(codes()).toEqual([code]);
    expect(await budgets()).toEqual({ [A]: 10n });
    await buyerOf().tick();
    expect(await budgets()).toEqual({ [A]: 10n, [B]: 5n });
  });

  it('is paid at the next tick when the chain refused it', async () => {
    const account = chain.topUpFromAccount.bind(chain);
    vi.spyOn(chain, 'topUpFromWallet').mockImplementationOnce((...args) => account(...args));
    const buyer = buyerOf();
    await buyer.tick();
    expect(codes()).toEqual(['WrongFundingSource']);
    await buyer.tick();
    expect(await budgets()).toEqual({ [A]: 10n, [B]: 5n });
  });

  it('stays unpaid when an endpoint may have taken the payment', async () => {
    const sends = vi.spyOn(chain, 'topUpFromWallet')
      .mockRejectedValueOnce(new RpcEndpointsExhaustedError('broadcast failed', { mayHaveBeenAccepted: true }));
    await buyerOf().tick();
    await buyerOf().tick();
    expect(sends).toHaveBeenCalledTimes(1);
    expect(codes()).toEqual(['TopUpOutcomeUnknown', 'TopUpOutcomeUnknown']);
  });

  it("lets a user's top-up without a key be sent again, as its caller asks, and answers it though its record fails", async () => {
    const buyer = buyerOf();
    const id = subscriptionIdOf(SIGNER.address, 1);
    const { services } = planOf({ [B]: 2n });
    const first = await buyer.topUp(id, services);
    expect(first).toMatchObject({ success: true, value: 2n * TRAC, cost: 2n * TRAC });
    const append = Journal.prototype.append;
    const failing = vi.spyOn(Journal.prototype, 'append').mockImplementation(async function append_(this: Journal<unknown>, record: unknown) {
      if ((record as { type?: string }).type === 'done') throw new Error('disk full');
      return append.call(this, record);
    });
    expect((await buyer.topUp(id, services)).hash).not.toBe(first.hash);
    expect(logs.join('\n')).toContain("a top-up's answer was not recorded: TopUpNotRecorded: disk full");
    expect(await budgets()).toEqual({ [A]: 10n, [B]: 4n });
    // One whose answer was never recorded still counts for the plan, after a restart and before the budgets show it.
    const before = await chain.getBudgets(id);
    await buyer.topUp(id, planOf({ [C]: 3n }).services);
    failing.mockRestore();
    await buyer.store.writePlan(planOf({ [A]: 10n, [B]: 4n, [C]: 3n }));
    const sends = vi.spyOn(chain, 'topUpFromWallet');
    const reads = vi.spyOn(chain, 'getBudgets').mockResolvedValue(before);
    await buyerOf().tick();
    expect(sends).not.toHaveBeenCalled();
    reads.mockRestore();
    expect(await budgets()).toEqual({ [A]: 10n, [B]: 4n, [C]: 3n });
  });

  it('is paid with the next epoch as a whole, whatever became of the payment before it', async () => {
    loseAnswer();
    const buyer = buyerOf();
    await buyer.tick();
    mock.__advanceEpoch();
    await buyer.tick();
    await buyer.tick();
    expect(await budgets(2)).toEqual({ [A]: 10n, [B]: 5n });
    // And a service gained in that epoch goes, too.
    await buyer.store.writePlan(planOf({ [A]: 10n, [B]: 5n, [C]: 1n }));
    await buyer.tick();
    expect(await budgets(2)).toEqual({ [A]: 10n, [B]: 5n, [C]: 1n });
  });
});
