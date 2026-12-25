// SPDX-License-Identifier: Apache-2.0
/**
 * A service a plan gains is added to the funded epoch once (`Buyer.tick`),
 * against MockChainAdapter: after a lost answer or a restart no tick pays for
 * it again, whatever the plan says by then, while other services still go; the
 * job says that the outcome is not known until the budgets show it; a payment
 * that surely never went is sent at the next tick; and a new epoch starts anew.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  ChainRpcTransportError, MockChainAdapter, RpcEndpointsExhaustedError, marketplaceChainOf, subscriptionIdOf, type MarketplaceChainAdapter,
} from '@origintrail-official/dkg-chain';
import { Buyer, BuyerStore, parsePlan, type BuyerAlert, type StandingPlan } from '../src/index.js';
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
    // The schedule announces no payment that will not come.
    const { steps } = await scheduleView(buyer, await buyer.store.readPlan());
    expect(steps[0]).toMatchObject({ fromEpoch: 1, state: 'refused', refusal: 'TopUpOutcomeUnknown', budgets: 1 });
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
    await lost.mine();
    await buyer.tick();
    expect(await budgets()).toEqual({ [A]: 10n, [B]: 5n, [C]: 3n });
    expect(buyer.renewals.get(1)?.refusal).toBeNull();
  });

  it('is not paid again while an endpoint does not show it yet, and nothing is said', async () => {
    const buyer = buyerOf();
    const before = await chain.getBudgets(subscriptionIdOf(SIGNER.address, 1));
    await buyer.tick();
    const sends = vi.spyOn(chain, 'topUpFromWallet');
    vi.spyOn(chain, 'getBudgets').mockResolvedValueOnce(before);
    await buyer.tick();
    expect(sends).not.toHaveBeenCalled();
    expect(alerts).toEqual([]);
    expect(await budgets()).toEqual({ [A]: 10n, [B]: 5n });
  });

  it("is not paid beside a user's own top-up of it whose outcome is not known", async () => {
    const lost = loseAnswer();
    const buyer = buyerOf();
    const { services } = planOf({ [B]: 2n });
    await expect(buyer.topUpOnce(subscriptionIdOf(SIGNER.address, 1), services, 'mine')).rejects.toThrow('timed out');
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
