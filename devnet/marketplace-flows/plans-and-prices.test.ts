// SPDX-License-Identifier: Apache-2.0
/**
 * Money that moves after the first purchase in the DKG marketplace (OT-RFC-27),
 * on real devnet nodes: a buyer adds funds and changes its plan, and the seller
 * changes its price, pauses, resumes and restarts. Every amount is read from
 * the chain and compared with what the node said before.
 *
 * Nodes: node 1 owns the graph; node 2, a Core Node, sells
 * (DEVNET_MARKETPLACE_SELLER); node 6 buys from its wallet
 * (DEVNET_MARKETPLACE_ACCOUNT_BUYER, which the other file pays from an account);
 * node 4 buys from a Conviction Account, at its discount
 * (DEVNET_MARKETPLACE_SECOND_BUYER).
 *
 * What the product promises, and these steps hold it to:
 *   - A subscription is one buyer's budgets for one epoch, paid up front. Adding to it is a payment of its own, sent
 *     once per key.
 *   - A plan change starts with the next epoch. The running epoch gets only what the change adds to it by name, and a
 *     smaller plan gives nothing back. A plan saved with PUT /plan is in force at once: the node adds the services the
 *     running subscription lacks, and nothing to those it has.
 *   - A seller's price belongs to an epoch: a new one starts with the next, for old and new buyers alike. A budget
 *     keeps its price cap until its epoch ends, so a seller above the cap doesn't serve it.
 *   - A paused service stays listed and answers nobody, those who paid before included.
 * What a purchase does while its only seller is paused is not checked: a subscription names a service and no seller,
 * and neither the node nor the contracts ask whether somebody serves it.
 *
 * This file needs nothing of `automated.test.ts`: it has its own graph, its own service and its own clean-up, and it
 * looks for an epoch that neither buyer has paid for.
 *
 * TIME WARP: one move of the chain's clock, to the next 30-day epoch, for the plan's first payment and the new price.
 * One more comes first only when a buyer already has a subscription in the running epoch, or less than half of that
 * epoch is left.
 *
 * WHAT STAYS: the chain in the last epoch reached, with both buyers' subscriptions and the second buyer's account and
 * grant; this file's graph, where the service's offer stays listed until it runs out; the service's prices and calls in
 * the nodes' marketplace folders; and on both buyers' nodes a plan that renews nothing, in place of the one they had
 * before, which is not put back. The config files are put back, and the access keys are revoked.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { detectDevnet, readNodeConfig, sleep, waitFor, type DevnetNode, type DevnetState } from '../_bootstrap/harness';
import { COMPLETION_TOKENS, PROMPT_TOKENS, startBackendStub, type BackendStub } from './backend-stub';
import {
  MARKETPLACE as M,
  QUICK_SELLER,
  TRAC,
  accountThatGrants,
  api,
  chat,
  configText,
  createMarketplaceGraph,
  editMarketplaceBlock,
  marketplaceContracts,
  ok,
  putConfigsBack,
  restartNode,
  waitForMarketplace,
  warpToEpoch,
  type Answer,
  type MarketplaceContracts,
} from './marketplace-devnet';

const envNode = (name: string, fallback: number): number => Number(process.env[name] ?? fallback);
const SELLER = envNode('DEVNET_MARKETPLACE_SELLER', 2);
const BUYER = envNode('DEVNET_MARKETPLACE_ACCOUNT_BUYER', 6);
const SECOND_BUYER = envNode('DEVNET_MARKETPLACE_SECOND_BUYER', 4);

const STAMP = Date.now().toString(36);
const MCG = `devnet-marketplace-plans-${STAMP}`;
const MODEL_A = `urn:devnet:marketplace-plans:${STAMP}:a`;
const SERVICE_A = ethers.id(MODEL_A).toLowerCase();
/** A second service for the budgets. No step calls it, so nobody sells it. */
const SERVICE_B = ethers.id(`urn:devnet:marketplace-plans:${STAMP}:b`).toLowerCase();
/** Wei per token: the price the service starts with, the one the seller changes to, and what the two buyers pay at most. */
const PRICE = 1_000_000_000_000n;
const NEW_PRICE = 3n * PRICE;
const CAP = 5n * PRICE;
const LOW_CAP = 2n * PRICE;
const UNITS = BigInt(PROMPT_TOKENS + COMPLETION_TOKENS);

const LISTING_TIMEOUT_MS = 420_000;
const SCORE_TIMEOUT_MS = 600_000;
/** Longer than a buyer keeps a seller's last quote: five minutes. */
const QUOTE_TIMEOUT_MS = 330_000;
/**
 * How long nothing may move for "the job books nothing", and how long the job gets to pay when it should: the same time,
 * so that the second shows the first is long enough. The job runs every 5 seconds, and its payment can take two
 * transactions, an approval first.
 */
const QUIET_MS = 30_000;
/** All that `restartSeller` may wait for: the node, its marketplace, its first tick, its offer, and two connections. */
const SELLER_RESTART_MS = 180_000 + 120_000 + 120_000 + LISTING_TIMEOUT_MS + 2 * 120_000;
/** All that `landed` may wait for: the proof score, and the receipts on chain. */
const LANDED_MS = SCORE_TIMEOUT_MS + 300_000;
/** For the calls and reads of a step, beside its waits. */
const MARGIN_MS = 240_000;

let state: DevnetState;
let chain: MarketplaceContracts;
let stub: BackendStub;
let seller: DevnetNode;
let buyer: DevnetNode;
let second: DevnetNode;
let sellerId: number;
let wallet: string;
let secondWallet: string;
let accountId: bigint;
/** The epoch the plan is changed in. */
let S: number;
let key: { keyId: string; secret: string } | undefined;
let secondKey: { keyId: string; secret: string } | undefined;
const savedConfigs = new Map<number, string>();
const buyersOn: DevnetNode[] = [];

const budget = (serviceId: string, trac: bigint, cap = CAP) => ({
  serviceId, serviceClass: 'inference', value: String(trac * TRAC), maxPricePerUnit: String(cap),
});
/** A plan through the epoch after the next. Its automatic top-ups are off, so only the steps and the renewal job pay. */
const plan = (...services: ReturnType<typeof budget>[]) => ({ services, source: { kind: 'wallet' }, renew: true, renewUntilEpoch: S + 2, topUpLimit: 0 });

// ───────────────────────── reads ─────────────────────────

/** A read, asked again for a minute while the node says it can't answer it yet (a retryable 503), and for no other answer. */
async function read(node: DevnetNode, path: string): Promise<any> {
  const answer = await waitFor(`node${node.num} answers ${path}`, 60_000, 2_000, async () => {
    const got = await api(node, 'GET', `${M}${path}`);
    if (got.status !== 503 || got.json?.retryable !== true) return got;
    throw Object.assign(new Error(JSON.stringify(got.json)), { retryable: true });
  });
  return ok(answer, `GET ${path} on node${node.num}`);
}

const offering = async () => (await read(seller, '/seller/offerings')).services.find((s: any) => s.serviceId === SERVICE_A);
/** The service once its offer is listed: not while a new version of the offer is on its way to the chain. */
const listed = () => waitFor(`node${SELLER} lists the service`, LISTING_TIMEOUT_MS, 3_000, async () => {
  const service = await offering();
  return service?.listing?.listed ? service : null;
});
/** The seller's offer of the service in `node`'s catalog. */
const offerSeenBy = async (node: DevnetNode) =>
  (await read(node, '/catalog')).services.find((s: any) => s.serviceId === SERVICE_A)?.offers.find((o: any) => o.seller === sellerId);
const idOf = async (owner: string, epoch: number): Promise<string> => String(await chain.ss.subscriptionIdOf(owner, epoch)).toLowerCase();

/** What the chain has booked for a buyer in an epoch, what it holds, and what it paid for the epoch after. */
interface Booked { trac: bigint; value: bigint; cost: bigint; pool: bigint; next: bigint; A: bigint; B: bigint }

async function booked(owner: string, epoch: number): Promise<Booked> {
  const id = await idOf(owner, epoch);
  const [trac, subscription, budgets, pool, next] = await Promise.all([
    state.token.balanceOf(owner), chain.sss.getSubscription(id), chain.sss.getBudgets(id), chain.qis.fundingIn(epoch),
    chain.sss.getSubscription(await idOf(owner, epoch + 1)),
  ]);
  const of = (serviceId: string): bigint => budgets.find((b: any) => String(b.serviceId).toLowerCase() === serviceId)?.value ?? 0n;
  return { trac, value: subscription.value, cost: subscription.cost, pool: pool.wallet + pool.account, next: next.cost, A: of(SERVICE_A), B: of(SERVICE_B) };
}

const NOTHING: Booked = { trac: 0n, value: 0n, cost: 0n, pool: 0n, next: 0n, A: 0n, B: 0n };
/** A wallet's payment of `value` for budgets that grow by `added`: it leaves the wallet, and joins the subscription and the epoch's pool. */
const paid = (value: bigint, added: Partial<Booked>): Booked => ({ ...NOTHING, trac: -value, value, cost: value, pool: value, ...added });

const difference = (before: Booked, after: Booked): Booked =>
  Object.fromEntries(Object.entries(after).map(([name, amount]) => [name, amount - before[name as keyof Booked]])) as unknown as Booked;

/** Do `act`, and say what it moved on chain: the same look before and after, for a payment and for a refusal. */
async function moving<T>(owner: string, act: () => Promise<T>): Promise<{ answer: T; moved: Booked }> {
  const before = await booked(owner, S);
  const answer = await act();
  return { answer, moved: difference(before, await booked(owner, S)) };
}

/** What is booked stays as it is while the renewal job has its turns. */
async function staysAsItIs(owner: string, epoch: number): Promise<void> {
  const before = await booked(owner, epoch);
  for (const until = Date.now() + QUIET_MS; Date.now() < until; await sleep(1_000)) {
    expect(await booked(owner, epoch), 'nothing more is booked by the renewal job').toEqual(before);
  }
}

/** `node` shows a subscription as the chain has it: what it holds, and per service its budget, cap, use and rest. */
async function showsTheChain(node: DevnetNode, owner: string, epoch: number): Promise<void> {
  const id = await idOf(owner, epoch);
  const subscription = await chain.sss.getSubscription(id);
  const budgets = await Promise.all([...(await chain.sss.getBudgets(id))].map(async (b: any, index) => [
    String(b.serviceId).toLowerCase(), b.value, b.maxPricePerUnit, await chain.qis.budgetUsed(id, index), await chain.qs.budgetLeft(id, index),
  ].map(String)));
  expect(budgets.length, 'the chain has the subscription').toBeGreaterThan(0);
  const { subscriptions } = await read(node, `/subscriptions?epoch=${epoch}`);
  expect(subscriptions.map((s: any) => ({
    id: s.subscriptionId.toLowerCase(), value: s.value, cost: s.cost,
    budgets: s.budgets.map((b: any) => [b.serviceId.toLowerCase(), b.value, b.maxPricePerUnit, b.used, b.left]),
  })), `node${node.num} shows epoch ${epoch} as the chain has it`).toEqual([{ id, value: String(subscription.value), cost: String(subscription.cost), budgets }]);
}

/** A schedule's steps: from, to, state, each epoch's cost, the run's cost, and the budgets of each epoch. */
const steps = (schedule: any) => schedule.steps.map((s: any) => [s.fromEpoch, s.toEpoch, s.state, s.each, s.total, s.budgets]);
/** The payments of a plan that costs `trac` per epoch, in the next two epochs and never again. */
const nextTwoEpochs = (trac: bigint, budgets: number) => [
  [S + 1, S + 2, 'scheduled', String(trac * TRAC), String(2n * trac * TRAC), budgets],
  [S + 3, null, 'none', undefined, undefined, undefined],
];

/** The plan and its schedule, as the node reads them back: `services` from the next epoch on, and nothing before it. */
async function planCosts(trac: bigint, services: ReturnType<typeof budget>[]): Promise<void> {
  const schedule = await read(buyer, '/plan/schedule');
  expect(steps(schedule), "the schedule: nothing for the running epoch, the plan's cost for the next two").toEqual(nextTwoEpochs(trac, services.length));
  expect(BigInt(schedule.sourceHolds.trac), "the wallet's TRAC beside the schedule").toBe(await state.token.balanceOf(wallet));
  const saved = await read(buyer, '/plan');
  expect(saved.next).toMatchObject({ epoch: S + 1, cost: String(trac * TRAC) });
  expect(saved.services.map((s: any) => [s.serviceId, s.value]).sort()).toEqual(services.map((s) => [s.serviceId, s.value]).sort());
}

// ───────────────────────── calls ─────────────────────────

/** A call the seller serves, billed at `price`. */
async function servedAt(price: bigint, node: DevnetNode, accessKey: { secret: string } | undefined): Promise<void> {
  const answered = stub.answeredFor('plan-a').length;
  const { marketplace } = ok(await chat(node, accessKey!.secret, MODEL_A), `a call through node${node.num}`);
  expect({ seller: marketplace.seller, units: BigInt(marketplace.units), value: BigInt(marketplace.value) }).toEqual({ seller: sellerId, units: UNITS, value: UNITS * price });
  expect(stub.answeredFor('plan-a'), 'the backend answered it').toHaveLength(answered + 1);
}

/** A call that a paused service refuses: by the seller, or by the buyer's node once the seller's quote says "unavailable". */
async function refusedWhilePaused(): Promise<void> {
  const answered = stub.answeredFor('plan-a').length;
  const { status, json } = await chat(buyer, key!.secret, MODEL_A);
  expect([[502, 'seller_refused', 'UnknownService'], [503, 'no_seller', undefined]], `a call to a paused service: ${JSON.stringify(json)}`)
    .toContainEqual([status, json?.error?.code, json?.sellerCode]);
  expect(stub.answeredFor('plan-a'), 'the backend was not asked').toHaveLength(answered);
}

/** Land the seller's receipts of `epoch`, and see on chain that each subscription used exactly what its served calls cost. */
async function landed(epoch: number, calls: number, want: Array<[owner: string, value: bigint]>): Promise<void> {
  await waitFor(`node${SELLER} has a proof score in epoch ${epoch}`, SCORE_TIMEOUT_MS, 5_000, async () =>
    (await read(seller, '/seller')).scoredThisEpoch ? true : null);
  // The service is each subscription's first budget.
  const used = () => Promise.all(want.map(async ([owner]) => BigInt(await chain.qis.budgetUsed(await idOf(owner, epoch), 0))));
  await waitFor(`the chain counts ${want.map(([, value]) => value).join(' and ')} wei`, 300_000, 5_000, async () => {
    if ((await used()).every((value, i) => value >= want[i]![1])) return true;
    await api(seller, 'POST', `${M}/seller/land`);
    return null;
  });
  expect(await used(), 'used on chain: the served calls at their price').toEqual(want.map(([, value]) => value));
  expect((await offering()).demand.calls, "the seller's receipts of the epoch: the served calls and no other").toBe(calls);
}

/**
 * Restart the seller, and wait until it has read the chain again (before that it offers nothing) and both buyers' nodes
 * are connected to it: a buyer whose first question a seller doesn't answer leaves that seller out for ten minutes.
 */
async function restartSeller(): Promise<void> {
  await restartNode(SELLER);
  await waitForMarketplace(seller, { selling: true });
  await waitFor(`node${SELLER} sells again`, 120_000, 2_000, async () => ((await read(seller, '/seller')).lastLanding ? true : null));
  await listed();
  const { peerId } = ok(await api(seller, 'GET', '/api/status'), `status of node${SELLER}`);
  expect(peerId, `node${SELLER}'s peer id`).toBeTruthy();
  for (const node of [buyer, second]) {
    await waitFor(`node${node.num} is connected to node${SELLER}`, 120_000, 2_000, async () =>
      ((await api(node, 'POST', '/api/connect', { peerId })).status === 200 ? true : null));
  }
}

/** Each step runs only while every step before it passed. The ones after it fail too, and name it. */
let broken: string | null = null;
function step(name: string, run: () => Promise<void>, timeoutMs: number): void {
  it(name, async () => {
    if (broken) throw new Error(`NOT RUN: an earlier step failed: ${broken}`);
    broken = name;
    await run();
    broken = null;
  }, timeoutMs);
}

// ───────────────────────── before and after ─────────────────────────

/** The first epoch from the running one on that neither buyer paid for, nor the one after it, with at least half of it left. */
async function freeEpoch(): Promise<number> {
  const running = Number(await chain.chronos.getCurrentEpoch());
  const [now, end, length] = [
    (await state.provider.getBlock('latest'))!.timestamp, Number(await chain.chronos.timestampForEpoch(running + 1)), Number(await chain.chronos.epochLength()),
  ];
  const isFree = async (epoch: number): Promise<boolean> => {
    const ids = await Promise.all([wallet, secondWallet].flatMap((owner) => [idOf(owner, epoch), idOf(owner, epoch + 1)]));
    return !(await Promise.all(ids.map((id) => chain.sss.subscriptionExists(id)))).includes(true);
  };
  for (let epoch = end - now < length / 2 ? running + 1 : running; ; epoch++) {
    if (await isFree(epoch)) return epoch;
  }
}

beforeAll(async () => {
  const detected = await detectDevnet(6);
  if (!detected) throw new Error('no devnet: run ./scripts/devnet.sh start 6 first');
  state = detected;
  chain = await marketplaceContracts(state);
  [seller, buyer, second] = [readNodeConfig(SELLER), readNodeConfig(BUYER), readNodeConfig(SECOND_BUYER)];
  expect(new Set([1, SELLER, BUYER, SECOND_BUYER]).size, 'four different nodes').toBe(4);
  for (const { num } of [seller, buyer, second]) savedConfigs.set(num, configText(num));
  const status = await read(seller, '/status');
  expect(status.role, `node${SELLER} sells, so it must be a Core Node`).toBe('core');
  sellerId = status.identityId;

  stub = await startBackendStub(['plan-a']);
  await createMarketplaceGraph(readNodeConfig(1), MCG, [1, 2, 3, 4].filter((num) => num !== 1 && num !== SELLER).map(readNodeConfig));

  for (const node of [buyer, second]) {
    editMarketplaceBlock(node.num, () => ({ contextGraphId: MCG, enabled: true, tickSeconds: 5 }));
    await restartNode(node.num);
    await waitForMarketplace(node, { buying: true });
    buyersOn.push(node);
    // A plan that an interrupted run left behind pays for nothing here.
    ok(await api(node, 'PUT', `${M}/plan`, { renew: false, source: { kind: 'wallet' }, services: [budget(SERVICE_A, 1n)] }), `node${node.num} renews nothing`);
  }
  wallet = (await read(buyer, '/status')).buyerWallet;
  secondWallet = (await read(second, '/status')).buyerWallet;
  S = await freeEpoch();
  if (S !== Number(await chain.chronos.getCurrentEpoch())) await warpToEpoch(state, chain.chronos, S);

  editMarketplaceBlock(SELLER, () => ({ contextGraphId: MCG, seller: QUICK_SELLER }));
  ok(await api(seller, 'POST', `${M}/seller/offerings`, {
    setup: {
      kind: 'model',
      config: { model: MODEL_A, pricePerUnit: String(PRICE), capacity: 4, backend: { kind: 'openai', baseUrl: stub.baseUrl, model: 'plan-a', timeoutMs: 20_000 } },
    },
  }), 'add the service');
  await restartSeller();
  for (const node of [buyer, second]) {
    const offer = await waitFor(`node${node.num} lists the service`, LISTING_TIMEOUT_MS, 3_000, async () => (await offerSeenBy(node)) ?? null);
    expect(offer).toMatchObject({ epoch: S, pricePerUnit: String(PRICE), nextPricePerUnit: String(PRICE) });
  }
  // The graph on two nodes, two buyers' restarts, the seller's, and two catalogs.
}, 2 * 240_000 + 2 * 300_000 + SELLER_RESTART_MS + 2 * LISTING_TIMEOUT_MS + MARGIN_MS);

afterAll(async () => {
  const done = async (what: string, act: () => Promise<Answer>): Promise<void> => {
    try {
      ok(await act(), what);
    } catch (err) {
      console.warn(`cleanup: not done: ${what}: ${(err as Error).message}`);
    }
  };
  for (const node of buyersOn) {
    await done(`stop node${node.num}'s plan`, () =>
      api(node, 'PUT', `${M}/plan`, { renew: false, source: { kind: 'wallet' }, services: [budget(SERVICE_A, 1n)] }));
  }
  if (key) await done(`revoke node${BUYER}'s access key`, () => api(buyer, 'POST', `${M}/keys/${key!.keyId}/revoke`));
  if (secondKey) await done(`revoke node${SECOND_BUYER}'s access key`, () => api(second, 'POST', `${M}/keys/${secondKey!.keyId}/revoke`));
  await stub?.close();
  // Last: it fails when a node could not be put back.
  await putConfigsBack(savedConfigs);
}, 900_000);

describe.sequential('plans and prices of the marketplace on devnet nodes', () => {
  step('1. funds added to a running subscription are booked as announced, and once per key', async () => {
    const request = { epoch: 'current', source: { kind: 'wallet' }, services: [budget(SERVICE_A, 10n)] };
    const first = await moving(wallet, () => api(buyer, 'POST', `${M}/subscriptions`, request));
    ok(first.answer, 'fund the running epoch');
    expect(first.moved).toEqual(paid(10n * TRAC, { A: 10n * TRAC }));

    const path = `${M}/subscriptions/${await idOf(wallet, S)}/top-up`;
    // Another price cap in the request: the budget keeps the one it was paid with.
    const services = [budget(SERVICE_A, 3n, 2n * CAP)];
    const dryRun = await moving(wallet, () => api(buyer, 'POST', `${path}/preview`, { services }));
    const said = ok(dryRun.answer, 'what adding 3 TRAC costs');
    expect(said).toMatchObject({ epoch: S, source: { kind: 'wallet' }, value: String(3n * TRAC), cost: String(3n * TRAC), discountBps: 0 });
    expect(said.refusal).toBeUndefined();
    expect(dryRun.moved, 'asking for the cost books nothing').toEqual(NOTHING);

    const added = await moving(wallet, () => api(buyer, 'POST', path, { services, idempotencyKey: `add-${STAMP}` }));
    const answer = ok(added.answer, 'add 3 TRAC');
    expect(added.moved).toEqual(paid(BigInt(said.cost), { A: BigInt(said.value) }));
    expect((await chain.sss.getBudgets(await idOf(wallet, S)))[0].maxPricePerUnit).toBe(CAP);
    await showsTheChain(buyer, wallet, S);

    const again = await moving(wallet, () => api(buyer, 'POST', path, { services, idempotencyKey: `add-${STAMP}` }));
    expect(ok(again.answer, 'the same request again').txHash).toBe(answer.txHash);
    expect(again.moved, 'the same request again books nothing').toEqual(NOTHING);
    const other = await moving(wallet, () => api(buyer, 'POST', path, { services: [budget(SERVICE_A, 4n)], idempotencyKey: `add-${STAMP}` }));
    expect(other.answer).toMatchObject({ status: 409, json: { code: 'IdempotencyKeyReused' } });
    expect(other.moved, 'another amount under the same key books nothing').toEqual(NOTHING);

    // More than the wallet holds: the dry run says so, and the request is refused for the same reason.
    const tooMuch = [budget(SERVICE_A, (await booked(wallet, S)).trac / TRAC + 1n)];
    expect(ok(await api(buyer, 'POST', `${path}/preview`, { services: tooMuch }), 'the cost of too much').refusal).toMatchObject({ code: 'ERC20InsufficientBalance' });
    const refused = await moving(wallet, () => api(buyer, 'POST', path, { services: tooMuch }));
    expect(refused.answer).toMatchObject({ status: 409, json: { code: 'ERC20InsufficientBalance' } });
    expect(refused.moved, 'a refused payment books nothing').toEqual(NOTHING);
  }, 300_000);

  step('2. a bigger plan from the next epoch costs nothing now; one in force at once pays for the service that is missing, once', async () => {
    const bigger = [budget(SERVICE_A, 20n)];
    for (const label of ['a bigger plan', 'the same change again']) {
      const change = await moving(wallet, () => api(buyer, 'POST', `${M}/plan/changes`, { plan: plan(...bigger), fromEpoch: 'next' }));
      const answer = ok(change.answer, label);
      expect(answer.fromEpoch).toBe(S + 1);
      expect(answer.addedNow, 'nothing was added now').toBeUndefined();
      expect(steps(answer.schedule), "the change's own schedule").toEqual(nextTwoEpochs(20n, 1));
      expect(change.moved, label).toEqual(NOTHING);
      await planCosts(20n, bigger);
    }
    await staysAsItIs(wallet, S);

    // The control for the quiet time above: here the job has something to pay, and the same look sees it.
    const wider = [budget(SERVICE_A, 20n), budget(SERVICE_B, 4n)];
    const said = ok(await api(buyer, 'POST', `${M}/subscriptions/${await idOf(wallet, S)}/top-up/preview`, { services: [wider[1]] }), 'the cost of B');
    const atOnce = await moving(wallet, async () => {
      ok(await api(buyer, 'PUT', `${M}/plan`, plan(...wider)), 'a plan in force at once');
      await waitFor('the renewal job adds the missing service', QUIET_MS, 1_000, async () => ((await booked(wallet, S)).B > 0n ? true : null));
    });
    expect(atOnce.moved, 'the job pays for B, and adds nothing to A').toEqual(paid(BigInt(said.cost), { B: 4n * TRAC }));
    await staysAsItIs(wallet, S);
    await showsTheChain(buyer, wallet, S);
    await planCosts(24n, wider);
  }, 300_000);

  step('3. a change that adds to the running epoch pays exactly that, once; a refused one changes neither the money nor the plan', async () => {
    const services = [budget(SERVICE_A, 21n), budget(SERVICE_B, 5n)];
    const addNow = { epoch: S, services: [budget(SERVICE_A, 2n)] };
    const said = ok(await api(buyer, 'POST', `${M}/subscriptions/${await idOf(wallet, S)}/top-up/preview`, { services: addNow.services }), 'what 2 TRAC more cost');
    const request = { plan: plan(...services), fromEpoch: 'next', addNow, idempotencyKey: `change-${STAMP}` };

    const refusals: Array<[string, object, number, string]> = [
      ['an addition without a key', { ...request, idempotencyKey: undefined }, 400, 'IdempotencyKeyRequired'],
      ['a plan that starts in the running epoch', { ...request, fromEpoch: 'current' }, 409, 'PlanStartsInRunningEpoch'],
      ['an addition to an epoch that has not begun', { ...request, addNow: { ...addNow, epoch: 'next' } }, 409, 'EpochStarted'],
    ];
    const refuse = async ([label, body, status, code]: (typeof refusals)[number]): Promise<void> => {
      const refused = await moving(wallet, () => api(buyer, 'POST', `${M}/plan/changes`, body));
      expect(refused.answer, label).toMatchObject({ status, json: { code } });
      expect(refused.moved, `${label} books nothing`).toEqual(NOTHING);
    };
    for (const refusal of refusals) await refuse(refusal);
    await planCosts(24n, [budget(SERVICE_A, 20n), budget(SERVICE_B, 4n)]);

    const change = await moving(wallet, () => api(buyer, 'POST', `${M}/plan/changes`, request));
    const answer = ok(change.answer, 'the change');
    expect(answer.addedNow).toMatchObject({ epoch: S, cost: said.cost, txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) });
    expect(steps(answer.schedule)).toEqual(nextTwoEpochs(26n, 2));
    expect(change.moved).toEqual(paid(BigInt(said.cost), { A: 2n * TRAC }));

    const again = await moving(wallet, () => api(buyer, 'POST', `${M}/plan/changes`, request));
    expect(ok(again.answer, 'the same change again').addedNow).toEqual(answer.addedNow);
    expect(again.moved, 'the same change again books nothing').toEqual(NOTHING);
    await refuse(['another amount under the same key', { ...request, addNow: { epoch: S, services: [budget(SERVICE_A, 3n)] } }, 409, 'IdempotencyKeyReused']);
    await showsTheChain(buyer, wallet, S);
    await planCosts(26n, services);
  }, 300_000);

  step('4. a smaller plan starts with the next epoch and gives nothing back for the running one', async () => {
    const smaller = [budget(SERVICE_A, 5n)];
    const change = await moving(wallet, () => api(buyer, 'POST', `${M}/plan/changes`, { plan: plan(...smaller), fromEpoch: 'next' }));
    expect(steps(ok(change.answer, 'a smaller plan').schedule)).toEqual(nextTwoEpochs(5n, 1));
    expect(change.moved).toEqual(NOTHING);
    await staysAsItIs(wallet, S);
    await planCosts(5n, smaller);
    expect(await booked(wallet, S), 'all that was paid in steps 1 to 3').toMatchObject({ value: 19n * TRAC, cost: 19n * TRAC, A: 15n * TRAC, B: 4n * TRAC });
  }, 300_000);

  step('5. the seller raises its price: the running epoch keeps the old one, and the buyers see both', async () => {
    key = ok(await api(buyer, 'POST', `${M}/keys`, { label: `plans ${STAMP}`, budget: String(10n * TRAC), rps: 50 }), 'access key');
    await servedAt(PRICE, buyer, key);
    const change = await moving(wallet, () => api(seller, 'PUT', `${M}/seller/offerings/${SERVICE_A}/price`, { price: String(NEW_PRICE) }));
    expect(ok(change.answer, 'a new price')).toMatchObject({ price: String(PRICE), nextPrice: String(NEW_PRICE), standing: true });
    for (const node of [buyer, second]) {
      const offer = await waitFor(`node${node.num} sees the next epoch's price`, LISTING_TIMEOUT_MS, 3_000, async () => {
        const seen = await offerSeenBy(node);
        return seen?.nextPricePerUnit === String(NEW_PRICE) ? seen : null;
      });
      expect(offer.pricePerUnit, `node${node.num}: this epoch's price`).toBe(String(PRICE));
    }
    await servedAt(PRICE, buyer, key);
    expect(change.moved, "a new price moves none of the buyer's money").toEqual(NOTHING);
  }, 2 * LISTING_TIMEOUT_MS + MARGIN_MS);

  step('6. a paused service answers nobody and books nothing, also after the seller restarts, which keeps its prices', async () => {
    const before = await listed();
    expect(before).toMatchObject({ paused: false, demand: { calls: 2 } });
    expect(ok(await api(seller, 'POST', `${M}/seller/offerings/${SERVICE_A}/pause`), 'pause').paused).toBe(true);
    const { moved } = await moving(wallet, refusedWhilePaused);
    expect(moved).toEqual(NOTHING);

    await restartSeller();
    const restartedAt = Math.floor(Date.now() / 1_000);
    const kept = { price: String(PRICE), nextPrice: String(NEW_PRICE), standing: true, listing: { listed: true }, demand: before.demand };
    expect(await offering()).toMatchObject({ ...kept, paused: true });
    // The buyer's node may still go by an answer from before the restart, for up to five minutes. Only a quote made after
    // it shows that the seller was reached and says so itself.
    await waitFor(`the restarted seller tells node${BUYER} that the service is unavailable`, QUOTE_TIMEOUT_MS, 5_000, async () => {
      await refusedWhilePaused();
      const offer = await offerSeenBy(buyer);
      expect(offer, 'the paused offer stays listed').toBeDefined();
      return offer.available === false && offer.quotedAt >= restartedAt ? true : null;
    });

    expect(ok(await api(seller, 'POST', `${M}/seller/offerings/${SERVICE_A}/resume`), 'resume').paused).toBe(false);
    expect(await offering(), 'no call was served since the pause').toMatchObject({ ...kept, paused: false });
  }, LISTING_TIMEOUT_MS + SELLER_RESTART_MS + QUOTE_TIMEOUT_MS + MARGIN_MS);

  step("7. after resuming, a new buyer subscribes from an account at its discount, adds funds, and pays the running epoch's price", async () => {
    accountId = await accountThatGrants(state, second, chain.chronos, S + 1);
    const source = { kind: 'account', accountId: String(accountId) };
    const request = { epoch: 'current', source, services: [budget(SERVICE_A, 6n, LOW_CAP)] };
    const path = `${M}/subscriptions/${await idOf(secondWallet, S)}/top-up`;
    const requests: Array<[string, string, object, bigint]> = [
      ['subscribe', `${M}/subscriptions`, request, 6n * TRAC],
      ['add funds', path, { services: [budget(SERVICE_A, 2n, LOW_CAP)] }, 2n * TRAC],
    ];
    for (const [label, route, body, value] of requests) {
      const said = ok(await api(second, 'POST', `${route}/preview`, body), `${label}: the cost`);
      expect(said.refusal, label).toBeUndefined();
      // 50,000 TRAC committed: 20 % off.
      expect([said.value, said.cost, said.discountBps], label).toEqual([String(value), String((value * 8n) / 10n), 2_000]);
      const before = await chain.ss.currentWindowAllowance(accountId);
      const { answer, moved } = await moving(secondWallet, () => api(second, 'POST', route, body));
      ok(answer, label);
      const cost = BigInt(said.cost);
      expect(moved, `${label}: the account pays, not the wallet`).toEqual({ ...NOTHING, value, cost, pool: cost, A: value });
      expect(before.baseRemaining - (await chain.ss.currentWindowAllowance(accountId)).baseRemaining, `${label}: from the account's allowance`).toBe(cost);
    }
    await showsTheChain(second, secondWallet, S);

    secondKey = ok(await api(second, 'POST', `${M}/keys`, { label: `plans ${STAMP}`, budget: String(10n * TRAC), rps: 50 }), 'access key');
    await servedAt(PRICE, second, secondKey);
    // The refused calls of step 6 are not among them: two calls of the first buyer, one of the second.
    await landed(S, 3, [[wallet, 2n * UNITS * PRICE], [secondWallet, UNITS * PRICE]]);
    await showsTheChain(buyer, wallet, S);
    await showsTheChain(second, secondWallet, S);
  }, LANDED_MS + MARGIN_MS);

  step('8. the next epoch: the plan pays the smaller amount on its own, and calls cost the new price, but not more than a buyer agreed to', async () => {
    const [before, ended] = [await booked(wallet, S + 1), await booked(wallet, S)];
    // The pool may hold what other buyers paid ahead: this buyer's own subscription is what must not be there yet.
    expect(before, 'nothing is paid for the next epoch before it begins').toEqual({ ...NOTHING, trac: before.trac, pool: before.pool });
    await warpToEpoch(state, chain.chronos, S + 1);
    await waitFor(`the plan pays for epoch ${S + 1}`, 120_000, 2_000, async () => ((await booked(wallet, S + 1)).cost > 0n ? true : null));
    expect(difference(before, await booked(wallet, S + 1)), "the smaller plan's 5 TRAC").toEqual(paid(5n * TRAC, { A: 5n * TRAC }));
    await staysAsItIs(wallet, S + 1);
    expect(await booked(wallet, S), 'the ended epoch gives nothing back').toEqual({ ...ended, trac: ended.trac - 5n * TRAC, next: 5n * TRAC });
    expect(steps(await read(buyer, '/plan/schedule'))).toEqual([
      [S + 2, S + 2, 'scheduled', String(5n * TRAC), String(5n * TRAC), 1], [S + 3, null, 'none', undefined, undefined, undefined],
    ]);
    const used = 2n * UNITS * PRICE;
    const statement = await waitFor(`the statement of epoch ${S} is final`, 120_000, 3_000, async () =>
      (await read(buyer, '/statements')).statements.find((s: any) => s.epoch === S && s.final) ?? null);
    expect(statement).toMatchObject({ paid: String(ended.cost), value: String(ended.value), counted: String(used), unused: String(ended.value - used), calls: 2 });

    for (const node of [buyer, second]) {
      await waitFor(`node${node.num} lists the service at its new price`, LISTING_TIMEOUT_MS, 3_000, async () => {
        const offer = await offerSeenBy(node);
        return offer?.epoch === S + 1 && offer.pricePerUnit === String(NEW_PRICE) ? true : null;
      });
    }
    await servedAt(NEW_PRICE, buyer, key);

    // The second buyer pays for the new epoch too, with a cap between the old price and the new one. The seller serves,
    // as the first buyer's call just showed, and this buyer's catalog has its offer: only the price stands in the way.
    ok(await api(second, 'POST', `${M}/subscriptions`, {
      epoch: 'current', source: { kind: 'account', accountId: String(accountId) }, services: [budget(SERVICE_A, 6n, LOW_CAP)],
    }), 'the second buyer subscribes for the new epoch');
    const answered = stub.answeredFor('plan-a').length;
    const overCap = await chat(second, secondKey!.secret, MODEL_A);
    expect(overCap, 'a call above the price the buyer agreed to').toMatchObject({ status: 503, json: { error: { code: 'no_seller' } } });
    expect(stub.answeredFor('plan-a')).toHaveLength(answered);
  }, 2 * LISTING_TIMEOUT_MS + 2 * 120_000 + MARGIN_MS);

  step('9. after another restart the seller still sells at the new price, and the chain counts each call at the price of its epoch', async () => {
    await restartSeller();
    expect(await offering()).toMatchObject({ paused: false, price: String(NEW_PRICE), nextPrice: String(NEW_PRICE), standing: true, listing: { listed: true } });
    await servedAt(NEW_PRICE, buyer, key);
    await landed(S + 1, 2, [[wallet, 2n * UNITS * NEW_PRICE], [secondWallet, 0n]]);
    await showsTheChain(buyer, wallet, S + 1);
    await showsTheChain(second, secondWallet, S + 1);
    await showsTheChain(buyer, wallet, S);
    expect(await chain.qis.budgetUsed(await idOf(wallet, S), 0), 'the ended epoch stays at the old price').toBe(2n * UNITS * PRICE);
  }, SELLER_RESTART_MS + LANDED_MS + MARGIN_MS);
});
