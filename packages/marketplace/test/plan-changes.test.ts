// SPDX-License-Identifier: Apache-2.0
/**
 * A plan change against MockChainAdapter: a plan saved from an epoch after the
 * running one pays nothing now; one from the running epoch or before, an
 * addition without a key, and one for an epoch that is not the running one,
 * are refused before anything is sent or written, so a retry never pays an
 * addition twice; an addition is a top-up of the running epoch,
 * sent once per key and before the plan is written, and named with what it
 * paid, by a repeat of its key too; a plan that cannot be written after it is
 * refused, retryable, naming its transaction, and a retry with its key in a
 * later epoch, after a restart, sends and writes nothing; so is an addition
 * whose answer cannot be recorded, writing no plan, and a retry with its key
 * after a restart saves the plan, paying nothing twice, while one whose
 * sending cannot be recorded sends nothing; a change made is
 * answered as made when reading it back fails; the plan saved keeps the
 * sellers pinned in the running epoch, so its calls keep to them until the
 * plan starts, and since when a plan saved for later put them in force, so
 * the router keeps or leaves its seller as before; a stored plan that cannot
 * be read is replaced, pinning
 * none, and an addition over it approves what it pays when the wallet's
 * allowance is short, while one the store fails to read sends nothing; a change and the renewal job
 * decide one at a time, and the job reads the budgets once the payments before
 * it are done, so nothing is added twice nor on the plan a change replaces; a
 * plan put in force at once while a change is under way is saved after it,
 * replacing its plan, so the change saves none over it with the pins it read
 * before; and a request is read with its epochs against the running one.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, marketplaceChainOf, subscriptionIdOf, type EpochTimes, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { Buyer, BuyerStore, Journal, PlanError, changePlan, parsePlan, parsePlanChange, pinnedFromPlan, refusalOf, savePlan, type StandingPlanWire } from '../src/index.js';

const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const TRAC = 10n ** 18n;
const DAY = 86_400;
const A = `0x${'0a'.repeat(32)}`;
const B = `0x${'0b'.repeat(32)}`;
const KEY = '7d1f0c64-2b9e-4f5a-9c3d-1e2f3a4b5c6d';
const service = (serviceId: string, trac: bigint) => ({ serviceId, serviceClass: 'inference', value: String(trac * TRAC), maxPricePerUnit: '1000' });
const plan = (extra: Partial<StandingPlanWire> = {}) => ({ services: [service(A, 10n), service(B, 5n)], source: { kind: 'wallet' }, renew: true, renewUntilEpoch: 20, ...extra });
/** `plan()` with `seller` pinned for `serviceId`. */
const pinning = (serviceId: string, seller: number) =>
  ({ ...plan(), services: [service(A, 10n), service(B, 5n)].map((s) => (s.serviceId === serviceId ? { ...s, pinnedSeller: seller } : s)) });

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let buyer: Buyer;
let times: EpochTimes;
const budgetOf = async (serviceId: string, epoch = times.epoch) =>
  (await chain.getBudgets(subscriptionIdOf(SIGNER.address, epoch))).find((b) => b.serviceId.toLowerCase() === serviceId)?.value ?? 0n;
const stored = async () => JSON.parse(await readFile(join(dir, 'plan.json'), 'utf8').catch(() => 'null'));
const refusal = (promise: Promise<unknown>) => promise.then(() => null, (err: unknown) => refusalOf(err));
/** A buyer started afresh on the same store, as after a restart. */
const restarted = () => new Buyer({ chain, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-plan-changes-'));
  mock = new MockChainAdapter('mock:31337', SIGNER.address);
  chain = marketplaceChainOf(mock)!;
  buyer = new Buyer({ chain, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  times = await chain.getEpochTimes();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('parsePlanChange', () => {
  it('reads the plan, its first epoch, the addition and the key, epochs against the running one', () => {
    expect(parsePlanChange({ plan: plan(), fromEpoch: 'next', addNow: { epoch: 'current', services: [service(B, 1n)] }, idempotencyKey: KEY }, 7)).toMatchObject({
      fromEpoch: 8, addNow: { epoch: 7, services: [{ serviceId: B, value: TRAC }] }, idempotencyKey: KEY, plan: { renew: true, renewUntilEpoch: 20 },
    });
    expect(parsePlanChange({ plan: plan(), fromEpoch: 9 }, 7)).toEqual(expect.not.objectContaining({ addNow: expect.anything() }));
    expect(parsePlanChange({ plan: plan(), fromEpoch: '9' }, 7).fromEpoch).toBe(9);
  });

  it('refuses a body that is not a plan change, saying what is wrong', () => {
    const bad: Array<[unknown, string]> = [
      [[], 'the body must be a JSON object'],
      [{ fromEpoch: 'next' }, 'plan must be'],
      [{ plan: plan(), fromEpoch: 'later' }, 'fromEpoch must be next or an epoch number'],
      [{ plan: plan(), fromEpoch: 0 }, 'fromEpoch must be'],
      [{ plan: plan(), fromEpoch: 'next', addNow: [] }, 'addNow must be { epoch, services }'],
      [{ plan: plan(), fromEpoch: 'next', addNow: { epoch: 'then', services: [service(B, 1n)] } }, 'addNow.epoch must be'],
      [{ plan: plan(), fromEpoch: 'next', addNow: { epoch: 'current', services: [] } }, 'services must be a non-empty array'],
      [{ plan: plan(), fromEpoch: 'next', idempotencyKey: 'has space' }, 'idempotencyKey must be'],
      [{ plan: plan(), fromEpoch: 'next', addNow: { epoch: 'current', services: [service(B, 1n)] }, idempotencyKey: '' }, 'idempotencyKey must be'],
      [{ plan: plan(), fromEpoch: 'next', idempotencyKey: 7 }, 'idempotencyKey must be'],
      [{ plan: { ...plan(), renew: 'yes' }, fromEpoch: 'next' }, 'renew must be true or false'],
    ];
    for (const [body, message] of bad) {
      expect(() => parsePlanChange(body, 7), JSON.stringify(body)).toThrow(PlanError);
      expect(() => parsePlanChange(body, 7)).toThrow(message);
    }
  });
});

describe('changePlan', () => {
  it('saves a plan from the next epoch, paying nothing now, and answers it with its schedule', async () => {
    const sends = [vi.spyOn(chain, 'fundFromWallet'), vi.spyOn(chain, 'topUpFromWallet'), vi.spyOn(chain, 'approveServiceSubscriptionsWallet')];
    const answer = await changePlan(buyer, { plan: plan(), fromEpoch: 'next' });
    expect(answer).toMatchObject({
      fromEpoch: times.epoch + 1,
      plan: { fromEpoch: times.epoch + 1, renewUntilEpoch: 20, next: { epoch: times.epoch + 1 } },
      schedule: { epoch: times.epoch, fromEpoch: times.epoch + 1, steps: [{ fromEpoch: times.epoch + 1, toEpoch: 20, state: 'scheduled' }, { fromEpoch: 21, state: 'none' }] },
    });
    expect(answer).not.toHaveProperty('addedNow');
    expect((await stored()).fromEpoch).toBe(times.epoch + 1);
    for (const send of sends) expect(send).not.toHaveBeenCalled();
    // The job then pays nothing for the epoch under way.
    await buyer.tick();
    expect(await chain.subscriptionExists(subscriptionIdOf(SIGNER.address, times.epoch))).toBe(false);
  });

  it('refuses a first epoch at or before the running one, and an addition for another epoch, sending and writing nothing', async () => {
    await buyer.fund({ epoch: times.epoch, source: { kind: 'wallet' }, services: [{ serviceId: A, serviceClass: 1, value: TRAC, maxPricePerUnit: 1000n }] });
    const topUps = vi.spyOn(chain, 'topUpFromWallet');
    expect(await refusal(changePlan(buyer, { plan: plan(), fromEpoch: 'current' }))).toEqual({ code: 'PlanStartsInRunningEpoch', args: [String(times.epoch)] });
    expect(await refusal(changePlan(buyer, { plan: plan(), fromEpoch: 'next', addNow: { epoch: times.epoch + 1, services: [service(B, 1n)] }, idempotencyKey: KEY })))
      .toEqual({ code: 'EpochStarted', args: [String(times.epoch + 1)] });
    expect(topUps).not.toHaveBeenCalled();
    expect(await stored()).toBeNull();
  });

  it('saves with the plan the sellers pinned in the running epoch, so its calls keep to them until the plan starts', async () => {
    const pins = pinnedFromPlan(buyer.store);
    const pinned = async (serviceId: string, epoch: number) => (await pins(serviceId, epoch)).sellers;
    // A first plan: none was pinned before it.
    await changePlan(buyer, { plan: pinning(B, 8), fromEpoch: 'next' });
    expect(await stored()).not.toHaveProperty('pinnedBefore');
    expect([await pinned(B, times.epoch), await pinned(B, times.epoch + 1)]).toEqual([[], [8n]]);
    // The plan in force at once pins A's seller 3; a change from the next epoch pins B's seller 8 instead.
    await buyer.store.writePlan(parsePlan(pinning(A, 3)));
    await changePlan(buyer, { plan: pinning(B, 8), fromEpoch: 'next' });
    expect((await stored()).pinnedBefore).toEqual([{ serviceId: A, seller: 3 }]);
    expect([await pinned(A, times.epoch), await pinned(B, times.epoch)]).toEqual([[3n], []]);
    expect([await pinned(A, times.epoch + 1), await pinned(B, times.epoch + 1)]).toEqual([[], [8n]]);
    // Another change in the epoch keeps A's seller 3, pinned by the plan in force, not B's of the change it replaces.
    await changePlan(buyer, { plan: pinning(A, 9), fromEpoch: times.epoch + 2 });
    expect((await stored()).pinnedBefore).toEqual([{ serviceId: A, seller: 3 }]);
    expect([await pinned(A, times.epoch + 1), await pinned(A, times.epoch + 2)]).toEqual([[3n], [9n]]);
  });

  it('leaves the pins of the running epoch as they were, and since when a plan saved for later put them in force, whatever plan is stored', async () => {
    const pinned = pinnedFromPlan(buyer.store);
    // Epoch 5 is under way.
    const running = 5;
    vi.spyOn(chain, 'getEpochTimes').mockResolvedValue({ ...times, epoch: running });
    const pinsA3 = [{ serviceId: A, seller: 3 }];
    // What is stored, and the pins and since when the change keeps.
    const before: Array<[string, object | null, { pinnedBefore?: object[]; pinnedSince?: number }]> = [
      ['no plan', null, {}],
      ['a plan in force at once', pinning(A, 3), { pinnedBefore: pinsA3 }],
      ['a plan saved for later, from epoch 4', { ...pinning(A, 3), fromEpoch: 4 }, { pinnedBefore: pinsA3, pinnedSince: 4 }],
      ['a plan saved for later, from epoch 4, pinning none', { ...plan(), fromEpoch: 4 }, { pinnedSince: 4 }],
      ['a plan saved for later, from epoch 7, over one from epoch 3', { ...pinning(A, 9), fromEpoch: 7, pinnedBefore: pinsA3, pinnedSince: 3 }, { pinnedBefore: pinsA3, pinnedSince: 3 }],
      ['a plan saved for later, from epoch 7, over a plan in force at once', { ...pinning(A, 9), fromEpoch: 7, pinnedBefore: pinsA3 }, { pinnedBefore: pinsA3 }],
    ];
    for (const [what, was, kept] of before) {
      if (was) await writeFile(join(dir, 'plan.json'), JSON.stringify(was));
      else await rm(join(dir, 'plan.json'), { force: true });
      const pinsNow = async () => [await pinned(A, running), await pinned(B, running)];
      const pins = await pinsNow();
      await changePlan(buyer, { plan: pinning(B, 5), fromEpoch: 'next' });
      expect(await pinsNow(), what).toEqual(pins);
      const saved = await stored();
      expect(saved.fromEpoch, what).toBe(running + 1);
      expect({ pinnedBefore: saved.pinnedBefore, pinnedSince: saved.pinnedSince }, what).toEqual({ pinnedBefore: kept.pinnedBefore, pinnedSince: kept.pinnedSince });
    }
  });

  it('replaces a stored plan it cannot read, pinning none, and sends and writes nothing when the store fails to read', async () => {
    for (const unreadable of ['{', JSON.stringify({ renew: 'yes' })]) {
      await writeFile(join(dir, 'plan.json'), unreadable);
      await changePlan(buyer, { plan: plan(), fromEpoch: 'next' });
      expect(await stored(), unreadable).toMatchObject({ fromEpoch: times.epoch + 1, renewUntilEpoch: 20 });
      expect(await stored(), unreadable).not.toHaveProperty('pinnedBefore');
    }
    await buyer.fund({ epoch: times.epoch, source: { kind: 'wallet' }, services: [{ serviceId: A, serviceClass: 1, value: TRAC, maxPricePerUnit: 1000n }] });
    const topUps = vi.spyOn(chain, 'topUpFromWallet');
    vi.spyOn(buyer.store, 'readPlan').mockRejectedValueOnce(Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' }));
    const request = { plan: plan({ renewUntilEpoch: 30 }), fromEpoch: 'next', addNow: { epoch: times.epoch, services: [service(B, 1n)] }, idempotencyKey: KEY };
    await expect(changePlan(buyer, request)).rejects.toThrow('EIO');
    expect(topUps).not.toHaveBeenCalled();
    expect((await stored()).renewUntilEpoch).toBe(20);
  });

  it('adds to the running epoch over a stored plan it cannot read, approving the wallet for the addition it lacks the allowance for', async () => {
    await buyer.fund({ epoch: times.epoch, source: { kind: 'wallet' }, services: [{ serviceId: A, serviceClass: 1, value: TRAC, maxPricePerUnit: 1000n }] });
    // The funding used what the wallet approved.
    expect(await chain.getServiceSubscriptionsWalletAllowance(SIGNER.address)).toBe(0n);
    const approve = vi.spyOn(chain, 'approveServiceSubscriptionsWallet');
    for (const [i, unreadable] of ['{', JSON.stringify({ renew: 'yes' })].entries()) {
      await writeFile(join(dir, 'plan.json'), unreadable);
      // Two additions: a key of its own each.
      const answer = await changePlan(buyer, { plan: plan(), fromEpoch: 'next', addNow: { epoch: times.epoch, services: [service(B, 1n)] }, idempotencyKey: `${KEY}.${i}` });
      expect(answer.addedNow, unreadable).toMatchObject({ epoch: times.epoch, cost: String(TRAC) });
      expect(approve, unreadable).toHaveBeenLastCalledWith(TRAC, { from: SIGNER.address });
      expect(await stored(), unreadable).toMatchObject({ fromEpoch: times.epoch + 1 });
    }
    expect(await budgetOf(B)).toBe(2n * TRAC);
  });

  it('adds to the running epoch first when asked, once per key, then saves the plan', async () => {
    await buyer.fund({ epoch: times.epoch, source: { kind: 'wallet' }, services: [{ serviceId: A, serviceClass: 1, value: TRAC, maxPricePerUnit: 1000n }] });
    const topUps = vi.spyOn(chain, 'topUpFromWallet');
    const request = { plan: plan(), fromEpoch: 'next', addNow: { epoch: times.epoch, services: [service(B, 2n)] }, idempotencyKey: KEY };
    const first = await changePlan(buyer, request);
    expect(first.addedNow).toEqual({ epoch: times.epoch, txHash: expect.stringMatching(/^0x[0-9a-f]+$/), cost: String(2n * TRAC), costTrac: '2.0' });
    expect(await changePlan(buyer, request)).toMatchObject({ addedNow: first.addedNow });
    expect(topUps).toHaveBeenCalledTimes(1);
    expect(await budgetOf(B)).toBe(2n * TRAC);
    expect((await stored()).fromEpoch).toBe(times.epoch + 1);
    // Another addition needs a key of its own: without one it is refused before anything is sent.
    const { idempotencyKey: _key, ...unkeyed } = request;
    expect(await refusal(changePlan(buyer, unkeyed))).toEqual({ code: 'IdempotencyKeyRequired', args: [] });
    expect(topUps).toHaveBeenCalledTimes(1);
    expect((await changePlan(buyer, { ...request, idempotencyKey: `${KEY}.2` })).addedNow).toMatchObject({ epoch: times.epoch, cost: String(2n * TRAC) });
    expect(topUps).toHaveBeenCalledTimes(2);
    expect(await budgetOf(B)).toBe(4n * TRAC);
  });

  it("names an account's cost of an addition with its discount", async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    await chain.setServiceSpending(accountId, true);
    await chain.addBuyer({ accountId, buyer: SIGNER.address, maxCostPerEpoch: 1_000n * TRAC, expiresAt: times.now + 90 * DAY, nonce: await chain.grantNonce(accountId) }, '0x', '0x');
    await buyer.fund({ epoch: times.epoch, source: { kind: 'account', accountId }, services: [{ serviceId: A, serviceClass: 1, value: TRAC, maxPricePerUnit: 1000n }] });
    const { cost } = await chain.previewCost(accountId, 2n * TRAC);
    const answer = await changePlan(buyer, { plan: plan(), fromEpoch: 'next', addNow: { epoch: 'current', services: [service(B, 2n)] }, idempotencyKey: KEY });
    expect(answer.addedNow).toMatchObject({ cost: String(cost) });
    expect(cost).toBeLessThan(2n * TRAC);
  });

  it("names what a keyed addition paid when an account's funding of the epoch, waiting before it in the queue, lands first", async () => {
    const { accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC);
    await chain.setServiceSpending(accountId, true);
    await chain.addBuyer({ accountId, buyer: SIGNER.address, maxCostPerEpoch: 1_000n * TRAC, expiresAt: times.now + 90 * DAY, nonce: await chain.grantNonce(accountId) }, '0x', '0x');
    // The account's funding of the running epoch is held in the buyer's queue, about to be sent.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const fundFromAccount = chain.fundFromAccount.bind(chain);
    vi.spyOn(chain, 'fundFromAccount').mockImplementationOnce(async (...args) => { await held; return fundFromAccount(...args); });
    const funding = buyer.fund({ epoch: times.epoch, source: { kind: 'account', accountId }, services: [{ serviceId: A, serviceClass: 1, value: TRAC, maxPricePerUnit: 1000n }] });
    const topUps = vi.spyOn(chain, 'topUpFromAccount');
    const request = { plan: plan(), fromEpoch: 'next', addNow: { epoch: 'current', services: [service(B, 2n)] }, idempotencyKey: KEY };
    const changing = changePlan(buyer, request);
    // The change comes while the epoch has no subscription yet, and its addition waits behind the funding.
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await funding;
    const { addedNow } = await changing;
    // The addition went from the account the epoch was funded from, at its discount.
    const { cost } = await chain.previewCost(accountId, 2n * TRAC);
    expect(cost).toBeLessThan(2n * TRAC);
    expect(addedNow).toEqual({ epoch: times.epoch, txHash: expect.stringMatching(/^0x[0-9a-f]+$/), cost: String(cost), costTrac: ethers.formatEther(cost) });
    // A repeat of its key, and one after a restart, name what it paid, sending nothing.
    expect((await changePlan(buyer, request)).addedNow).toEqual(addedNow);
    expect((await changePlan(restarted(), request)).addedNow).toEqual(addedNow);
    expect(topUps).toHaveBeenCalledTimes(1);
  });

  it('names for a repeat of a key recorded before keys kept a cost what a top-up of its subscription costs now', async () => {
    await buyer.fund({ epoch: times.epoch, source: { kind: 'wallet' }, services: [{ serviceId: A, serviceClass: 1, value: TRAC, maxPricePerUnit: 1000n }] });
    const request = { plan: plan(), fromEpoch: 'next', addNow: { epoch: 'current', services: [service(B, 2n)] }, idempotencyKey: KEY };
    const { addedNow } = await changePlan(buyer, request);
    // The key's record as a node wrote it before keys kept a cost.
    const journal = join(dir, 'top-ups.jsonl');
    const records = (await readFile(journal, 'utf8')).trim().split('\n').map((line) => {
      const { cost: _cost, ...record } = JSON.parse(line);
      return JSON.stringify(record);
    });
    await writeFile(journal, `${records.join('\n')}\n`);
    const topUps = vi.spyOn(chain, 'topUpFromWallet');
    expect((await changePlan(restarted(), request)).addedNow).toEqual(addedNow);
    expect(topUps).not.toHaveBeenCalled();
  });

  it('refuses an addition to an epoch that has no subscription, as a top-up is refused, and writes nothing', async () => {
    expect((await refusal(changePlan(buyer, { plan: plan(), fromEpoch: 'next', addNow: { epoch: 'current', services: [service(B, 1n)] }, idempotencyKey: KEY })))?.code)
      .toBe('SubscriptionNotFound');
    expect(await stored()).toBeNull();
  });

  it('refuses, retryable, a plan it cannot write, naming what was added, and a retry with the key pays nothing twice', async () => {
    await buyer.fund({ epoch: times.epoch, source: { kind: 'wallet' }, services: [{ serviceId: A, serviceClass: 1, value: TRAC, maxPricePerUnit: 1000n }] });
    const topUps = vi.spyOn(chain, 'topUpFromWallet');
    const write = vi.spyOn(buyer.store, 'writePlan').mockRejectedValueOnce(new Error('ENOSPC: no space left on device'));
    const request = { plan: plan(), fromEpoch: 'next', addNow: { epoch: 'current', services: [service(B, 2n)] }, idempotencyKey: KEY };
    const failed = await refusal(changePlan(buyer, request));
    expect(failed).toEqual({ code: 'PlanNotSaved', args: [String(times.epoch), expect.stringMatching(/^0x[0-9a-f]+$/)] });
    expect(await stored()).toBeNull();
    const retried = await changePlan(buyer, request);
    expect(retried.addedNow?.txHash).toBe(failed!.args[1]);
    expect(topUps).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledTimes(2);
    expect((await stored()).fromEpoch).toBe(times.epoch + 1);
    // Nothing added: the refusal names nothing.
    write.mockRejectedValueOnce(new Error('EACCES'));
    expect(await refusal(changePlan(buyer, { plan: plan(), fromEpoch: 'next' }))).toEqual({ code: 'PlanNotSaved', args: [] });
  });

  it('refuses, retryable, an addition it sent but could not record, writing no plan, and a retry with the key pays nothing twice', async () => {
    await buyer.fund({ epoch: times.epoch, source: { kind: 'wallet' }, services: [{ serviceId: A, serviceClass: 1, value: TRAC, maxPricePerUnit: 1000n }] });
    const topUps = vi.spyOn(chain, 'topUpFromWallet');
    const writes = vi.spyOn(BuyerStore.prototype, 'writePlan');
    // The top-ups' journal refuses the records of one kind, as a full disk would.
    let failing: 'sent' | 'done' | undefined = 'sent';
    const append = Journal.prototype.append;
    vi.spyOn(Journal.prototype, 'append').mockImplementation(function (this: Journal<unknown>, entry: unknown) {
      if ((entry as { type?: string }).type === failing) return Promise.reject(new Error('ENOSPC: no space left on device'));
      return append.call(this, entry);
    });
    const request = { plan: plan(), fromEpoch: 'next', addNow: { epoch: 'current', services: [service(B, 2n)] }, idempotencyKey: KEY };
    // Its sending not recorded, nothing is sent: the change fails as it is, naming no addition.
    const unsent = await changePlan(buyer, request).catch((err: unknown) => err);
    expect(unsent).toMatchObject({ message: 'ENOSPC: no space left on device' });
    expect(refusalOf(unsent)).toBeNull();
    expect(topUps).not.toHaveBeenCalled();
    // Sent, and its answer not recorded: refused, retryable, naming its transaction, and no plan written.
    failing = 'done';
    expect(await refusal(changePlan(buyer, request))).toEqual({ code: 'PlanNotSaved', args: [String(times.epoch), expect.stringMatching(/^0x[0-9a-f]+$/)] });
    expect(topUps).toHaveBeenCalledTimes(1);
    expect(await budgetOf(B)).toBe(2n * TRAC);
    // A retry after a restart finds it on chain and sends nothing; its answer still not recorded, it names no transaction.
    expect(await refusal(changePlan(restarted(), request))).toEqual({ code: 'PlanNotSaved', args: [String(times.epoch)] });
    expect(writes).not.toHaveBeenCalled();
    expect(await stored()).toBeNull();
    // Once its answer is recorded, a retry after a restart saves the plan, naming what it paid, and pays nothing twice.
    failing = undefined;
    expect((await changePlan(restarted(), request)).addedNow).toEqual({ epoch: times.epoch, txHash: null, cost: String(2n * TRAC), costTrac: '2.0' });
    expect(writes).toHaveBeenCalledTimes(1);
    expect((await stored()).fromEpoch).toBe(times.epoch + 1);
    expect(topUps).toHaveBeenCalledTimes(1);
    expect(await budgetOf(B)).toBe(2n * TRAC);
  });

  it('refuses an addition without a key before sending or writing anything, so no retry of it can pay twice', async () => {
    await buyer.fund({ epoch: times.epoch, source: { kind: 'wallet' }, services: [{ serviceId: A, serviceClass: 1, value: TRAC, maxPricePerUnit: 1000n }] });
    const topUps = vi.spyOn(chain, 'topUpFromWallet');
    // The plan cannot be written, as above, where a keyed addition is then refused, retryable.
    const write = vi.spyOn(buyer.store, 'writePlan').mockRejectedValue(new Error('ENOSPC: no space left on device'));
    const request = { plan: plan(), fromEpoch: 'next', addNow: { epoch: 'current', services: [service(B, 2n)] } };
    // Sent, and sent again as a retry would be: refused each time, before the top-up and the plan's write.
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await refusal(changePlan(buyer, request))).toEqual({ code: 'IdempotencyKeyRequired', args: [] });
    }
    expect(topUps).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(await budgetOf(B)).toBe(0n);
    expect(await stored()).toBeNull();
    // A change without an addition needs no key.
    write.mockRestore();
    expect((await changePlan(buyer, { plan: plan(), fromEpoch: 'next' })).fromEpoch).toBe(times.epoch + 1);
    expect((await stored()).fromEpoch).toBe(times.epoch + 1);
    expect(topUps).not.toHaveBeenCalled();
  });

  it('answers a change it made as made, naming its transaction and cost, when reading back the plan and its schedule fails', async () => {
    await buyer.fund({ epoch: times.epoch, source: { kind: 'wallet' }, services: [{ serviceId: A, serviceClass: 1, value: TRAC, maxPricePerUnit: 1000n }] });
    const write = buyer.store.writePlan.bind(buyer.store);
    let timedOut: { mockRestore(): void }[] = [];
    // Once the plan is written, the chain's reads time out.
    vi.spyOn(buyer.store, 'writePlan').mockImplementation(async (saved) => {
      await write(saved);
      const timeout = new Error('timeout');
      timedOut = [vi.spyOn(chain, 'getEpochTimes').mockRejectedValue(timeout), vi.spyOn(chain, 'getSubscription').mockRejectedValue(timeout)];
    });
    const request = { plan: plan(), fromEpoch: 'next', addNow: { epoch: 'current', services: [service(B, 2n)] }, idempotencyKey: KEY };
    const made = { plan: null, fromEpoch: times.epoch + 1, schedule: null, addedNow: { epoch: times.epoch, txHash: expect.stringMatching(/^0x[0-9a-f]+$/), cost: String(2n * TRAC), costTrac: '2.0' } };
    // Its cost is what its top-up paid, kept with the key: no read of the chain names it.
    const first = await changePlan(buyer, request);
    expect(first).toEqual(made);
    expect(await budgetOf(B)).toBe(2n * TRAC);
    expect((await stored()).fromEpoch).toBe(times.epoch + 1);
    // A repeat, as a caller that lost that answer sends it, names the same and pays nothing twice.
    for (const read of timedOut) read.mockRestore();
    expect(await changePlan(buyer, request)).toEqual({ ...made, addedNow: first.addedNow });
    expect(await budgetOf(B)).toBe(2n * TRAC);
  });

  describe('a retry with the key after the epoch rolls over and the node restarts', () => {
    // As `dkg marketplace plan set --add-now --key` sends it: its epochs named against the running one.
    const request = () => ({ plan: plan(), fromEpoch: 'next', addNow: { epoch: 'current', services: [service(B, 2n)] }, idempotencyKey: KEY });
    const onlyA = [{ serviceId: A, serviceClass: 1, value: TRAC, maxPricePerUnit: 1000n }];

    /** The addition sent in the running epoch and the plan not written; then the next epoch, a buyer started afresh, and the retry. */
    async function retriedInTheNextEpoch() {
      vi.spyOn(buyer.store, 'writePlan').mockRejectedValueOnce(new Error('ENOSPC: no space left on device'));
      expect((await refusal(changePlan(buyer, request())))?.code).toBe('PlanNotSaved');
      mock.__advanceEpoch();
      const restarted = new Buyer({ chain, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
      return refusal(changePlan(restarted, request()));
    }

    it('is refused as a reused key, sending and writing nothing, while the next epoch has no subscription', async () => {
      await buyer.fund({ epoch: times.epoch, source: { kind: 'wallet' }, services: onlyA });
      const topUps = vi.spyOn(chain, 'topUpFromWallet');
      expect(await retriedInTheNextEpoch()).toEqual({ code: 'IdempotencyKeyReused', args: [KEY] });
      expect(topUps).toHaveBeenCalledTimes(1);
      expect(await budgetOf(B)).toBe(2n * TRAC);
      expect(await stored()).toBeNull();
    });

    it('sends nothing to the next epoch prefunded under the plan before, and leaves that plan as it was', async () => {
      await buyer.store.writePlan(parsePlan({ services: [service(A, 1n)], source: { kind: 'wallet' }, renew: true, renewUntilEpoch: 20 }));
      const before = await stored();
      await buyer.fund({ epoch: times.epoch, source: { kind: 'wallet' }, services: onlyA });
      await buyer.fund({ epoch: times.epoch + 1, source: { kind: 'wallet' }, services: onlyA });
      const topUps = vi.spyOn(chain, 'topUpFromWallet');
      expect(await retriedInTheNextEpoch()).toEqual({ code: 'IdempotencyKeyReused', args: [KEY] });
      expect(topUps).toHaveBeenCalledTimes(1);
      expect(await budgetOf(B)).toBe(2n * TRAC);
      expect(await budgetOf(B, times.epoch + 1)).toBe(0n);
      // The plan's first epoch did not move: the plan before is still the one saved.
      expect(await stored()).toEqual(before);
      expect(before).not.toHaveProperty('fromEpoch');
    });
  });

  it('names no transaction where a repeat of the key found the addition on chain without it', async () => {
    vi.spyOn(buyer, 'topUpOnceWithCost').mockResolvedValue({ txHash: null, blockNumber: null, cost: (3n * TRAC) / 2n });
    const request = { plan: plan(), fromEpoch: 'next', addNow: { epoch: 'current', services: [service(B, 2n)] }, idempotencyKey: KEY };
    vi.spyOn(buyer.store, 'writePlan').mockRejectedValueOnce(new Error('EIO'));
    expect(await refusal(changePlan(buyer, request))).toEqual({ code: 'PlanNotSaved', args: [String(times.epoch)] });
    // Its cost: the one its key kept, as its checks found it before it was sent.
    expect((await changePlan(buyer, request)).addedNow).toEqual({ epoch: times.epoch, txHash: null, cost: String((3n * TRAC) / 2n), costTrac: '1.5' });
  });

  describe('and the renewal job, the plan before in force at once with A, B and C, and the running epoch funded with A alone', () => {
    const C = `0x${'0c'.repeat(32)}`;
    const change = { plan: plan(), fromEpoch: 'next', addNow: { epoch: 'current', services: [service(B, 2n)] }, idempotencyKey: KEY };
    const settled = () => new Promise((resolve) => setTimeout(resolve, 200));

    beforeEach(async () => {
      await buyer.store.writePlan(parsePlan(plan({ services: [service(A, 10n), service(B, 5n), service(C, 3n)] })));
      await buyer.fund({ epoch: times.epoch, source: { kind: 'wallet' }, services: [{ serviceId: A, serviceClass: 1, value: TRAC, maxPricePerUnit: 1000n }] });
    });

    /** Holds the next top-up from the wallet until `release()`; `underWay` resolves once it is being sent. */
    function holdTopUp() {
      const send = chain.topUpFromWallet.bind(chain);
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let sending!: () => void;
      const underWay = new Promise<void>((resolve) => { sending = resolve; });
      const topUps = vi.spyOn(chain, 'topUpFromWallet').mockImplementationOnce(async (...args) => {
        sending();
        await held;
        return send(...args);
      });
      return { topUps, underWay, release };
    }

    /** Resolves once the budgets are next read, or after a while if they are not; the read itself goes on as it would. */
    function budgetsRead(): Promise<unknown> {
      const read = chain.getBudgets.bind(chain);
      let reading!: () => void;
      const once = new Promise<void>((resolve) => { reading = resolve; });
      vi.spyOn(chain, 'getBudgets').mockImplementationOnce(async (...args) => {
        reading();
        return read(...args);
      });
      return Promise.race([once, settled()]);
    }

    /** As `budgetsRead`, for the plan. */
    function planRead(): Promise<unknown> {
      const read = buyer.store.readPlan.bind(buyer.store);
      let reading!: () => void;
      const once = new Promise<void>((resolve) => { reading = resolve; });
      vi.spyOn(buyer.store, 'readPlan').mockImplementationOnce(async () => {
        reading();
        return read();
      });
      return Promise.race([once, settled()]);
    }

    it("adds what a change adds now once, when the job's tick comes while it is being sent", async () => {
      const { topUps, underWay, release } = holdTopUp();
      const changed = changePlan(buyer, change);
      await underWay;
      // The tick reads the budgets as soon as it can, and the addition is sent once it has, if it can before.
      const read = budgetsRead();
      const renewal = buyer.tick();
      await read;
      release();
      await Promise.all([changed, renewal]);
      // The tick waited for the change, then went by the plan it saved, which adds nothing to the running epoch.
      expect(await budgetOf(B)).toBe(2n * TRAC);
      expect(await budgetOf(C)).toBe(0n);
      expect(topUps).toHaveBeenCalledTimes(1);
      expect((await stored()).fromEpoch).toBe(times.epoch + 1);
    });

    it('does not act on the plan a change replaces once the addition is sent and before the plan is saved', async () => {
      const write = buyer.store.writePlan.bind(buyer.store);
      let renewal: Promise<void> | undefined;
      vi.spyOn(buyer.store, 'writePlan').mockImplementationOnce(async (saved) => {
        // The tick comes now, and the plan is saved once the tick has read it, if it can before.
        const read = planRead();
        renewal = buyer.tick();
        await read;
        await write(saved);
      });
      await changePlan(buyer, change);
      await renewal;
      expect(await budgetOf(B)).toBe(2n * TRAC);
      expect(await budgetOf(C)).toBe(0n);
    });

    it('reads the budgets once the payments before it are done, so a service a top-up added is not added again', async () => {
      const { topUps, underWay, release } = holdTopUp();
      const added = buyer.topUp(subscriptionIdOf(SIGNER.address, times.epoch), [{ serviceId: B, serviceClass: 1, value: 2n * TRAC, maxPricePerUnit: 1000n }]);
      await underWay;
      const read = budgetsRead();
      const renewal = buyer.tick();
      await read;
      release();
      await Promise.all([added, renewal]);
      // B once, from the top-up; the plan's C, which the epoch lacks, added by the job.
      expect(await budgetOf(B)).toBe(2n * TRAC);
      expect(await budgetOf(C)).toBe(3n * TRAC);
      expect(topUps).toHaveBeenCalledTimes(2);
    });

    it('pays nothing on the plan a change replaces once the change is made, when a tick read that plan before it came', async () => {
      // The tick reads the plan, then waits on the epoch times; a change without an addition comes meanwhile.
      const epochTimes = chain.getEpochTimes.bind(chain);
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let waiting!: () => void;
      const underWay = new Promise<void>((resolve) => { waiting = resolve; });
      vi.spyOn(chain, 'getEpochTimes').mockImplementationOnce(async (...args) => {
        waiting();
        await held;
        return epochTimes(...args);
      });
      const topUps = vi.spyOn(chain, 'topUpFromWallet');
      const renewal = buyer.tick();
      await underWay;
      let paidWhenMade: number | undefined;
      const changed = changePlan(buyer, { plan: plan(), fromEpoch: 'next' }).then((answer) => {
        paidWhenMade = topUps.mock.calls.length;
        return answer;
      });
      // The change is made now, if it can be before the tick goes on.
      await settled();
      release();
      await Promise.all([changed, renewal]);
      // The tick went first, on the plan then in force, and paid for the running epoch before the change was made.
      expect(paidWhenMade).toBe(1);
      expect(topUps).toHaveBeenCalledTimes(1);
      expect(await budgetOf(B)).toBe(5n * TRAC);
      expect(await budgetOf(C)).toBe(3n * TRAC);
      expect((await stored()).fromEpoch).toBe(times.epoch + 1);
    });

    it('saves a plan put in force at once while a change is under way after the change, replacing its plan, pins and all', async () => {
      await buyer.store.writePlan(parsePlan(pinning(A, 1)));
      const { underWay, release } = holdTopUp();
      const changed = changePlan(buyer, change);
      await underWay;
      // Seller 3 is pinned at once while the change's addition is being sent: that plan is saved once the change is made.
      const put = savePlan(buyer, parsePlan(pinning(A, 3)));
      await settled();
      expect((await stored()).services[0]).toMatchObject({ serviceId: A, pinnedSeller: 1 });
      release();
      expect(await changed).toMatchObject({ fromEpoch: times.epoch + 1, addedNow: { epoch: times.epoch } });
      await put;
      // The plan saved last is in force, its pins with it, and what the change added stands.
      expect(await stored()).toMatchObject({ services: [{ serviceId: A, pinnedSeller: 3 }, { serviceId: B }] });
      expect(await stored()).not.toHaveProperty('fromEpoch');
      expect((await pinnedFromPlan(buyer.store)(A, times.epoch)).sellers).toEqual([3n]);
      expect(await budgetOf(B)).toBe(2n * TRAC);
    });
  });
});
