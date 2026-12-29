// SPDX-License-Identifier: Apache-2.0
/**
 * The buyer's automatic top-ups against MockChainAdapter's marketplace: the
 * plan's amount still paid up front, a budget that would run out topped up
 * once, sized for the rest of the epoch, within the plan's limit, with each
 * budget's own price cap; nothing twice across a restart; and a refusal, an
 * unknown outcome or a limit reached raised as an alert, once.
 */
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, marketplaceChainOf, subscriptionIdOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import {
  Buyer,
  BuyerStore,
  PlanError,
  changePlan,
  decideTopUps,
  parsePlan,
  parseStoredPlan,
  planToWire,
  planView,
  topUpLimitAt,
  type BudgetUse,
  type BuyerAlert,
  type BuyerCalls,
  type ResolvedMarketplaceConfig,
  type StandingPlan,
  type StandingPlanWire,
} from '../src/index.js';
import type { HeldReceipt } from '../src/gateway-book.js';

const TRAC = 10n ** 18n;
const DAY = 86_400;
const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const A = `0x${'0a'.repeat(32)}`;
const B = `0x${'0b'.repeat(32)}`;
const CAP = 10n ** 9n;

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let store: BuyerStore;
let alerts: BuyerAlert[];
/** This node's calls, as the gateway's ledger would keep them, and those the gateway saw land. */
let node: { calls: HeldReceipt[]; seen: Set<string> };
const calls: BuyerCalls = { callsOf: () => node.calls, unlandedOf: () => node.calls.filter((c) => !node.seen.has(c.callId)) };

function buyerWith(config: Partial<ResolvedMarketplaceConfig> = {}, attach = true): Buyer {
  const buyer = new Buyer({
    chain,
    store,
    config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300, ...config },
    onAlert: (alert) => alerts.push(alert),
  });
  if (attach) buyer.useCalls(calls);
  return buyer;
}

const planWire = (extra: Partial<StandingPlanWire> = {}): StandingPlanWire => ({
  services: [{ serviceId: A, serviceClass: 'inference', value: String(100n * TRAC), maxPricePerUnit: String(CAP) }],
  source: { kind: 'wallet' },
  renew: true,
  renewUntilEpoch: 3,
  ...extra,
});

const twoServices = (b = 100n * TRAC) => planWire({
  services: [...planWire().services, { serviceId: B, serviceClass: 'inference', value: String(b), maxPricePerUnit: String(CAP) }],
});

const subscriptionOf = (epoch = 1) => subscriptionIdOf(SIGNER.address, epoch).toLowerCase();

/** `count` calls of `each` on a budget, issued evenly from `from` to `to`, none landed. */
function spend(budgetIndex: number, count: number, each: bigint, from: number, to: number, epoch = 1): void {
  const id = subscriptionOf(epoch);
  for (let i = 0; i < count; i++) {
    const issuedAt = from + Math.floor((i * (to - from)) / count);
    node.calls.push({
      callId: `${budgetIndex}-${node.calls.length}`, epoch, subscriptionId: id, budgetIndex, seller: '1', keyId: 'k',
      request: { nonce: String(node.calls.length), issuedAt, maxValueWei: each.toString() }, signature: '0x', state: 'open',
    } as unknown as HeldReceipt);
  }
}

/** The chain's clock, moved to `seconds` past the epoch's start (the mock's own reads the wall clock). */
async function at(seconds: number): Promise<number> {
  const { startsAt } = await chain.getEpochTimes();
  vi.setSystemTime((startsAt + seconds) * 1_000);
  return startsAt + seconds;
}

/** What the decision makes of budgets as given, at the chain's time now, calls stopping at `stopAt`: what the job should send. */
async function expected(uses: Omit<BudgetUse, 'used' | 'own' | 'toppedUp'>[], limit?: number, stopAt?: number) {
  const times = await chain.getEpochTimes();
  const { startsAt } = (await chain.getSubscription(subscriptionOf()))!;
  return decideTopUps(
    uses.map((u) => ({ used: 0n, own: u.value, toppedUp: 0n, ...u })),
    { now: times.now, epochStartsAt: times.startsAt, endsAt: times.endsAt, startsAt, stopAt: stopAt ?? times.endsAt },
    limit,
  );
}

const valuesOf = async (epoch = 1) => (await chain.getBudgets(subscriptionOf(epoch))).map((b) => [b.serviceId, b.value]);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  dir = await mkdtemp(join(tmpdir(), 'marketplace-auto-top-up-'));
  mock = new MockChainAdapter('mock:31337', SIGNER.address);
  mock.setMockACKSigner(SIGNER);
  chain = marketplaceChainOf(mock)!;
  store = new BuyerStore(dir);
  alerts = [];
  node = { calls: [], seen: new Set() };
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('automatic top-ups', () => {
  it('still pays the plan amount up front, and tops up a budget that would run out once, for the rest of the epoch', async () => {
    const buyer = buyerWith();
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    expect(await valuesOf()).toEqual([[A, 100n * TRAC]]);

    // 18 days in, 91 TRAC spent at a steady rate: 4 TRAC left of its 95, under a day's spend.
    const now = await at(18 * DAY);
    const { startsAt } = await chain.getEpochTimes();
    spend(0, 91, TRAC, startsAt, now);
    const recent = BigInt(node.calls.filter((c) => c.request.issuedAt >= now - DAY).length) * TRAC;
    const decision = await expected([{ serviceId: A, value: 100n * TRAC, held: 91n * TRAC, recent, largestCall: TRAC }]);
    expect(decision.additions).toHaveLength(1);
    const added = decision.additions[0]!.value;
    // Sized for the 12 days left at about 5 TRAC a day and a day more, never a trickle, within the limit.
    expect(added).toBeGreaterThan(60n * TRAC);
    expect(added).toBeLessThan(70n * TRAC);

    const send = vi.spyOn(chain, 'topUpFromWallet');
    await buyer.tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(await valuesOf()).toEqual([[A, 100n * TRAC + added]]);
    expect(buyer.topUps.get(1)).toEqual({ at: now, refusal: null });
    // It lasts now: the next tick, and a restarted node, add nothing.
    await buyer.tick();
    await buyerWith().tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(alerts).toEqual([]);
  });

  it('adds nothing for refused calls under one nonce, which cost no more than one of them', async () => {
    const buyer = buyerWith();
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    const now = await at(18 * DAY);
    const { startsAt } = await chain.getEpochTimes();
    // Three calls of up to 30 TRAC, spread over the epoch so far.
    spend(0, 3, 30n * TRAC, startsAt, now);
    const send = vi.spyOn(chain, 'topUpFromWallet');
    const apart = node.calls;
    node.calls = apart.map((c) => ({ ...c, problem: 'BadRequest', request: { ...c.request, nonce: '0' } }));
    await buyer.tick();
    expect(send).not.toHaveBeenCalled();
    // Each under a nonce of its own, they hold 90 of the budget's 95, and it is topped up.
    node.calls = apart;
    await buyer.tick();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('counts a call that landed once, whether or not the gateway has seen it land', async () => {
    const buyer = buyerWith();
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    const now = await at(18 * DAY);
    const { startsAt } = await chain.getEpochTimes();
    // What the sellers landed, as the chain shows it: the budget's value less what it has left.
    let landed = 0n;
    vi.spyOn(chain, 'budgetLeft').mockImplementation(async () => 100n * TRAC - landed);
    const send = vi.spyOn(chain, 'topUpFromWallet');
    // 50 TRAC spent and landed: it lasts the epoch, though a restarted gateway holds every call again until it looks.
    spend(0, 50, TRAC, startsAt, now);
    landed = 50n * TRAC;
    await buyer.tick();
    await buyerWith().tick();
    expect(send).not.toHaveBeenCalled();
    // 91 TRAC spent, 80 of it landed: due, and topped up as for 91 TRAC, not 171.
    spend(0, 41, TRAC, startsAt, now);
    landed = 80n * TRAC;
    const recent = BigInt(node.calls.filter((c) => c.request.issuedAt >= now - DAY).length) * TRAC;
    const decision = await expected([{ serviceId: A, value: 100n * TRAC, used: 80n * TRAC, held: 11n * TRAC, recent, largestCall: TRAC }]);
    await buyer.tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(await valuesOf()).toEqual([[A, 100n * TRAC + decision.additions[0]!.value]]);
  });

  it('counts a call the gateway saw land as the chain shows it, not at the most it could have cost', async () => {
    const buyer = buyerWith();
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    const { startsAt } = await chain.getEpochTimes();
    // Two calls without an answer early on, each up to 45.5 TRAC, that landed for 4.55 TRAC each, as the gateway saw.
    spend(0, 2, 455n * TRAC / 10n, startsAt + 3 * DAY, startsAt + 9 * DAY);
    for (const c of node.calls) node.seen.add(c.callId);
    vi.spyOn(chain, 'budgetLeft').mockImplementation(async () => 100n * TRAC - 91n * TRAC / 10n);
    await at(18 * DAY);
    const send = vi.spyOn(chain, 'topUpFromWallet');
    // 9.1 TRAC in 18 days, with room for the largest call: nothing to add.
    await buyer.tick();
    expect(send).not.toHaveBeenCalled();
    expect(alerts).toEqual([]);
  });

  it('has the gateway look which calls landed right before it decides, so a receipt that landed since counts once', async () => {
    const buyer = buyerWith();
    // The gateway's look: here, every call landed.
    buyer.useCalls(calls, async () => { for (const c of node.calls) node.seen.add(c.callId); });
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    const { startsAt } = await chain.getEpochTimes();
    // A call without an answer, up to 45 TRAC, that landed for 1 TRAC, as the gateway saw; then a call answered at
    // 46 TRAC on day 16 that landed after the gateway's job last looked: 47 TRAC landed in all.
    spend(0, 1, 45n * TRAC, startsAt + 5 * DAY, startsAt + 6 * DAY);
    node.seen.add(node.calls[0]!.callId);
    spend(0, 1, 46n * TRAC, startsAt + 16 * DAY, startsAt + 17 * DAY);
    node.calls[1] = { ...node.calls[1]!, state: 'held', receipt: { valueWei: String(46n * TRAC) } } as unknown as HeldReceipt;
    vi.spyOn(chain, 'budgetLeft').mockImplementation(async () => 100n * TRAC - 47n * TRAC);
    const times = { ...(await chain.getEpochTimes()), now: await at(18 * DAY) };
    // As the job last left it, the answered call still counts as held: 4 TRAC of room, less than a call can cost.
    expect((await buyer.topUpUses(times))!.uses[0]).toMatchObject({ used: 47n * TRAC, held: 44n * TRAC });
    const send = vi.spyOn(chain, 'topUpFromWallet');
    await buyer.tick();
    // Looked at first: 48 TRAC of room, and 47 TRAC in 18 days lasts the epoch. Nothing to add.
    expect(send).not.toHaveBeenCalled();
    expect((await buyer.topUpUses(times))!.uses[0]).toMatchObject({ held: 0n });
    expect(alerts).toEqual([]);
  });

  it('holds a call the gateway has not seen land at its most once it looked, though more landed than the ledger holds', async () => {
    const buyer = buyerWith();
    // The gateway's look: here, no call landed.
    buyer.useCalls(calls, async () => undefined);
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    const { startsAt } = await chain.getEpochTimes();
    // 89 TRAC landed that this node's ledger does not hold, and one call of its own on day 17.5, up to 5 TRAC, not landed.
    spend(0, 1, 5n * TRAC, startsAt + 17 * DAY + DAY / 2, startsAt + 18 * DAY);
    vi.spyOn(chain, 'budgetLeft').mockImplementation(async () => 100n * TRAC - 89n * TRAC);
    await at(18 * DAY);
    const send = vi.spyOn(chain, 'topUpFromWallet');
    await buyer.tick();
    // 1 TRAC of room, less than the call may cost: a top-up goes.
    expect(send).toHaveBeenCalledTimes(1);
    expect(alerts).toEqual([]);
  });

  /**
   * Receipts of this node's calls on budget 0 that land right after the first of a decision's two steps, reading what
   * landed and the gateway's look, whichever comes first: what the chain shows landed of budget 0, before and after.
   */
  function landsMidDecision(buyer: Buyer, before: bigint, after: bigint): void {
    let landed = false;
    vi.spyOn(chain, 'budgetLeft').mockImplementation(async () => { const left = 100n * TRAC - (landed ? after : before); landed = true; return left; });
    buyer.useCalls(calls, async () => { if (landed) for (const c of node.calls) node.seen.add(c.callId); landed = true; });
  }

  it('sends nothing for receipts that settle, far below their most, while it decides', async () => {
    const buyer = buyerWith();
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    const { startsAt } = await chain.getEpochTimes();
    // Two calls of this node's on day 17.5, up to 45.5 TRAC each, settle for 4.55 TRAC each between the two steps.
    spend(0, 2, 455n * TRAC / 10n, startsAt + 17 * DAY + DAY / 2, startsAt + 18 * DAY);
    landsMidDecision(buyer, 0n, 91n * TRAC / 10n);
    await at(18 * DAY);
    const send = vi.spyOn(chain, 'topUpFromWallet');
    await buyer.tick();
    // Read first, they are in neither what landed nor what is held: nothing is due. Counted twice, 76.1 TRAC would go.
    expect(send).not.toHaveBeenCalled();
    expect(alerts).toEqual([]);
  });

  it('counts a receipt that lands between its two steps once, at the next decision', async () => {
    const buyer = buyerWith();
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    const { startsAt } = await chain.getEpochTimes();
    // 40 TRAC landed, and a call of this node's on day 17.5, up to 50 TRAC, whose receipt (50 TRAC) lands between the
    // first decision's two steps.
    spend(0, 1, 50n * TRAC, startsAt + 17 * DAY + DAY / 2, startsAt + 18 * DAY);
    landsMidDecision(buyer, 40n * TRAC, 90n * TRAC);
    await at(18 * DAY);
    const send = vi.spyOn(chain, 'topUpFromWallet');
    await buyer.tick();
    // Not in what was read, and seen land: 55 TRAC of room this time, enough for the call and the lead time.
    expect(send).not.toHaveBeenCalled();
    // The next decision reads it: 5 TRAC of room, less than the call may cost, and a top-up goes.
    await at(18 * DAY + 60);
    await buyer.tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(alerts).toEqual([]);
  });

  it('adds nothing to a budget that lasts, nor without the node’s calls attached, nor with the limit at 0', async () => {
    const buyer = buyerWith();
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    const now = await at(18 * DAY);
    const { startsAt } = await chain.getEpochTimes();
    spend(0, 50, TRAC, startsAt, now);
    const send = vi.spyOn(chain, 'topUpFromWallet');
    await buyer.tick();
    expect(send).not.toHaveBeenCalled();

    spend(0, 41, TRAC, startsAt, now);
    await buyerWith({}, false).tick();
    await store.writePlan(parsePlan(planWire({ topUpLimit: 0 })));
    await buyer.tick();
    expect(send).not.toHaveBeenCalled();
    // Nor once the plan stops renewing.
    await store.writePlan(parsePlan(planWire({ renew: false, renewUntilEpoch: undefined })));
    await buyer.tick();
    expect(send).not.toHaveBeenCalled();
    expect(alerts).toEqual([]);
  });

  it('keep to the plan’s limit after a large call that was never answered, and add nothing with a limit of 0', async () => {
    const buyer = buyerWith();
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    const { startsAt } = await chain.getEpochTimes();
    // One call that may cost 60 of the budget's 100 TRAC and got no answer: it counts in full until the epoch ends,
    // and less than one more of its size is left.
    await at(18 * DAY);
    spend(0, 1, 60n * TRAC, startsAt + 17 * DAY, startsAt + 18 * DAY);
    await store.writePlan(parsePlan(planWire({ topUpLimit: 0 })));
    await buyer.tick();
    expect(await valuesOf()).toEqual([[A, 100n * TRAC]]);
    await store.writePlan(parsePlan(planWire({ topUpLimit: 0.5 })));
    for (let i = 0; i < 4; i++) {
      await buyer.tick();
      const value = (await valuesOf())[0]![1] as bigint;
      expect(value).toBeGreaterThan(100n * TRAC);
      expect(value).toBeLessThanOrEqual(150n * TRAC);
      // Every top-up brings room for one more such call, and each of those fails too.
      spend(0, 1, 60n * TRAC, startsAt + 17 * DAY, startsAt + 18 * DAY);
    }
  });

  it('tops up the running epoch under a plan saved for the next one, and not past the plan’s last epoch', async () => {
    const buyer = buyerWith();
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    const now = await at(18 * DAY);
    const { startsAt } = await chain.getEpochTimes();
    spend(0, 91, TRAC, startsAt, now);
    await store.writePlan(parseStoredPlan({ ...planWire({ topUpLimit: 2 }), fromEpoch: 2 }));
    await buyer.tick();
    expect((await valuesOf())[0]![1]).toBeGreaterThan(100n * TRAC);

    // Epoch 2, funded by hand while the plan ends at epoch 1: no top-up.
    mock.__advanceEpoch();
    const two = await chain.getEpochTimes();
    await store.writePlan(parsePlan(planWire({ renewUntilEpoch: 1 })));
    await buyer.fund({ epoch: 2, source: { kind: 'wallet' }, services: parsePlan(planWire()).services });
    vi.setSystemTime((two.startsAt + 18 * DAY) * 1_000);
    spend(0, 91, TRAC, two.startsAt, two.startsAt + 18 * DAY, 2);
    const send = vi.spyOn(chain, 'topUpFromWallet');
    await buyer.tick();
    expect(send).not.toHaveBeenCalled();
  });

  it('sends one top-up for every budget due, each with its own price cap, though the plan’s has changed', async () => {
    const buyer = buyerWith();
    await store.writePlan(parsePlan(twoServices()));
    await buyer.tick();
    const now = await at(18 * DAY);
    const { startsAt } = await chain.getEpochTimes();
    spend(0, 91, TRAC, startsAt, now);
    // B has under two days left at its rate: it joins A's top-up.
    spend(1, 87, TRAC, startsAt, now);
    const raised = twoServices();
    raised.services = raised.services.map((s) => ({ ...s, maxPricePerUnit: String(5n * CAP) }));
    await store.writePlan(parsePlan(raised));
    const send = vi.spyOn(chain, 'topUpFromWallet');
    await buyer.tick();
    expect(send).toHaveBeenCalledTimes(1);
    const additions = send.mock.calls[0]![1];
    expect(additions.map((b) => [b.serviceId, b.maxPricePerUnit])).toEqual([[A, CAP], [B, CAP]]);
    expect((await chain.getBudgets(subscriptionOf())).map((b) => b.maxPricePerUnit)).toEqual([CAP, CAP]);
    expect(alerts).toEqual([]);
  });

  it('stays within the limit, which the top-ups do not raise, and alerts once when it is reached', async () => {
    const buyer = buyerWith();
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    let now = await at(18 * DAY);
    const { startsAt } = await chain.getEpochTimes();
    spend(0, 91, TRAC, startsAt, now);
    await buyer.tick();
    const first = (await valuesOf())[0]![1] as bigint;
    // A burst then spends all of it: the second top-up is what the limit leaves of 100 TRAC.
    now = await at(18 * DAY + 3_600);
    spend(0, Number((first * 95n) / 100n / TRAC) - 91, TRAC, now - 3_600, now);
    await buyer.tick();
    expect(await valuesOf()).toEqual([[A, 200n * TRAC]]);
    // Spent again: due, with nothing left of the limit.
    now = await at(18 * DAY + 7_200);
    spend(0, 95, TRAC, now - 3_600, now);
    const send = vi.spyOn(chain, 'topUpFromWallet');
    await buyer.tick();
    await buyer.tick();
    expect(send).not.toHaveBeenCalled();
    expect(alerts).toEqual([{ epoch: 1, code: 'TopUpLimitReached', message: expect.stringContaining(`service ${A} reached the plan's limit`) }]);
    // A higher limit lets it go on.
    await store.writePlan(parsePlan(planWire({ topUpLimit: 2 })));
    await buyer.tick();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('never sends twice a top-up whose answer was lost, across a restart, and goes on once the value moves', async () => {
    await store.writePlan(parsePlan(planWire()));
    await buyerWith().tick();
    const now = await at(18 * DAY);
    const { startsAt } = await chain.getEpochTimes();
    spend(0, 91, TRAC, startsAt, now);
    const send = vi.spyOn(chain, 'topUpFromWallet').mockRejectedValueOnce(new Error('socket hang up'));
    await buyerWith().tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(alerts.map((a) => a.code)).toEqual(['Error']);
    expect(alerts[0]!.message).toContain('epoch 1 was not topped up');

    // Restarted: the key is sent, its outcome unknown, so nothing is sent until the value moves; one alert.
    const restarted = buyerWith();
    await restarted.tick();
    await restarted.tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(alerts.map((a) => a.code)).toEqual(['Error', 'TopUpOutcomeUnknown']);
    expect(restarted.topUps.get(1)?.refusal?.code).toBe('TopUpOutcomeUnknown');
    // The plan says so, with no top-up to come until then.
    expect((await planView(buyerWith(), (await store.readPlan())!)).topUps)
      .toMatchObject({ refusal: 'TopUpOutcomeUnknown', services: [{ topUpAt: null }] });

    // A top-up by hand moves it: the next automatic one goes, and the lost one still counts against the limit.
    const lost = JSON.parse((await readFile(join(dir, 'top-ups.jsonl'), 'utf8')).split('\n')[0]!) as { request: string };
    const lostValue = BigInt((JSON.parse(lost.request) as { services: { value: string }[] }).services[0]!.value);
    await restarted.topUp(subscriptionOf(), [{ serviceId: A, serviceClass: 1, value: TRAC, maxPricePerUnit: CAP }]);
    await restarted.tick();
    expect(send).toHaveBeenCalledTimes(3);
    const second = send.mock.calls[2]![1][0]!.value;
    // The limit is the budget's own 100 TRAC, before the first automatic top-up: the one by hand does not raise it.
    expect(lostValue + second).toBe(100n * TRAC);
    // Spent again and due, nothing more goes.
    spend(0, 35, TRAC, startsAt, now);
    await restarted.tick();
    expect(send).toHaveBeenCalledTimes(3);
    expect(alerts.map((a) => a.code)).toEqual(['Error', 'TopUpOutcomeUnknown', 'TopUpLimitReached']);
  });

  it('sees a lost answer whose top-up landed by the value it moved, and sends no other', async () => {
    await store.writePlan(parsePlan(planWire()));
    await buyerWith().tick();
    const now = await at(18 * DAY);
    const { startsAt } = await chain.getEpochTimes();
    spend(0, 91, TRAC, startsAt, now);
    const original = chain.topUpFromWallet.bind(chain);
    const send = vi.spyOn(chain, 'topUpFromWallet').mockImplementationOnce(async (...args) => {
      await original(...args);
      throw new Error('timeout');
    });
    await buyerWith().tick();
    await buyerWith().tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect((await valuesOf())[0]![1]).toBeGreaterThan(160n * TRAC);
    expect(alerts.map((a) => a.code)).toEqual(['Error']);
  });

  it('alerts once when an account refuses the top-up, and sends nothing', async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    await chain.setServiceSpending(accountId, true);
    const { now: t0 } = await chain.getEpochTimes();
    await chain.addBuyer(
      { accountId, buyer: SIGNER.address, maxCostPerEpoch: 100n * TRAC, expiresAt: t0 + 90 * DAY, nonce: await chain.grantNonce(accountId) },
      '0x', '0x',
    );
    const buyer = buyerWith();
    await store.writePlan(parsePlan(planWire({ source: { kind: 'account', accountId: String(accountId) } })));
    await buyer.tick();
    expect(await valuesOf()).toEqual([[A, 100n * TRAC]]);
    const now = await at(18 * DAY);
    const { startsAt } = await chain.getEpochTimes();
    spend(0, 91, TRAC, startsAt, now);
    const send = vi.spyOn(chain, 'topUpFromAccount');
    await buyer.tick();
    await buyer.tick();
    expect(send).not.toHaveBeenCalled();
    expect(alerts).toEqual([{ epoch: 1, code: 'LimitExceeded', message: expect.stringContaining('epoch 1 was not topped up: LimitExceeded(maxCostPerEpoch') }]);
    expect(buyer.topUps.get(1)?.refusal?.code).toBe('LimitExceeded');
  });

  it('tops up a subscription paid from an account only for what is left of its grant, and not in its last 15 minutes', async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    await chain.setServiceSpending(accountId, true);
    const { startsAt } = await chain.getEpochTimes();
    // The grant ends 20 days into the 30-day epoch: its sellers refuse calls from then.
    const grantEnd = startsAt + 20 * DAY;
    await chain.addBuyer(
      { accountId, buyer: SIGNER.address, maxCostPerEpoch: 1_000n * TRAC, expiresAt: grantEnd, nonce: await chain.grantNonce(accountId) },
      '0x', '0x',
    );
    const buyer = buyerWith();
    const plan = parsePlan(planWire({ source: { kind: 'account', accountId: String(accountId) } }));
    await store.writePlan(plan);
    await buyer.tick();
    expect(await valuesOf()).toEqual([[A, 100n * TRAC]]);

    // 18 days in, 91 TRAC spent: due, with calls for 2 more days, not 12.
    const now = await at(18 * DAY);
    spend(0, 91, TRAC, startsAt, now);
    const recent = BigInt(node.calls.filter((c) => c.request.issuedAt >= now - DAY).length) * TRAC;
    const budget = { serviceId: A, value: 100n * TRAC, held: 91n * TRAC, recent, largestCall: TRAC };
    const toGrantEnd = (await expected([budget], undefined, grantEnd)).additions[0]!.value;
    const toEpochEnd = (await expected([budget])).additions[0]!.value;
    expect(toGrantEnd).toBeLessThan(toEpochEnd / 2n);
    const send = vi.spyOn(chain, 'topUpFromAccount');
    await buyer.tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(await valuesOf()).toEqual([[A, 100n * TRAC + toGrantEnd]]);

    // Ten minutes before the grant ends, spent to under one call of its ceiling: due, but nothing is sent, nor alerted.
    const late = await at(20 * DAY - 600);
    spend(0, 15, TRAC, now, late);
    await buyer.tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(alerts).toEqual([]);
    expect((await planView(buyer, plan)).topUps?.services[0]?.topUpAt).toBeNull();
  });

  it('never sends again a top-up the contract refused, across a tick and a restart, until one by hand moves the value', async () => {
    const buyer = buyerWith();
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    const now = await at(18 * DAY);
    const { startsAt } = await chain.getEpochTimes();
    spend(0, 91, TRAC, startsAt, now);
    // The contract refuses it once: sent again, it would go through.
    const iface = new ethers.Interface(['error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)']);
    const data = iface.encodeErrorResult('ERC20InsufficientBalance', [SIGNER.address, 0n, 70n * TRAC]);
    const send = vi.spyOn(chain, 'topUpFromWallet')
      .mockRejectedValueOnce(Object.assign(new Error('execution reverted (unknown custom error)'), { data }));
    await buyer.tick();
    await buyer.tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect(alerts.map((a) => a.code)).toEqual(['ERC20InsufficientBalance']);

    // Restarted, the journal dropping an ended epoch's key as it loads: the refusal is kept, and adds nothing.
    const ended = { type: 'sent', key: 'ended', request: '{"services":[]}', subscriptionId: subscriptionOf(0), epoch: 0, before: {} };
    await appendFile(join(dir, 'top-ups.jsonl'), `${JSON.stringify(ended)}\n`);
    const restarted = buyerWith();
    await restarted.tick();
    expect(send).toHaveBeenCalledTimes(1);
    const records = (await readFile(join(dir, 'top-ups.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line) as { type: string });
    expect(records.map((r) => r.type)).toEqual(['closed']);
    expect((await planView(restarted, (await store.readPlan())!)).topUps?.services[0]).toMatchObject({ toppedUp: '0', topUpAt: null });

    // A top-up by hand moves the value: the automatic ones go on.
    await restarted.topUp(subscriptionOf(), [{ serviceId: A, serviceClass: 1, value: TRAC / 2n, maxPricePerUnit: CAP }]);
    await restarted.tick();
    expect(send).toHaveBeenCalledTimes(3);
    expect((await valuesOf())[0]![1]).toBeGreaterThan(100n * TRAC + TRAC / 2n);
  });

  it('sends nothing more after one that was mined and reverted, and tries again after one the wallet had no gas for', async () => {
    const buyer = buyerWith();
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    const now = await at(18 * DAY);
    spend(0, 91, TRAC, (await chain.getEpochTimes()).startsAt, now);
    const send = vi.spyOn(chain, 'topUpFromWallet')
      .mockRejectedValueOnce(Object.assign(new Error('insufficient funds for gas'), { code: 'INSUFFICIENT_FUNDS' }))
      // As the receipt wait throws it: a receipt, and no revert data.
      .mockRejectedValueOnce(Object.assign(new Error('tx 0xab was mined but reverted (status=0)'), { code: 'CALL_EXCEPTION', receipt: { status: 0, hash: '0xab' } }));
    await buyer.tick();
    await buyer.tick();
    expect(send).toHaveBeenCalledTimes(2);
    await buyer.tick();
    await buyerWith().tick();
    expect(send).toHaveBeenCalledTimes(2);
    expect(alerts.map((a) => a.code)).toEqual(['Error', 'TopUpReverted', 'TopUpReverted']);
    expect((await planView(buyer, (await store.readPlan())!)).topUps).toMatchObject({ refusal: 'TopUpReverted', refusalArgs: ['0xab'] });
  });

  it('sends nothing more once its checks refused it, though the refusal’s cause is gone', async () => {
    const buyer = buyerWith();
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    const now = await at(18 * DAY);
    const { startsAt } = await chain.getEpochTimes();
    spend(0, 91, TRAC, startsAt, now);
    const balances = vi.spyOn(chain, 'getWalletBalances')
      .mockResolvedValue({ eth: 10n ** 18n, trac: 0n } as Awaited<ReturnType<typeof chain.getWalletBalances>>);
    const send = vi.spyOn(chain, 'topUpFromWallet');
    await buyer.tick();
    expect(alerts.map((a) => a.code)).toEqual(['ERC20InsufficientBalance']);
    // The wallet holds TRAC again: nothing goes, from this node or a restarted one, which says so once more.
    balances.mockRestore();
    await buyer.tick();
    await buyerWith().tick();
    expect(send).not.toHaveBeenCalled();
    expect(alerts.map((a) => a.code)).toEqual(['ERC20InsufficientBalance', 'ERC20InsufficientBalance']);
  });
});

describe('the plan’s limit', () => {
  it('is optional, from 0 to 10 with at most four decimals, kept in plan.json and by a plan change, and 0 past the plan’s last epoch', async () => {
    expect(parsePlan(planWire()).topUpLimit).toBeUndefined();
    expect(parsePlan(planWire({ topUpLimit: 2.5 })).topUpLimit).toBe(2.5);
    expect(planToWire(parsePlan(planWire({ topUpLimit: 0 })))).toMatchObject({ topUpLimit: 0 });
    expect(planToWire(parsePlan(planWire()))).not.toHaveProperty('topUpLimit');
    expect(parsePlan(planWire({ topUpLimit: 0.0001 })).topUpLimit).toBe(0.0001);
    expect(parsePlan(planWire({ topUpLimit: 0.29 })).topUpLimit).toBe(0.29);
    // A limit finer than a basis point would be rounded, perhaps up: refused, not rounded.
    for (const bad of [-1, 10.5, Number.NaN, Number.POSITIVE_INFINITY, '1', null, 0.00005, 0.12345, 1e-7]) {
      expect(() => parsePlan({ ...planWire(), topUpLimit: bad as unknown as number })).toThrow(PlanError);
    }
    expect(parseStoredPlan({ ...planWire({ topUpLimit: 3 }), fromEpoch: 2 }).topUpLimit).toBe(3);
    expect(topUpLimitAt(parsePlan(planWire()), 1)).toBe(1);
    expect(topUpLimitAt(parsePlan(planWire({ topUpLimit: 0.5 })), 3)).toBe(0.5);
    expect(topUpLimitAt(parsePlan(planWire()), 4)).toBe(0);
    expect(topUpLimitAt(parsePlan(planWire({ renew: false, renewUntilEpoch: undefined })), 1)).toBe(0);

    const answer = await changePlan(buyerWith(), { plan: planWire({ topUpLimit: 0 }), fromEpoch: 'next' });
    expect((await store.readPlan())?.topUpLimit).toBe(0);
    expect(answer.plan?.topUpLimit).toBe(0);
  });

  it('shows in the plan, with each budget’s top-ups this epoch and when the next is expected', async () => {
    const buyer = buyerWith();
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    const plan = (await store.readPlan())!;
    const now = await at(18 * DAY);
    const { startsAt } = await chain.getEpochTimes();
    // 80 TRAC in 18 days: its 15 left last a little over three days.
    spend(0, 80, TRAC, startsAt, now);
    const view = await planView(buyer, plan);
    expect(view.topUpLimit).toBe(1);
    const shown = view.topUps!;
    expect(shown).toEqual({
      epoch: 1,
      services: [{
        serviceId: A, own: String(100n * TRAC), ownTrac: '100.0', toppedUp: '0', toppedUpTrac: '0.0',
        limit: String(100n * TRAC), limitTrac: '100.0', runsOutAt: expect.any(Number), topUpAt: expect.any(Number),
      }],
    });
    const [budget] = shown.services;
    expect(budget!.runsOutAt! - now).toBeGreaterThan(3 * DAY);
    expect(budget!.runsOutAt! - now).toBeLessThan(4 * DAY);
    expect(budget!.topUpAt).toBe(budget!.runsOutAt! - DAY);
    // With the limit at 0 no top-up comes; without the node's calls, nothing is shown.
    expect((await planView(buyer, parsePlan(planWire({ topUpLimit: 0 })))).topUps?.services[0]?.topUpAt).toBeNull();
    expect(await planView(buyerWith({}, false), plan)).not.toHaveProperty('topUps');

    // A refused top-up is shown with the plan.
    vi.spyOn(chain, 'getWalletBalances').mockResolvedValue({ eth: 10n ** 18n, trac: 0n } as Awaited<ReturnType<typeof chain.getWalletBalances>>);
    spend(0, 12, TRAC, now - 3_600, now);
    await buyer.tick();
    expect((await planView(buyer, plan)).topUps).toMatchObject({ refusal: 'ERC20InsufficientBalance' });
    // And after a restart, from its closed key, with no top-up to come.
    expect((await planView(buyerWith(), plan)).topUps).toMatchObject({ refusal: 'ERC20InsufficientBalance', services: [{ topUpAt: null }] });
  });

  /** Day 18 of the epoch, with the node's calls about to use up its one budget: a top-up is due. */
  async function dueTopUp(buyer: Buyer): Promise<StandingPlan> {
    await store.writePlan(parsePlan(planWire()));
    await buyer.tick();
    const now = await at(18 * DAY);
    const { startsAt } = await chain.getEpochTimes();
    spend(0, 91, TRAC, startsAt, now);
    return (await store.readPlan())!;
  }

  /** A top-up whose answer is lost before it lands: its outcome unknown from the next tick on, until `land` sends it. */
  async function unknownTopUp(buyer: Buyer) {
    const plan = await dueTopUp(buyer);
    const original = chain.topUpFromWallet.bind(chain);
    let land: () => Promise<unknown> = async () => undefined;
    const send = vi.spyOn(chain, 'topUpFromWallet').mockImplementationOnce(async (...args) => {
      land = () => original(...args);
      throw new Error('timeout');
    });
    await buyer.tick();
    await buyer.tick();
    expect((await planView(buyer, plan)).topUps).toMatchObject({ refusal: 'TopUpOutcomeUnknown' });
    return { plan, send, land: () => land() };
  }

  /** A top-up the contract refuses: the wallet holds too little TRAC. */
  async function refusedTopUp(buyer: Buyer) {
    const plan = await dueTopUp(buyer);
    const iface = new ethers.Interface(['error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)']);
    const data = iface.encodeErrorResult('ERC20InsufficientBalance', [SIGNER.address, 0n, 70n * TRAC]);
    const send = vi.spyOn(chain, 'topUpFromWallet')
      .mockRejectedValueOnce(Object.assign(new Error('execution reverted (unknown custom error)'), { data }));
    await buyer.tick();
    expect((await planView(buyer, plan)).topUps).toMatchObject({ refusal: 'ERC20InsufficientBalance' });
    return { plan, send };
  }

  it('drops an unknown outcome from the plan once its top-up lands and nothing is due, and sends no other', async () => {
    const buyer = buyerWith();
    const { plan, send, land } = await unknownTopUp(buyer);
    // It lands, with enough for the rest of the epoch: nothing blocks and nothing is due.
    await land();
    await buyer.tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect((await planView(buyer, plan)).topUps).not.toHaveProperty('refusal');
    // Kept for its alert, which is not raised again.
    expect(buyer.topUps.get(1)).toMatchObject({ refusal: { code: 'TopUpOutcomeUnknown' }, past: true });
    expect(alerts.map((a) => a.code)).toEqual(['Error', 'TopUpOutcomeUnknown']);
  });

  it('keeps an unknown outcome in the plan, and sends nothing, while its top-up has not landed', async () => {
    const buyer = buyerWith();
    const { plan, send } = await unknownTopUp(buyer);
    await buyer.tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect((await planView(buyer, plan)).topUps).toMatchObject({ refusal: 'TopUpOutcomeUnknown', services: [{ topUpAt: null }] });
    expect(buyer.topUps.get(1)).not.toHaveProperty('past');
  });

  it('drops a refusal from the plan once a top-up by hand covers the budget, with nothing more due', async () => {
    const buyer = buyerWith();
    const { plan, send } = await refusedTopUp(buyer);
    // Topped up by hand with 100 TRAC, the budget lasts the epoch.
    await buyer.topUp(subscriptionOf(), [{ serviceId: A, serviceClass: 1, value: 100n * TRAC, maxPricePerUnit: CAP }]);
    await buyer.tick();
    expect(send).toHaveBeenCalledTimes(2);
    expect((await planView(buyer, plan)).topUps).not.toHaveProperty('refusal');
    expect(alerts.map((a) => a.code)).toEqual(['ERC20InsufficientBalance']);
  });

  it('shows the last failure in the plan, though nothing blocks, until the next decision', async () => {
    const buyer = buyerWith();
    const plan = await dueTopUp(buyer);
    // The chain read fails: the top-up waits for the next tick, which nothing blocks.
    vi.spyOn(chain, 'budgetLeft').mockRejectedValueOnce(new Error('rpc unavailable'));
    const send = vi.spyOn(chain, 'topUpFromWallet');
    await buyer.tick();
    expect(send).not.toHaveBeenCalled();
    expect((await planView(buyer, plan)).topUps).toMatchObject({ refusal: 'Error', refusalArgs: ['rpc unavailable'] });
    await buyer.tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect((await planView(buyer, plan)).topUps).not.toHaveProperty('refusal');
  });

  it('keeps a refusal in the plan while it still blocks', async () => {
    const buyer = buyerWith();
    const { plan, send } = await refusedTopUp(buyer);
    await buyer.tick();
    await buyer.tick();
    expect(send).toHaveBeenCalledTimes(1);
    expect((await planView(buyer, plan)).topUps).toMatchObject({ refusal: 'ERC20InsufficientBalance', services: [{ topUpAt: null }] });
    expect(buyer.topUps.get(1)).not.toHaveProperty('past');
  });
});
