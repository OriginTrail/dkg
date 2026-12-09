// SPDX-License-Identifier: Apache-2.0
/**
 * A plan saved from an epoch on, against MockChainAdapter (30-day epochs): the
 * renewal job funds nothing before that epoch, funds it and the ones after as
 * before, and leaves an epoch already funded as it is; a plan without a first
 * epoch is in force at once, as every plan saved before was; the plan's next
 * renewal says the same; `plan.json` keeps the epoch, and a request's is not
 * read; the sellers pinned when it was saved route the calls before that
 * epoch, and its own from it on, each with since when a plan saved for later
 * put them in force; and the wallet's allowance counts only the epochs the
 * plan funds.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, marketplaceChainOf, subscriptionIdOf, type EpochTimes, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import {
  Buyer,
  BuyerStore,
  PlanError,
  parsePlan,
  parseStoredPlan,
  pinnedAt,
  pinnedFromPlan,
  pinnedSinceAt,
  planFunds,
  planToWire,
  planView,
  renewsEpoch,
  upgradeOf,
  type StandingPlan,
  type StandingPlanWire,
} from '../src/index.js';

const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const TRAC = 10n ** 18n;
const DAY = 86_400;
const A = `0x${'0a'.repeat(32)}`;
const B = `0x${'0b'.repeat(32)}`;
const wire = (services = [A], extra: Partial<StandingPlanWire> = {}): StandingPlanWire => ({
  services: services.map((serviceId) => ({ serviceId, serviceClass: 'inference', value: String(10n * TRAC), maxPricePerUnit: '1000' })),
  source: { kind: 'wallet' },
  renew: true,
  renewUntilEpoch: 10,
  ...extra,
});

let dir: string;
let chain: MarketplaceChainAdapter;
let buyer: Buyer;
let times: EpochTimes;
const funded = (epoch: number) => chain.subscriptionExists(subscriptionIdOf(SIGNER.address, epoch));
const servicesOf = async (epoch: number) => (await chain.getBudgets(subscriptionIdOf(SIGNER.address, epoch))).map((b) => b.serviceId);
/** The chain's time `seconds` before the epoch under way ends. */
const before = (seconds: number) => vi.spyOn(chain, 'getEpochTimes').mockResolvedValue({ ...times, now: times.endsAt - seconds });
const from = (epoch: number, services = [A], extra: Partial<StandingPlanWire> = {}): StandingPlan => ({ ...parsePlan(wire(services, extra)), fromEpoch: epoch });
/** `wire([A, B])` with `seller` pinned for `serviceId`. */
const pinning = (serviceId: string, seller: number, extra: Partial<StandingPlanWire> = {}) =>
  ({ ...wire([A, B], extra), services: wire([A, B]).services.map((s) => (s.serviceId === serviceId ? { ...s, pinnedSeller: seller } : s)) });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-plan-from-'));
  chain = marketplaceChainOf(new MockChainAdapter('mock:31337', SIGNER.address))!;
  buyer = new Buyer({ chain, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  times = await chain.getEpochTimes();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("a plan's first epoch", () => {
  it('is kept in plan.json and read back, and a plan without one is in force at once', async () => {
    const plan = from(times.epoch + 1);
    await buyer.store.writePlan(plan);
    expect(JSON.parse(await readFile(join(dir, 'plan.json'), 'utf8'))).toEqual({ ...wire(), fromEpoch: times.epoch + 1 });
    expect(await buyer.store.readPlan()).toEqual(plan);
    expect(planToWire(plan).fromEpoch).toBe(times.epoch + 1);
    // As every plan saved before this was.
    await writeFile(join(dir, 'plan.json'), JSON.stringify(wire()));
    expect((await buyer.store.readPlan())?.fromEpoch).toBeUndefined();
  });

  it("is not read from a request's plan, so PUT /plan saves a plan in force at once", () => {
    expect(parsePlan({ ...wire(), fromEpoch: 5 })).not.toHaveProperty('fromEpoch');
    expect(parseStoredPlan({ ...wire(), fromEpoch: 5 }).fromEpoch).toBe(5);
    for (const bad of [0, -1, 1.5, '5', null]) {
      expect(() => parseStoredPlan({ ...wire(), fromEpoch: bad })).toThrow(PlanError);
    }
  });

  it('keeps the sellers pinned when it was saved, which pin the calls before it, and pins its own from it on', async () => {
    // Saved from epoch 6 on, pinning B's seller 8, while A's seller 3 was pinned.
    const plan: StandingPlan = { ...parseStoredPlan(pinning(B, 8, { fromEpoch: 6 })), pinnedBefore: [{ serviceId: A, seller: 3n }] };
    expect([5, 6, 7].map((e) => pinnedAt(plan, e))).toEqual([[{ serviceId: A, seller: 3n }], [{ serviceId: B, seller: 8n }], [{ serviceId: B, seller: 8n }]]);
    // None pinned before it; a plan in force at once pins its own; no plan pins none.
    expect(pinnedAt(parseStoredPlan(pinning(B, 8, { fromEpoch: 6 })), 5)).toEqual([]);
    expect(pinnedAt(parsePlan(pinning(B, 8)), 1)).toEqual([{ serviceId: B, seller: 8n }]);
    expect(pinnedAt(null, 1)).toEqual([]);
    // Kept in plan.json and read back, and the router's pins come from there.
    await buyer.store.writePlan(plan);
    expect(JSON.parse(await readFile(join(dir, 'plan.json'), 'utf8')).pinnedBefore).toEqual([{ serviceId: A, seller: 3 }]);
    expect(await buyer.store.readPlan()).toEqual(plan);
    const pinned = pinnedFromPlan(buyer.store);
    expect(await Promise.all([pinned(A, 5), pinned(B, 5), pinned(A, 6), pinned(B, 6)])).toEqual([
      { sellers: [3n] }, { sellers: [] }, { sellers: [], since: 6 }, { sellers: [8n], since: 6 },
    ]);
    expect(await pinnedFromPlan(new BuyerStore(join(dir, 'none')))(A, 5)).toEqual({ sellers: [] });
  });

  it('keeps the first epoch of the plan saved for later that put the sellers pinned before it in force, and the router reads it with them', async () => {
    // Saved in epoch 5 from epoch 6, while a plan saved for later from epoch 4 pinned A's seller 3.
    const raw = { ...pinning(B, 8, { fromEpoch: 6 }), pinnedBefore: [{ serviceId: A, seller: 3 }], pinnedSince: 4 };
    const plan = parseStoredPlan(raw);
    expect(plan.pinnedSince).toBe(4);
    expect([3, 5, 6, 7].map((e) => pinnedSinceAt(plan, e))).toEqual([4, 4, 6, 6]);
    // Before a plan saved for later that keeps none, it is the plan in force at once that pinned; and no plan pins none.
    expect([5, 6].map((e) => pinnedSinceAt(parseStoredPlan(pinning(B, 8, { fromEpoch: 6 })), e))).toEqual([undefined, 6]);
    expect(pinnedSinceAt(parsePlan(pinning(B, 8)), 5)).toBeUndefined();
    expect(pinnedSinceAt(null, 5)).toBeUndefined();
    // Kept in plan.json and read back.
    await buyer.store.writePlan(plan);
    expect(JSON.parse(await readFile(join(dir, 'plan.json'), 'utf8')).pinnedSince).toBe(4);
    expect(await buyer.store.readPlan()).toEqual(plan);
    const pinned = pinnedFromPlan(buyer.store);
    expect(await Promise.all([pinned(A, 5), pinned(B, 5), pinned(B, 6)])).toEqual([{ sellers: [3n], since: 4 }, { sellers: [], since: 4 }, { sellers: [8n], since: 6 }]);
    // Not an epoch before the plan's first, it is refused; a request's plan and a plan in force at once read none.
    for (const bad of [0, -1, 1.5, '4', null, 6, 7]) {
      expect(() => parseStoredPlan({ ...raw, pinnedSince: bad }), JSON.stringify(bad)).toThrow(PlanError);
    }
    expect(parsePlan(raw)).not.toHaveProperty('pinnedSince');
    expect(parseStoredPlan({ ...wire(), pinnedSince: 4 })).not.toHaveProperty('pinnedSince');
  });

  it("refuses sellers pinned before it that are not { serviceId, seller }, and reads none from a request's plan or a plan in force at once", () => {
    const at5 = (pinnedBefore: unknown) => parseStoredPlan({ ...wire(), fromEpoch: 5, pinnedBefore });
    const bad = [null, {}, 'A', [null], [{ serviceId: A }], [{ serviceId: '0x0a', seller: 3 }], [{ serviceId: A, seller: 0 }], [{ serviceId: A, seller: '3' }], [{ serviceId: A, seller: 1.5 }]];
    for (const pinnedBefore of bad) expect(() => at5(pinnedBefore), JSON.stringify(pinnedBefore)).toThrow(PlanError);
    expect(at5([{ serviceId: A.toUpperCase().replace('0X', '0x'), seller: 3 }]).pinnedBefore).toEqual([{ serviceId: A, seller: 3n }]);
    expect(parsePlan({ ...wire(), fromEpoch: 5, pinnedBefore: [{ serviceId: A, seller: 3 }] })).not.toHaveProperty('pinnedBefore');
    expect(parseStoredPlan({ ...wire(), pinnedBefore: [{ serviceId: A, seller: 3 }] })).not.toHaveProperty('pinnedBefore');
  });

  it('bounds the epochs the plan funds, from its first through its last, while it renews', () => {
    const plan = from(5, [A], { renewUntilEpoch: 7 });
    expect([4, 5, 6, 7, 8].map((e) => planFunds(plan, e))).toEqual([false, true, true, true, false]);
    expect(planFunds(parsePlan(wire()), 1)).toBe(true);
    expect(planFunds(parsePlan(wire([A], { renew: false, renewUntilEpoch: undefined })), 1)).toBe(false);
    // The epoch under way only while enough of it is left, as before.
    const plan2 = parsePlan(wire());
    expect(renewsEpoch(plan2, times.epoch, { ...times, now: times.endsAt - 8 * DAY })).toBe(true);
    expect(renewsEpoch(plan2, times.epoch, { ...times, now: times.endsAt - 7 * DAY })).toBe(false);
    expect(renewsEpoch(plan2, times.epoch + 1, { ...times, now: times.endsAt - 60 })).toBe(true);
  });

  it('decides what a funded epoch gets: what it lacks under a plan in force at once, nothing under a plan from an epoch on', () => {
    const stored = [{ serviceId: A.toUpperCase().replace('0X', '0x') }];
    expect(upgradeOf(parsePlan(wire([A, B])), stored).map((s) => s.serviceId)).toEqual([B]);
    expect(upgradeOf(from(times.epoch, [A, B]), stored)).toEqual([]);
  });
});

describe('the renewal job under a plan from the next epoch', () => {
  it('pays nothing for the epoch under way, and funds the next within the prefund lead', async () => {
    const sends = vi.spyOn(chain, 'fundFromWallet');
    await buyer.store.writePlan(from(times.epoch + 1));
    await buyer.tick();
    expect(await funded(times.epoch)).toBe(false);
    expect(sends).not.toHaveBeenCalled();
    before(3_600);
    await buyer.tick();
    expect(await funded(times.epoch)).toBe(false);
    expect(await funded(times.epoch + 1)).toBe(true);
    expect(sends).toHaveBeenCalledTimes(1);
  });

  it('leaves an epoch already funded as it is, where a plan in force at once adds what it lacks', async () => {
    await buyer.fund({ epoch: times.epoch + 1, source: { kind: 'wallet' }, services: parsePlan(wire()).services });
    const topUps = vi.spyOn(chain, 'topUpFromWallet');
    await buyer.store.writePlan(from(times.epoch + 1, [A, B]));
    before(3_600);
    await buyer.tick();
    expect(await servicesOf(times.epoch + 1)).toEqual([A]);
    expect(topUps).not.toHaveBeenCalled();
    // The same plan in force at once, as PUT /plan saves it: the funded epoch gets what it lacks.
    await buyer.store.writePlan(parsePlan(wire([A, B])));
    await buyer.tick();
    expect(await servicesOf(times.epoch + 1)).toEqual([A, B]);
    expect(topUps).toHaveBeenCalledTimes(1);
    // The epoch under way had too little left for either.
    expect(await funded(times.epoch)).toBe(false);
  });

  it('funds its first epoch once it is under way, as before', async () => {
    await buyer.store.writePlan(from(times.epoch + 1));
    vi.spyOn(chain, 'getEpochTimes').mockResolvedValue({
      epoch: times.epoch + 1, startsAt: times.endsAt, endsAt: times.endsAt + 30 * DAY, now: times.endsAt + DAY,
    });
    await buyer.tick();
    expect(await funded(times.epoch + 1)).toBe(true);
  });

  it("raises the wallet's allowance by the epochs the plan funds from its first, not before", async () => {
    const approve = vi.spyOn(chain, 'approveServiceSubscriptionsWallet');
    await buyer.store.writePlan(from(times.epoch + 2, [A], { renewUntilEpoch: times.epoch + 3 }));
    await buyer.fund({ epoch: times.epoch, source: { kind: 'wallet' }, services: parsePlan(wire()).services });
    // Two epochs of the plan (its first and its last), where a plan in force at once would count four.
    expect(approve).toHaveBeenLastCalledWith(20n * TRAC, { from: SIGNER.address });
  });
});

describe("the plan's next renewal", () => {
  it('is the next epoch for a plan from it, and names its first epoch', async () => {
    const view = await planView(buyer, from(times.epoch + 1));
    expect(view).toMatchObject({ fromEpoch: times.epoch + 1, next: { epoch: times.epoch + 1, at: times.endsAt - 7_200 } });
    // In force at once: the epoch under way, with enough of it left.
    const now = await planView(buyer, parsePlan(wire()));
    expect(now.next?.epoch).toBe(times.epoch);
    expect(now).not.toHaveProperty('fromEpoch');
    // A plan whose first epoch is past the next has none yet.
    expect((await planView(buyer, from(times.epoch + 2))).next).toBeUndefined();
  });
});
