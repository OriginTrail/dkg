// SPDX-License-Identifier: Apache-2.0
/**
 * The DKG marketplace (OT-RFC-27) end to end on real devnet nodes.
 *
 * Nodes, each set by an environment variable: node 1 owns the suite's own
 * Marketplace Context Graph (MCG); node 2, a Core Node, sells
 * (DEVNET_MARKETPLACE_SELLER); node 5, an Edge Node, buys from its wallet
 * (DEVNET_MARKETPLACE_BUYER); node 6, an Edge Node, buys from a Conviction
 * Account that a fresh wallet owns and grants it from its own transactions
 * (DEVNET_MARKETPLACE_ACCOUNT_BUYER).
 *
 * In order:
 *   1. The seller tests a service's backend, adds two services from the next
 *      epoch, one with a backend key, and a third with no epoch, so from the
 *      running one, and restarts. The third is offered at once, reaches the
 *      buyers' catalogs, and is withdrawn; in the next epoch the other two
 *      offers reach the buyers' catalogs through the MCG, and a service
 *      listed from the epoch that ended is refused.
 *   2. The wallet buyer funds the epoch and saves a standing plan; the account
 *      buyer is granted by the account owner's wallet and pays from the
 *      account's base. The chain and each buyer's records agree.
 *   3. Calls through both gateways reach the seller, which serves them from
 *      its backend; the seller lands the receipts once it has a proof score;
 *      the chain, the buyer's reconciliation and statement and the seller's
 *      earnings agree. The seller withdraws one service, and its offer leaves
 *      the catalog.
 *   4. The buyer and the seller restart: the plan, the access key and both
 *      ledgers are kept, and the same key still calls.
 *   Then the epoch ends: the statement is final, the earnings show the ended
 *   epoch, and the plan funds the next epoch on its own.
 *
 * TIME WARP: the devnet's epochs are 30 days long, so the suite moves the
 * chain's clock to the start of the next epoch twice. Run it after the Random
 * Sampling and consensus suites (see ../_bootstrap/harness.ts).
 *
 * The nodes' config files are put back, and the nodes restarted, at the end.
 *
 * Preconditions: pnpm run build && ./scripts/devnet.sh start 6
 * Run: pnpm test:devnet:marketplace-flows
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import {
  createFreshPca,
  detectDevnet,
  readNodeConfig,
  waitFor,
  type DevnetNode,
  type DevnetState,
} from '../_bootstrap/harness';
import { answerText, COMPLETION_TOKENS, PROMPT_TOKENS, startBackendStub, type BackendStub } from './backend-stub';
import {
  MARKETPLACE as M,
  TRAC,
  api,
  chat,
  configText,
  editMarketplaceBlock,
  marketplaceBlock,
  marketplaceContracts,
  marketplaceFile,
  ok,
  receiptsLanded,
  restartNode,
  restoreConfig,
  sendPrepared,
  waitForMarketplace,
  warpToEpoch,
  type MarketplaceContracts,
} from './marketplace-devnet';

const envNode = (name: string, fallback: number): number => Number(process.env[name] ?? fallback);
const GRAPH_OWNER = 1;
const SELLER = envNode('DEVNET_MARKETPLACE_SELLER', 2);
const BUYER = envNode('DEVNET_MARKETPLACE_BUYER', 5);
const ACCOUNT_BUYER = envNode('DEVNET_MARKETPLACE_ACCOUNT_BUYER', 6);
const CORES = [1, 2, 3, 4];

const STAMP = Date.now().toString(36);
const MCG = `devnet-marketplace-${STAMP}`;
const MODEL_A = `urn:devnet:marketplace-flows:${STAMP}:echo-a`;
const MODEL_B = `urn:devnet:marketplace-flows:${STAMP}:echo-b`;
/** Added with no epoch, so listed from the running one, then withdrawn. */
const MODEL_NOW = `urn:devnet:marketplace-flows:${STAMP}:echo-now`;
const SERVICE_A = ethers.id(MODEL_A).toLowerCase();
const SERVICE_B = ethers.id(MODEL_B).toLowerCase();
const SERVICE_NOW = ethers.id(MODEL_NOW).toLowerCase();
const BACKEND_KEY_B = `devnet-backend-key-${STAMP}`;
/** Wei per token: what the seller asks, and the most the buyers pay. */
const PRICE = 1_000_000_000_000n;
const MAX_PRICE = 2n * PRICE;
/** What the seller bills for each call: the stub's prompt and completion tokens (chat asks for more than the stub writes). */
const UNITS_PER_CALL = PROMPT_TOKENS + COMPLETION_TOKENS;
const BUDGET = 10n * TRAC;

/** Generous: a devnet under a full sweep is slow. */
const LISTING_TIMEOUT_MS = 420_000;
const SCORE_TIMEOUT_MS = 600_000;

const setupOf = (model: string, backendModel: string, backendKey?: string) => ({
  kind: 'model',
  config: { model, pricePerUnit: String(PRICE), capacity: 4, backend: { kind: 'openai', baseUrl: stub.baseUrl, model: backendModel, timeoutMs: 20_000 } },
  ...(backendKey !== undefined ? { backendKey } : {}),
});

const budgetOf = (serviceId: string, value = BUDGET) => ({
  serviceId, serviceClass: 'inference', value: String(value), maxPricePerUnit: String(MAX_PRICE),
});

let state: DevnetState;
let chain: MarketplaceContracts;
let stub: BackendStub;
let seller: DevnetNode;
let buyer: DevnetNode;
let accountBuyer: DevnetNode;
let sellerId: number;
/** The epoch the suite starts in; the services are listed and bought in the next one. */
let E: number;
let firstBlock: number;
const savedConfigs = new Map<number, string>();

// What the steps hand on.
let buyerWallet: string;
let accountBuyerWallet: string;
let walletSubscription: string;
let accountSubscription: string;
let accountId: bigint;
let accessKey: { keyId: string; secret: string };
let accountKey: { keyId: string; secret: string };
let planSaved = false;
const calls: Array<{ via: 'wallet' | 'account'; serviceId: string; callId: string; units: number; value: bigint }> = [];

/** Each step runs only while every step before it passed: a later one would fail for the same reason. */
let broken: string | null = null;
function step(name: string, run: () => Promise<void>, timeoutMs: number): void {
  it(name, async (ctx) => {
    if (broken) ctx.skip(`an earlier step failed: ${broken}`);
    try {
      await run();
    } catch (err) {
      broken = name;
      throw err;
    }
  }, timeoutMs);
}

const sellerView = async () => ok(await api(seller, 'GET', `${M}/seller`), 'GET /seller');
const catalogOf = async (node: DevnetNode) => ok(await api(node, 'GET', `${M}/catalog`), `GET /catalog on node${node.num}`);
const statementOf = async (node: DevnetNode, epoch: number) =>
  (ok(await api(node, 'GET', `${M}/statements`), `GET /statements on node${node.num}`).statements as any[]).find((s) => s.epoch === epoch);
const sum = (values: bigint[]): bigint => values.reduce((a, b) => a + b, 0n);
const valueOf = (via: 'wallet' | 'account', serviceId?: string): bigint =>
  sum(calls.filter((c) => c.via === via && (serviceId === undefined || c.serviceId === serviceId)).map((c) => c.value));
/** A buyer's reconciliation for an epoch: subscription, service, seller, held receipts and value, landed, matched, landed value. */
const reconciledRows = async (node: DevnetNode, epoch: number) =>
  (ok(await api(node, 'GET', `${M}/reconciliation?epoch=${epoch}`), `GET /reconciliation on node${node.num}`).rows as any[])
    .map((r) => [r.subscriptionId.toLowerCase(), r.serviceId.toLowerCase(), Number(r.seller), r.held.count, r.held.value,
      r.landed.count, r.landed.matched, r.landed.value])
    .sort();
/** What `reconciledRows` shows once every call the suite made through `via` has landed and matched a receipt the buyer holds. */
const reconciledFromCalls = (via: 'wallet' | 'account', subscriptionId: string) => {
  const made = calls.filter((c) => c.via === via);
  return [...new Set(made.map((c) => c.serviceId))].map((serviceId) => {
    const n = made.filter((c) => c.serviceId === serviceId).length;
    return [subscriptionId.toLowerCase(), serviceId, Number(sellerId), 0, '0', n, n, String(valueOf(via, serviceId))];
  }).sort();
};

/** A call through `node`'s gateway that the seller serves, recorded for the checks that follow. */
async function servedCall(node: DevnetNode, key: { secret: string }, model: string, via: 'wallet' | 'account'): Promise<any> {
  const answer = ok(await chat(node, key.secret, model), `call ${model} through node${node.num}`);
  const serviceId = model.startsWith('0x') ? model.toLowerCase() : ethers.id(model).toLowerCase();
  expect(answer.marketplace).toMatchObject({ serviceId, seller: sellerId });
  // The call carries the list price; a subscription's discount applies only when its receipts land (3b).
  expect(Number(answer.marketplace.units), "the units billed: the stub's prompt and completion tokens").toBe(UNITS_PER_CALL);
  const value = BigInt(UNITS_PER_CALL) * PRICE;
  expect(BigInt(answer.marketplace.value), 'the value billed: those units at the listed price').toBe(value);
  calls.push({ via, serviceId, callId: answer.marketplace.callId, units: UNITS_PER_CALL, value });
  return answer;
}

/** Land what the seller holds, until it holds nothing that waits. */
async function landAll(): Promise<void> {
  await waitFor('the seller holds no receipts that wait to land', 300_000, 5_000, async () => {
    const view = await sellerView();
    if (BigInt(view.ledger.heldValue) === 0n) return view;
    await api(seller, 'POST', `${M}/seller/land`);
    return null;
  });
}

beforeAll(async () => {
  const detected = await detectDevnet(6);
  if (!detected) throw new Error('no devnet: run ./scripts/devnet.sh start 6 first');
  state = detected;
  chain = await marketplaceContracts(state);
  seller = readNodeConfig(SELLER);
  buyer = readNodeConfig(BUYER);
  accountBuyer = readNodeConfig(ACCOUNT_BUYER);
  for (const num of [SELLER, BUYER, ACCOUNT_BUYER]) savedConfigs.set(num, configText(num));

  const sellerStatus = ok(await api(seller, 'GET', `${M}/status`), 'seller status');
  expect(sellerStatus.role, `node${SELLER} sells, so it must be a Core Node`).toBe('core');
  sellerId = sellerStatus.identityId;
  expect(sellerId).toBeGreaterThan(0);
  E = sellerStatus.epoch;
  buyerWallet = ok(await api(buyer, 'GET', `${M}/status`), 'buyer status').buyerWallet;
  accountBuyerWallet = ok(await api(accountBuyer, 'GET', `${M}/status`), 'account buyer status').buyerWallet;
  firstBlock = await state.provider.getBlockNumber();

  stub = await startBackendStub(['echo-a', 'echo-b'], { 'echo-b': BACKEND_KEY_B });

  const owner = readNodeConfig(GRAPH_OWNER);
  const created = ok(await api(owner, 'POST', '/api/context-graph/create', {
    id: MCG,
    name: `Devnet marketplace ${STAMP}`,
    description: 'devnet marketplace-flows suite: the Marketplace Context Graph',
    accessPolicy: 0,
    publishPolicy: 1,
    register: true,
  }), `create ${MCG}`);
  expect(created.registered, `register ${MCG}: ${JSON.stringify(created)}`).toBe(true);
  // The other Core Nodes hold the graph too, to sign for the seller's offers. The seller and the buyers subscribe
  // themselves, as their marketplace starts, once the graph admits them.
  for (const num of CORES.filter((n) => n !== GRAPH_OWNER && n !== SELLER)) {
    const node = readNodeConfig(num);
    // Asked again while the node cannot read the new graph's authority on chain yet (a retryable 503).
    const subscribed = await waitFor(`node${num} subscribes to ${MCG}`, 120_000, 3_000, async () => {
      const answer = await api(node, 'POST', '/api/context-graph/subscribe', { contextGraphId: MCG });
      return answer.status === 503 && answer.json?.retryable === true ? null : answer;
    });
    ok(subscribed, `node${num} subscribes to ${MCG}`);
    await waitFor(`node${num} holds ${MCG} with its on-chain id`, 120_000, 2_000, async () => {
      const listed = await api(node, 'GET', '/api/context-graph/list');
      const graph = (listed.json?.contextGraphs ?? []).find((g: any) => g.id === MCG);
      return graph?.onChainId ? graph : null;
    });
  }
}, 300_000);

afterAll(async () => {
  // Nothing renews once the suite is over: the plan stops, and the keys are revoked.
  if (planSaved) await api(buyer, 'PUT', `${M}/plan`, { renew: false, source: { kind: 'wallet' }, services: [budgetOf(SERVICE_A)] }).catch(() => undefined);
  if (accessKey) await api(buyer, 'POST', `${M}/keys/${accessKey.keyId}/revoke`).catch(() => undefined);
  if (accountKey) await api(accountBuyer, 'POST', `${M}/keys/${accountKey.keyId}/revoke`).catch(() => undefined);
  for (const [num, text] of savedConfigs) {
    try {
      if (configText(num) === text) continue;
      restoreConfig(num, text);
      await restartNode(num);
    } catch (err) {
      console.warn(`cleanup: could not put node${num} back: ${(err as Error).message}`);
    }
  }
  await stub?.close();
}, 900_000);

describe.sequential('the marketplace on devnet nodes', () => {
  step('1a. the seller tests a backend and adds three services: two from the next epoch, and one, given no epoch, from the running one', async () => {
    editMarketplaceBlock(SELLER, (block) => ({
      ...block,
      contextGraphId: MCG,
      seller: {
        ...block.seller,
        tickSeconds: 5,
        landing: { ...block.seller?.landing, baseFeeCeilingGwei: 1_000, lastStretchBaseFeeCeilingGwei: 1_000, completedMarginSeconds: 0 },
      },
    }));

    const tested = ok(await api(seller, 'POST', `${M}/seller/offerings/test`, { setup: setupOf(MODEL_A, 'echo-a') }), 'test call A');
    expect(tested).toMatchObject({ ok: true, sample: answerText('echo-a') });
    const unkeyed = ok(await api(seller, 'POST', `${M}/seller/offerings/test`, { setup: setupOf(MODEL_B, 'echo-b') }), 'test call B without its key');
    expect(unkeyed.ok).toBe(false);
    expect(unkeyed.problem).toMatch(/401/);
    const keyed = ok(await api(seller, 'POST', `${M}/seller/offerings/test`, { setup: setupOf(MODEL_B, 'echo-b', BACKEND_KEY_B) }), 'test call B');
    expect(keyed).toMatchObject({ ok: true, sample: answerText('echo-b') });

    const addedA = ok(await api(seller, 'POST', `${M}/seller/offerings`, { setup: setupOf(MODEL_A, 'echo-a'), fromEpoch: E + 1 }), 'add A');
    expect(addedA).toMatchObject({ serviceId: SERVICE_A, waitsForRestart: true, restartNeeded: true, listing: null });
    const addedB = ok(await api(seller, 'POST', `${M}/seller/offerings`, { setup: setupOf(MODEL_B, 'echo-b', BACKEND_KEY_B), fromEpoch: E + 1 }), 'add B');
    expect(addedB).toMatchObject({ serviceId: SERVICE_B, waitsForRestart: true });
    const addedNow = ok(await api(seller, 'POST', `${M}/seller/offerings`, { setup: setupOf(MODEL_NOW, 'echo-a') }), 'add a service with no epoch');
    expect(addedNow).toMatchObject({ serviceId: SERVICE_NOW, waitsForRestart: true });

    const block = marketplaceBlock(SELLER)!;
    expect(block.contextGraphId).toBe(MCG);
    expect(block.seller.enabled, 'the first service added turns selling on').toBe(true);
    expect(block.seller.services.map((s: any) => [s.model, s.listFromEpoch]), 'the service given no epoch is listed from the running one')
      .toEqual([[MODEL_A, E + 1], [MODEL_B, E + 1], [MODEL_NOW, E]]);
    expect(block.seller.services[1].backend.apiKeyFile, 'the pasted key is kept in a file').toMatch(/backend-keys/);
    expect(JSON.stringify(block), 'the pasted key is not in the config').not.toContain(BACKEND_KEY_B);

    await restartNode(SELLER);
    await waitForMarketplace(seller, { selling: true });
    const view = await sellerView();
    expect(view.identityId).toBe(sellerId);
    expect(view.offerings.map((o: any) => o.serviceId).sort()).toEqual([SERVICE_A, SERVICE_B, SERVICE_NOW].sort());
    for (const o of view.offerings.filter((o: any) => o.serviceId !== SERVICE_NOW)) {
      expect(o.listing?.listed ?? false, `${o.serviceId} is not listed before epoch ${E + 1}`).toBe(false);
    }
    await waitFor(`the seller lists the service with no epoch in epoch ${E}`, LISTING_TIMEOUT_MS, 3_000, async () => {
      const offering = (await sellerView()).offerings.find((o: any) => o.serviceId === SERVICE_NOW);
      return offering?.listing?.listed ? offering : null;
    });
    expect(Number(await chain.chronos.getCurrentEpoch()), 'still the running epoch').toBe(E);
  }, LISTING_TIMEOUT_MS + 360_000);

  step('1b. the buyers turn buying on; their catalogs offer the service given no epoch in the running epoch, and not the other two yet; the seller withdraws it', async () => {
    for (const node of [buyer, accountBuyer]) {
      editMarketplaceBlock(node.num, (block) => ({ ...block, contextGraphId: MCG, tickSeconds: 5 }));
      const saved = ok(await api(node, 'PUT', `${M}/settings`, { buying: true }), `node${node.num} buying on`);
      expect(saved.restartNeeded).toBe(true);
      await restartNode(node.num);
      await waitForMarketplace(node, { buying: true });
      const catalog = await waitFor(`node${node.num} lists the service with no epoch`, LISTING_TIMEOUT_MS, 3_000, async () => {
        const c = await api(node, 'GET', `${M}/catalog`);
        return (c.json?.services ?? []).some((s: any) => s.serviceId === SERVICE_NOW) ? c.json : null;
      });
      expect(catalog.epoch, 'the running epoch').toBe(E);
      const card = catalog.services.find((s: any) => s.serviceId === SERVICE_NOW);
      expect(card).toMatchObject({ serviceClass: 'inference', label: MODEL_NOW, priceMin: String(PRICE), priceMax: String(PRICE) });
      expect(card.offers.map((o: any) => o.seller)).toEqual([sellerId]);
      const ids = catalog.services.map((s: any) => s.serviceId);
      expect(ids).not.toContain(SERVICE_A);
      expect(ids).not.toContain(SERVICE_B);
    }
    // Withdrawn, it leaves both catalogs: the steps that follow see the two services of the next epoch only.
    ok(await api(seller, 'POST', `${M}/seller/offerings/${SERVICE_NOW}/withdraw`), 'withdraw the service with no epoch');
    for (const node of [buyer, accountBuyer]) {
      await waitFor(`node${node.num} no longer lists the service with no epoch`, LISTING_TIMEOUT_MS, 3_000, async () =>
        (await catalogOf(node)).services.some((s: any) => s.serviceId === SERVICE_NOW) ? null : true);
    }
  }, 4 * LISTING_TIMEOUT_MS + 480_000);

  step('1c. in the next epoch the seller lists both services, and both buyers see the offers; a service from the epoch that ended is refused', async () => {
    await warpToEpoch(state, chain.chronos, E + 1);
    await waitFor('the seller lists A and B', LISTING_TIMEOUT_MS, 3_000, async () => {
      const view = await sellerView();
      return view.offerings.filter((o: any) => o.listing?.listed).length === 2 ? view : null;
    });
    // Epoch E is before the running one and at least 1, even on a fresh devnet: only the running epoch's rule refuses it.
    const past = await api(seller, 'POST', `${M}/seller/offerings`, { setup: setupOf(MODEL_A, 'echo-a'), fromEpoch: E });
    expect(past.status, `a service listed from epoch ${E}, before the running one: ${JSON.stringify(past.json)}`).toBe(400);
    expect(String(past.json?.error)).toContain(`the running epoch (${E + 1})`);
    for (const node of [buyer, accountBuyer]) {
      const catalog = await waitFor(`node${node.num} lists A and B`, LISTING_TIMEOUT_MS, 3_000, async () => {
        const c = await api(node, 'GET', `${M}/catalog`);
        const ids = (c.json?.services ?? []).map((s: any) => s.serviceId);
        return ids.includes(SERVICE_A) && ids.includes(SERVICE_B) ? c.json : null;
      });
      expect(catalog.epoch).toBe(E + 1);
      for (const [serviceId, model] of [[SERVICE_A, MODEL_A], [SERVICE_B, MODEL_B]]) {
        const card = catalog.services.find((s: any) => s.serviceId === serviceId);
        expect(card).toMatchObject({ serviceClass: 'inference', label: model, priceMin: String(PRICE), priceMax: String(PRICE) });
        expect(card.offers.map((o: any) => o.seller)).toEqual([sellerId]);
      }
    }
  }, 2 * LISTING_TIMEOUT_MS + 60_000);

  step('2a. the wallet buyer funds the epoch; the chain and its records agree', async () => {
    const request = { epoch: 'current', source: { kind: 'wallet' }, services: [budgetOf(SERVICE_A), budgetOf(SERVICE_B)] };
    const preview = ok(await api(buyer, 'POST', `${M}/subscriptions/preview`, request), 'preview');
    expect(preview).toMatchObject({ epoch: E + 1, source: { kind: 'wallet' }, value: String(2n * BUDGET), discountBps: 0 });
    expect(preview.refusal).toBeUndefined();
    const balance = await state.token.balanceOf(buyerWallet);

    const funded = ok(await api(buyer, 'POST', `${M}/subscriptions`, request), 'fund from the wallet');
    walletSubscription = String(await chain.ss.subscriptionIdOf(buyerWallet, E + 1)).toLowerCase();
    expect(funded.subscription.subscriptionId.toLowerCase()).toBe(walletSubscription);
    const onChain = await chain.sss.getSubscription(walletSubscription);
    expect(onChain.buyer).toBe(buyerWallet);
    expect(onChain.accountId).toBe(0n);
    expect(Number(onChain.epoch)).toBe(E + 1);
    expect(onChain.value).toBe(2n * BUDGET);
    expect(onChain.cost).toBe(BigInt(preview.cost));
    expect(balance - (await state.token.balanceOf(buyerWallet)), 'the wallet paid the cost').toBe(onChain.cost);
    const budgets = await chain.sss.getBudgets(walletSubscription);
    expect(budgets.map((b: any) => [String(b.serviceId).toLowerCase(), b.value, b.maxPricePerUnit]).sort())
      .toEqual([[SERVICE_A, BUDGET, MAX_PRICE], [SERVICE_B, BUDGET, MAX_PRICE]].sort());
    expect((await chain.qis.fundingIn(E + 1)).wallet, "the epoch's pool holds the wallet's payment").toBe(onChain.cost);

    const listed = ok(await api(buyer, 'GET', `${M}/subscriptions`), 'subscriptions').subscriptions;
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ epoch: E + 1, value: String(onChain.value), cost: String(onChain.cost), sessionKey: onChain.sessionKey, source: { kind: 'wallet' } });
    // The node's own records: the funding's block, and the session key the subscription names.
    expect(marketplaceFile(BUYER, 'fundings.json')?.[walletSubscription]).toBe(funded.blockNumber);
    expect(JSON.stringify(marketplaceFile(BUYER, 'session-keys.json')).toLowerCase()).toContain(String(onChain.sessionKey).toLowerCase());
    expect(await statementOf(buyer, E + 1)).toMatchObject({ final: false, paid: String(onChain.cost), value: String(onChain.value), calls: 0 });
  }, 180_000);

  step('2b. the wallet buyer saves a standing plan that renews into the next epoch', async () => {
    const saved = ok(await api(buyer, 'PUT', `${M}/plan`, {
      renew: true, renewUntilEpoch: E + 2, source: { kind: 'wallet' }, services: [budgetOf(SERVICE_A)],
    }), 'save the plan');
    planSaved = true;
    expect(saved).toMatchObject({ renew: true, renewUntilEpoch: E + 2, source: { kind: 'wallet' } });
    expect(saved.next, 'the plan funds the next epoch next').toMatchObject({ epoch: E + 2 });
    expect(saved.next.refusal).toBeUndefined();
    expect(marketplaceFile(BUYER, 'plan.json')).toMatchObject({ renew: true, renewUntilEpoch: E + 2 });
  }, 60_000);

  step('2c. an account owner grants the account buyer from its own wallet, and the buyer pays from the account', async () => {
    const pca = await createFreshPca(state, { committedTrac: 50_000n * TRAC });
    accountId = pca.accountId;
    const owner = pca.admin;
    const before = ok(await api(accountBuyer, 'GET', `${M}/accounts/of/${owner.address}`), 'accounts of the owner').accounts;
    expect(before).toEqual([expect.objectContaining({ accountId: String(accountId), serviceSpending: false, grant: null })]);

    const { endsAt } = ok(await api(accountBuyer, 'GET', `${M}/status`), 'status');
    const prepared = ok(await api(accountBuyer, 'POST', `${M}/accounts/${accountId}/wallet-grant`, {
      owner: owner.address, maxCostPerEpoch: String(100n * TRAC), expiresAt: endsAt + 30 * 86_400,
    }), 'prepare the grant');
    expect(prepared.transactions.map((t: any) => t.purpose)).toEqual(['service-spending', 'add-buyer']);
    for (const tx of prepared.transactions) await sendPrepared(owner, state.provider, tx);
    const granted = ok(await api(accountBuyer, 'GET', `${M}/accounts/of/${owner.address}`), 'accounts of the owner').accounts[0];
    expect(granted).toMatchObject({ serviceSpending: true, grant: { live: true } });
    expect(await chain.sss.isGrantActive(accountId, accountBuyerWallet)).toBe(true);

    const allowance = await chain.ss.currentWindowAllowance(accountId);
    const request = { epoch: 'current', source: { kind: 'account', accountId: String(accountId) }, services: [budgetOf(SERVICE_A)] };
    const preview = ok(await api(accountBuyer, 'POST', `${M}/subscriptions/preview`, request), 'preview from the account');
    expect(preview.refusal).toBeUndefined();
    const funded = ok(await api(accountBuyer, 'POST', `${M}/subscriptions`, request), 'fund from the account');
    accountSubscription = String(await chain.ss.subscriptionIdOf(accountBuyerWallet, E + 1)).toLowerCase();
    expect(funded.subscription.subscriptionId.toLowerCase()).toBe(accountSubscription);
    const onChain = await chain.sss.getSubscription(accountSubscription);
    expect(onChain.accountId).toBe(accountId);
    expect(onChain.buyer).toBe(accountBuyerWallet);
    expect(onChain.cost).toBe(BigInt(preview.cost));
    expect(Number(onChain.discountBps), "the account's discount, as the preview gave it").toBe(preview.discountBps);
    expect(onChain.spentFromWindow, "paid from the account's base").toBe(onChain.cost);
    expect(onChain.spentFromTopUp).toBe(0n);
    const after = await chain.ss.currentWindowAllowance(accountId);
    expect(allowance.baseRemaining - after.baseRemaining).toBe(onChain.cost);
    expect((await chain.qis.fundingIn(E + 1)).account, "the epoch's pool holds the account's payment").toBe(onChain.cost);
    // The node lists the accounts that granted its buyer wallet from the chain's event logs. When that read takes
    // longer than the view waits, as the first read after a restart can on a busy devnet, the view answers with the
    // list it read last and `accountsPending: true`. Wait for an answer that lists the account.
    const account = await waitFor(`node${ACCOUNT_BUYER} lists account ${accountId}`, 120_000, 2_000, async () =>
      ok(await api(accountBuyer, 'GET', `${M}/accounts`), 'accounts').accounts.find((a: any) => a.accountId === String(accountId)) ?? null);
    expect(account.grant).toMatchObject({ buyer: accountBuyerWallet, live: true, usedThisEpoch: String(onChain.cost) });
    expect(await statementOf(accountBuyer, E + 1)).toMatchObject({ final: false, paid: String(onChain.cost), source: { kind: 'account', accountId: String(accountId) } });
  }, 300_000);

  step('3a. calls through both gateways reach the seller, which serves them from its backend', async () => {
    const answeredA = stub.answeredFor('echo-a').length;
    const answeredB = stub.answeredFor('echo-b').length;
    accessKey = ok(await api(buyer, 'POST', `${M}/keys`, { label: `devnet ${STAMP}`, budget: String(BUDGET), rps: 50 }), 'access key');
    expect(accessKey.secret).toBeTruthy();
    expect((await chat(buyer, '', MODEL_A)).status, 'a call without a key').toBe(401);
    expect((await chat(buyer, 'not-a-key', MODEL_A)).status, 'a call with a key the node did not make').toBe(401);

    const first = await servedCall(buyer, accessKey, MODEL_A, 'wallet');
    expect(first.choices[0].message.content).toBe(answerText('echo-a'));
    await servedCall(buyer, accessKey, SERVICE_A, 'wallet');
    const keyed = await servedCall(buyer, accessKey, MODEL_B, 'wallet');
    expect(keyed.choices[0].message.content).toBe(answerText('echo-b'));
    expect(stub.answeredFor('echo-b').every((c) => c.authorized), 'the seller sent the backend key it keeps').toBe(true);

    accountKey = ok(await api(accountBuyer, 'POST', `${M}/keys`, { label: `devnet ${STAMP}`, budget: String(BUDGET), rps: 50 }), 'account access key');
    await servedCall(accountBuyer, accountKey, MODEL_A, 'account');
    const notFunded = await chat(accountBuyer, accountKey.secret, MODEL_B);
    expect(notFunded, 'a service its subscription does not fund').toMatchObject({ status: 402, json: { error: { code: 'no_subscription' } } });

    expect(stub.answeredFor('echo-a').length - answeredA, 'the backend answered each call to A').toBe(3);
    expect(stub.answeredFor('echo-b').length - answeredB, 'the backend answered each call to B').toBe(1);
    const view = await sellerView();
    expect(BigInt(view.ledger.heldValue), 'the seller holds a receipt of each call').toBe(valueOf('wallet') + valueOf('account'));
  }, 180_000);

  step('3b. once the seller has a proof score in the epoch, its receipts land, and the chain counts them', async () => {
    await waitFor(`node${SELLER} has a proof score in epoch ${E + 1}`, SCORE_TIMEOUT_MS, 5_000, async () =>
      (await sellerView()).scoredThisEpoch ? true : null);
    await landAll();
    const view = await sellerView();
    const total = valueOf('wallet') + valueOf('account');
    expect(BigInt(view.ledger.landedValue)).toBe(total);
    expect(view.batches.length).toBeGreaterThan(0);

    const landed = await receiptsLanded(chain.qs, firstBlock, [walletSubscription, accountSubscription]);
    expect(sum(landed.map((l) => l.itemCount))).toBe(BigInt(calls.length));
    expect(sum(landed.map((l) => l.value))).toBe(total);
    for (const l of landed) expect(l.seller).toBe(BigInt(sellerId));
    const budgets = await chain.sss.getBudgets(walletSubscription);
    for (const [index, budget] of budgets.entries()) {
      const serviceId = String(budget.serviceId).toLowerCase();
      expect(await chain.qis.budgetUsed(walletSubscription, index), `budget ${serviceId} used`).toBe(valueOf('wallet', serviceId));
    }
    expect(await chain.qis.budgetUsed(accountSubscription, 0)).toBe(valueOf('account'));
    // R, the seller's served value: what each group counted, at its subscription's discount.
    const discountOf = new Map<string, bigint>();
    for (const id of [walletSubscription, accountSubscription]) discountOf.set(id, BigInt((await chain.sss.getSubscription(id)).discountBps));
    const served = await chain.qis.getNodeEpoch(sellerId, E + 1);
    expect(served.servedValue, "the seller's served value in the epoch")
      .toBe(sum(landed.map((l) => (l.counted * (10_000n - discountOf.get(l.subscriptionId)!)) / 10_000n)));
  }, SCORE_TIMEOUT_MS + 360_000);

  step("3c. the buyer's reconciliation and statement, and the seller's earnings, show the calls", async () => {
    const landed = await receiptsLanded(chain.qs, firstBlock, [walletSubscription]);
    const counted = sum(landed.map((l) => l.counted));
    // Each buyer matches every receipt that landed to a call it made: a row per service it called, none held.
    const buyers = [[buyer, 'wallet', walletSubscription], [accountBuyer, 'account', accountSubscription]] as const;
    for (const [node, via, subscriptionId] of buyers) {
      const expected = reconciledFromCalls(via, subscriptionId);
      let rows = await reconciledRows(node, E + 1);
      for (const until = Date.now() + 30_000; JSON.stringify(rows) !== JSON.stringify(expected) && Date.now() < until;) {
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        rows = await reconciledRows(node, E + 1);
      }
      expect(rows, `the ${via} buyer's reconciliation: subscription, service, seller, held, held value, landed, matched, landed value`)
        .toEqual(expected);
    }
    const statement = await statementOf(buyer, E + 1);
    expect(statement).toMatchObject({ final: false, calls: 3, counted: String(counted), held: '0' });
    expect(statement.lines.map((l: any) => [l.serviceId.toLowerCase(), l.seller, l.calls]).sort())
      .toEqual([[SERVICE_A, sellerId, 2], [SERVICE_B, sellerId, 1]].sort());
    expect(statement.lines.flatMap((l: any) => l.txs).length).toBeGreaterThan(0);
    const keys = ok(await api(buyer, 'GET', `${M}/keys`), 'keys').keys;
    expect(keys.find((k: any) => k.keyId === accessKey.keyId), 'the key is listed, without its secret').toBeDefined();
    expect(JSON.stringify(keys)).not.toContain(accessKey.secret);

    const earnings = ok(await api(seller, 'GET', `${M}/seller/earnings`), 'earnings');
    expect(earnings.epoch).toBe(E + 1);
    expect(earnings.served.calls).toBe(calls.length);
    expect(BigInt(earnings.landed.value)).toBe(valueOf('wallet') + valueOf('account'));
    expect(earnings.waiting.receipts).toBe(0);
    expect(BigInt(earnings.pool.value), "the epoch's pool holds both buyers' payments").toBeGreaterThan(0n);
    expect(earnings.proved).toBe(true);
  }, 120_000);

  step('3d. the seller withdraws service B: its offer leaves the catalog, and calls to it stop', async () => {
    ok(await api(seller, 'POST', `${M}/seller/offerings/${SERVICE_B}/withdraw`), 'withdraw B');
    await waitFor('the seller shows B withdrawn', LISTING_TIMEOUT_MS, 3_000, async () => {
      const offering = (await sellerView()).offerings.find((o: any) => o.serviceId === SERVICE_B);
      return offering?.listing?.withdrawn ? offering : null;
    });
    await waitFor(`node${BUYER} no longer lists B`, LISTING_TIMEOUT_MS, 3_000, async () => {
      const ids = (await catalogOf(buyer)).services.map((s: any) => s.serviceId);
      return ids.includes(SERVICE_A) && !ids.includes(SERVICE_B) ? true : null;
    });
    const answered = stub.answeredFor('echo-b').length;
    // Its budget is funded, but no seller offers it any more.
    const refused = await chat(buyer, accessKey.secret, MODEL_B);
    expect(refused, 'a call to the withdrawn service').toMatchObject({ status: 503, json: { error: { code: 'no_seller' } } });
    expect(stub.answeredFor('echo-b')).toHaveLength(answered);
  }, 2 * LISTING_TIMEOUT_MS + 60_000);

  step('4. the buyer and the seller restart; the plan, the key and both ledgers are kept, and the key still calls', async () => {
    const before = {
      plan: ok(await api(buyer, 'GET', `${M}/plan`), 'plan'),
      subscriptions: ok(await api(buyer, 'GET', `${M}/subscriptions`), 'subscriptions'),
      statement: await statementOf(buyer, E + 1),
      key: ok(await api(buyer, 'GET', `${M}/keys`), 'keys').keys.find((k: any) => k.keyId === accessKey.keyId),
      ledger: (await sellerView()).ledger,
      earnings: ok(await api(seller, 'GET', `${M}/seller/earnings`), 'earnings'),
    };
    await restartNode(BUYER);
    await restartNode(SELLER);
    await waitForMarketplace(buyer, { buying: true });
    await waitForMarketplace(seller, { selling: true });

    expect(ok(await api(buyer, 'GET', `${M}/plan`), 'plan')).toEqual(before.plan);
    expect(ok(await api(buyer, 'GET', `${M}/subscriptions`), 'subscriptions')).toEqual(before.subscriptions);
    expect(await statementOf(buyer, E + 1)).toEqual(before.statement);
    expect(ok(await api(buyer, 'GET', `${M}/keys`), 'keys').keys.find((k: any) => k.keyId === accessKey.keyId)).toEqual(before.key);
    expect((await sellerView()).ledger).toEqual(before.ledger);
    const earnings = ok(await api(seller, 'GET', `${M}/seller/earnings`), 'earnings');
    expect({ served: earnings.served, landed: earnings.landed }).toEqual({ served: before.earnings.served, landed: before.earnings.landed });

    // The restarted buyer finds the restarted seller's offer again, and the same key calls it.
    await waitFor(`node${BUYER} lists A after the restarts`, LISTING_TIMEOUT_MS, 3_000, async () =>
      (await catalogOf(buyer)).services.some((s: any) => s.serviceId === SERVICE_A) ? true : null);
    const answered = stub.answeredFor('echo-a').length;
    await servedCall(buyer, accessKey, MODEL_A, 'wallet');
    expect(stub.answeredFor('echo-a')).toHaveLength(answered + 1);
    await landAll();
    expect((await statementOf(buyer, E + 1)).calls).toBe(4);
  }, 2 * LISTING_TIMEOUT_MS + 600_000);

  step('5. once the epoch ends, the statement is final, the earnings show it, and the plan funds the next epoch', async () => {
    await warpToEpoch(state, chain.chronos, E + 2);
    const landed = await receiptsLanded(chain.qs, firstBlock, [walletSubscription]);
    const counted = sum(landed.map((l) => l.counted));
    const value = (await chain.sss.getSubscription(walletSubscription)).value as bigint;
    const statement = await waitFor(`the statement of epoch ${E + 1} is final`, 120_000, 3_000, async () => {
      const s = await statementOf(buyer, E + 1);
      return s?.final ? s : null;
    });
    expect(statement).toMatchObject({ calls: 4, counted: String(counted), held: '0', unused: String(value - counted) });

    const earnings = ok(await api(seller, 'GET', `${M}/seller/earnings`), 'earnings');
    expect(earnings.epoch).toBe(E + 2);
    const ended = earnings.ended.find((e: any) => e.epoch === E + 1);
    expect(ended, `the earnings show epoch ${E + 1}: ${JSON.stringify(earnings.ended)}`).toBeDefined();
    expect(BigInt(ended.landed)).toBe(valueOf('wallet') + valueOf('account'));
    expect(BigInt(ended.pool)).toBe(await chain.qs.epochPool(E + 1));
    expect(ended.proved).toBe(true);
    expect(ended.shareBps).toBeGreaterThan(0);

    const renewed = String(await chain.ss.subscriptionIdOf(buyerWallet, E + 2)).toLowerCase();
    await waitFor(`the plan funds epoch ${E + 2}`, 180_000, 3_000, async () =>
      (await chain.sss.subscriptionExists(renewed)) ? true : null);
    const next = await chain.sss.getSubscription(renewed);
    expect(next.accountId).toBe(0n);
    expect(next.value).toBe(BUDGET);
    expect((await chain.sss.getBudgets(renewed)).map((b: any) => String(b.serviceId).toLowerCase())).toEqual([SERVICE_A]);
  }, 480_000);
});
