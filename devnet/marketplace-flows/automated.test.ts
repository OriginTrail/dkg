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
 *   1. The seller tests its backends and adds three services: A and B from the
 *      next epoch, B with a backend key, and C, whose backend it calls through
 *      OpenAI's Responses API, with no epoch, so from the running one. It
 *      restarts and offers C at once; in the next epoch all three offers reach
 *      the buyers' catalogs through the MCG, and a service listed from the
 *      epoch that ended is refused.
 *   2. The wallet buyer funds the epoch and saves a standing plan; the account
 *      buyer is granted by the account owner's wallet and pays from the
 *      account's base. The chain and each buyer's records agree.
 *   3. Calls through both gateways reach the seller, which serves them from
 *      its backend: plain calls; a call of 3 MB to A, which states its context;
 *      a call with tools to C, and the call with the
 *      tool's result; and streamed calls, which the gateway answers whole once
 *      they are paid. The seller lands the receipts once it has a proof score;
 *      the chain, the buyers' reconciliations and statements and the seller's
 *      earnings agree. A call its backend refuses holds its most of the budget
 *      until the next one, signed under the same nonce, has landed. The seller
 *      withdraws service B, and its offer leaves the catalog.
 *   4. Mid-epoch, ServiceSubscriptions is replaced through the Hub, as a deploy
 *      on a live network replaces it. Both buyers' nodes take up the new
 *      contract; a grant consent signed for the old one and not yet sent is
 *      refused by the new one, and the node signs it again; the account buyer
 *      tops up through the new contract; calls go on and land, and the chain,
 *      both buyers' statements and the seller's earnings still agree.
 *   5. The buyer and the seller restart: the plan, the access key and both
 *      ledgers are kept, and the same key still calls.
 *   Then the epoch ends: the statement is final, the earnings show the ended
 *   epoch, and the plan funds the next epoch on its own.
 *
 * TIME WARP: the devnet's epochs are 30 days long, so the suite moves the
 * chain's clock to the start of the next epoch twice. Run it after the Random
 * Sampling and consensus suites (see ../_bootstrap/harness.ts).
 *
 * The nodes' config files are put back, and the nodes restarted, at the end.
 * The replacement ServiceSubscriptions stays in the Hub: the devnet's own
 * build, as the one it replaced.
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
import {
  answerText,
  COMPLETION_TOKENS,
  PROMPT_TOKENS,
  startBackendStub,
  TOOL_ARGUMENTS,
  toolAnswerText,
  type BackendStub,
} from './backend-stub';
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
  marketplaceBlock,
  marketplaceContracts,
  marketplaceFile,
  ok,
  putConfigsBack,
  receiptsLanded,
  replaceInHub,
  restartNode,
  revertOf,
  sendPrepared,
  streamedChat,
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
const MODEL_C = `urn:devnet:marketplace-flows:${STAMP}:echo-tools`;
/** Offered from an epoch that has ended, and refused. */
const MODEL_PAST = `urn:devnet:marketplace-flows:${STAMP}:echo-past`;
const SERVICE_A = ethers.id(MODEL_A).toLowerCase();
const SERVICE_B = ethers.id(MODEL_B).toLowerCase();
const SERVICE_C = ethers.id(MODEL_C).toLowerCase();
const BACKEND_KEY_B = `devnet-backend-key-${STAMP}`;
/** The context the seller states for A, in tokens, the most a setting may: A takes the largest calls there are, 5 MiB. */
const CONTEXT_A = 1_048_576;
const LARGEST_BODY_A = 5 * CONTEXT_A - 8_192;
/** Wei per token: what the seller asks, and the most the buyers pay. */
const PRICE = 1_000_000_000_000n;
const MAX_PRICE = 2n * PRICE;
/** What the seller bills for each call: the stub's prompt and completion tokens (every call asks for more than the stub writes). */
const UNITS_PER_CALL = PROMPT_TOKENS + COMPLETION_TOKENS;
const BUDGET = 10n * TRAC;
/** The output limit of C's calls: the Responses API takes no fewer than 16 tokens, and the seller sends the call's limit as its own. */
const C_CALL = { max_tokens: 32 };
/** The tool of the calls with tools, and what the client's run of it returns. */
const TOOL = {
  type: 'function',
  function: {
    name: 'lookup_word',
    description: 'Looks a word up in the devnet glossary.',
    parameters: { type: 'object', properties: { word: { type: 'string' } }, required: ['word'] },
  },
};
const TOOL_RESULT = 'devnet: a network of nodes run for tests';
const ASK = { role: 'user', content: 'Look up the word devnet.' };

/** Generous: a devnet under a full sweep is slow. */
const LISTING_TIMEOUT_MS = 420_000;
const SCORE_TIMEOUT_MS = 600_000;

const setupOf = (model: string, backendModel: string, options: { backendKey?: string; api?: 'responses'; contextTokens?: number } = {}) => ({
  kind: 'model',
  config: {
    model, pricePerUnit: String(PRICE), capacity: 4, ...(options.contextTokens ? { contextTokens: options.contextTokens } : {}),
    backend: { kind: 'openai', baseUrl: stub.baseUrl, model: backendModel, timeoutMs: 20_000, ...(options.api ? { api: options.api } : {}) },
  },
  ...(options.backendKey !== undefined ? { backendKey: options.backendKey } : {}),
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
/** The epoch the suite starts in; A and B are listed, and all three services bought, in the next one. */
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
/** The ServiceSubscriptions the devnet started with, and the one that replaced it in the Hub. */
let replaced: { old: ethers.Contract; address: string; blockNumber: number };
/** A grant to the account buyer from a second account, prepared before the replacement and held unsent by its owner. */
let held: { accountId: bigint; owner: ethers.Wallet; prepared: any };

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
const callsBy = (via: 'wallet' | 'account') => calls.filter((c) => c.via === via);
/** A buyer's reconciliation for an epoch: subscription, service, seller, held receipts and value, landed, matched, landed value. */
const reconciledRows = async (node: DevnetNode, epoch: number) =>
  (ok(await api(node, 'GET', `${M}/reconciliation?epoch=${epoch}`), `GET /reconciliation on node${node.num}`).rows as any[])
    .map((r) => [r.subscriptionId.toLowerCase(), r.serviceId.toLowerCase(), Number(r.seller), r.held.count, r.held.value,
      r.landed.count, r.landed.matched, r.landed.value])
    .sort();
/** What `reconciledRows` shows once every call the suite made through `via` has landed and matched a receipt the buyer holds. */
const reconciledFromCalls = (via: 'wallet' | 'account', subscriptionId: string) => {
  const made = callsBy(via);
  return [...new Set(made.map((c) => c.serviceId))].map((serviceId) => {
    const n = made.filter((c) => c.serviceId === serviceId).length;
    return [subscriptionId.toLowerCase(), serviceId, Number(sellerId), 0, '0', n, n, String(valueOf(via, serviceId))];
  }).sort();
};
/** A buyer's statement lines, as the calls the suite made through `via` make them: service, seller, calls. */
const linesFromCalls = (via: 'wallet' | 'account') => {
  const made = callsBy(via);
  return [...new Set(made.map((c) => c.serviceId))]
    .map((serviceId) => [serviceId, sellerId, made.filter((c) => c.serviceId === serviceId).length]).sort();
};
/** The terms of a grant consent, as `ServiceSubscriptions.hashGrant` takes them. */
const termsOf = (consent: any) => [
  BigInt(consent.terms.accountId), consent.terms.buyer, BigInt(consent.terms.maxCostPerEpoch), consent.terms.expiresAt, BigInt(consent.terms.nonce),
];
/** Revert decoding: ServiceSubscriptions' own errors, and the Hub's refusal its storage answers a contract the Hub no longer names with. */
const SUBSCRIPTION_ERRORS = ['ServiceSubscriptions', 'ServiceSubscriptionsStorage'];

/** A card of the catalog `catalog`: `model`'s service, offered by the seller alone, at the list price. */
function expectOffered(catalog: any, serviceId: string, model: string): void {
  const card = catalog.services.find((s: any) => s.serviceId === serviceId);
  expect(card, `${model} in the catalog`).toMatchObject({ serviceClass: 'inference', label: model, priceMin: String(PRICE), priceMax: String(PRICE) });
  expect(card.offers.map((o: any) => o.seller)).toEqual([sellerId]);
}

/** Record a call the seller served, from the gateway's answer, for the checks that follow. */
function recordCall(via: 'wallet' | 'account', model: string, marketplace: any): void {
  const serviceId = model.startsWith('0x') ? model.toLowerCase() : ethers.id(model).toLowerCase();
  expect(marketplace).toMatchObject({ serviceId, seller: sellerId });
  // The call carries the list price; a subscription's discount applies only when its receipts land (3d).
  expect(Number(marketplace.units), "the units billed: the stub's prompt and completion tokens").toBe(UNITS_PER_CALL);
  const value = BigInt(UNITS_PER_CALL) * PRICE;
  expect(BigInt(marketplace.value), 'the value billed: those units at the listed price').toBe(value);
  calls.push({ via, serviceId, callId: marketplace.callId, units: UNITS_PER_CALL, value });
}

/** A call through `node`'s gateway that the seller serves, recorded for the checks that follow. */
async function servedCall(
  node: DevnetNode,
  key: { secret: string },
  model: string,
  via: 'wallet' | 'account',
  body: Record<string, unknown> = {},
): Promise<any> {
  const answer = ok(await chat(node, key.secret, model, body), `call ${model} through node${node.num}`);
  recordCall(via, model, answer.marketplace);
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

/** Every call so far has landed: the seller's ledger, the ReceiptsLanded events, each budget's use and the seller's served value say so. */
async function expectLandedOnChain(): Promise<void> {
  const total = valueOf('wallet') + valueOf('account');
  const view = await sellerView();
  expect(BigInt(view.ledger.landedValue), "the seller's landed value").toBe(total);
  expect(view.batches.length).toBeGreaterThan(0);
  const landed = await receiptsLanded(chain.qs, firstBlock, [walletSubscription, accountSubscription]);
  expect(sum(landed.map((l) => l.itemCount)), 'the receipts landed').toBe(BigInt(calls.length));
  expect(sum(landed.map((l) => l.value)), 'the value landed').toBe(total);
  for (const l of landed) expect(l.seller).toBe(BigInt(sellerId));
  for (const [subscriptionId, via] of [[walletSubscription, 'wallet'], [accountSubscription, 'account']] as const) {
    const budgets = await chain.sss.getBudgets(subscriptionId);
    for (const [index, budget] of budgets.entries()) {
      const serviceId = String(budget.serviceId).toLowerCase();
      expect(await chain.qis.budgetUsed(subscriptionId, index), `the ${via} buyer's budget ${serviceId} used`).toBe(valueOf(via, serviceId));
    }
  }
  // R, the seller's served value: what each group counted, at its subscription's discount.
  const discountOf = new Map<string, bigint>();
  for (const id of [walletSubscription, accountSubscription]) discountOf.set(id, BigInt((await chain.sss.getSubscription(id)).discountBps));
  const served = await chain.qis.getNodeEpoch(sellerId, E + 1);
  expect(served.servedValue, "the seller's served value in the epoch")
    .toBe(sum(landed.map((l) => (l.counted * (10_000n - discountOf.get(l.subscriptionId)!)) / 10_000n)));
}

/**
 * Once every call has landed: each buyer's reconciliation matches every receipt to a call it made, and its statement
 * of the epoch counts those calls and what the chain counted of them, and what it paid and funded, as its
 * subscription on chain says; the epoch's pool holds what each paid; the seller's earnings show the calls, what
 * landed and the pool, as the chain gives it.
 */
async function expectLedgersAgree(): Promise<void> {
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
    const onChain = await chain.sss.getSubscription(subscriptionId);
    const counted = sum((await receiptsLanded(chain.qs, firstBlock, [subscriptionId])).map((l) => l.counted));
    const statement = await statementOf(node, E + 1);
    expect(statement, `the ${via} buyer's statement of epoch ${E + 1}`).toMatchObject({
      final: false, calls: callsBy(via).length, counted: String(counted), held: '0', paid: String(onChain.cost), value: String(onChain.value),
    });
    expect(statement.lines.map((l: any) => [l.serviceId.toLowerCase(), l.seller, l.calls]).sort(), `the ${via} buyer's statement lines`)
      .toEqual(linesFromCalls(via));
    expect(statement.lines.flatMap((l: any) => l.txs).length).toBeGreaterThan(0);
  }
  const funding = await chain.qis.fundingIn(E + 1);
  expect(funding.wallet, "the epoch's pool holds what the wallet buyer paid").toBe((await chain.sss.getSubscription(walletSubscription)).cost);
  expect(funding.account, "the epoch's pool holds what the account buyer paid").toBe((await chain.sss.getSubscription(accountSubscription)).cost);

  const earnings = ok(await api(seller, 'GET', `${M}/seller/earnings`), 'earnings');
  expect(earnings.epoch).toBe(E + 1);
  expect(earnings.served.calls).toBe(calls.length);
  expect(BigInt(earnings.landed.value)).toBe(valueOf('wallet') + valueOf('account'));
  expect(earnings.waiting.receipts).toBe(0);
  expect(BigInt(earnings.pool.value), "the epoch's pool, as the chain gives it").toBe(await chain.qs.epochPool(E + 1));
  expect(earnings.proved).toBe(true);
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

  stub = await startBackendStub(['echo-a', 'echo-b', 'echo-tools'], { 'echo-b': BACKEND_KEY_B });

  await createMarketplaceGraph(readNodeConfig(GRAPH_OWNER), MCG, CORES.filter((n) => n !== GRAPH_OWNER && n !== SELLER).map(readNodeConfig));
}, 300_000);

afterAll(async () => {
  // Nothing renews once the suite is over: the plan stops, and the keys are revoked.
  if (planSaved) await api(buyer, 'PUT', `${M}/plan`, { renew: false, source: { kind: 'wallet' }, services: [budgetOf(SERVICE_A)] }).catch(() => undefined);
  if (accessKey) await api(buyer, 'POST', `${M}/keys/${accessKey.keyId}/revoke`).catch(() => undefined);
  if (accountKey) await api(accountBuyer, 'POST', `${M}/keys/${accountKey.keyId}/revoke`).catch(() => undefined);
  await stub?.close();
  // Last: it fails when a node could not be put back.
  await putConfigsBack(savedConfigs);
}, 900_000);

describe.sequential('the marketplace on devnet nodes', () => {
  step('1a. the seller tests three backends and adds three services: A and B from the next epoch, C, given no epoch, from the running one', async () => {
    editMarketplaceBlock(SELLER, (block) => ({
      ...block,
      contextGraphId: MCG,
      seller: { ...block.seller, ...QUICK_SELLER, landing: { ...block.seller?.landing, ...QUICK_SELLER.landing } },
    }));

    const tested = ok(await api(seller, 'POST', `${M}/seller/offerings/test`, { setup: setupOf(MODEL_A, 'echo-a') }), 'test call A');
    expect(tested).toMatchObject({ ok: true, sample: answerText('echo-a') });
    const unkeyed = ok(await api(seller, 'POST', `${M}/seller/offerings/test`, { setup: setupOf(MODEL_B, 'echo-b') }), 'test call B without its key');
    expect(unkeyed.ok).toBe(false);
    expect(unkeyed.problem).toMatch(/401/);
    const keyed = ok(await api(seller, 'POST', `${M}/seller/offerings/test`, { setup: setupOf(MODEL_B, 'echo-b', { backendKey: BACKEND_KEY_B }) }), 'test call B');
    expect(keyed).toMatchObject({ ok: true, sample: answerText('echo-b') });
    const viaResponses = ok(await api(seller, 'POST', `${M}/seller/offerings/test`, { setup: setupOf(MODEL_C, 'echo-tools', { api: 'responses' }) }), 'test call C');
    expect(viaResponses).toMatchObject({ ok: true, sample: answerText('echo-tools') });
    expect(stub.answeredFor('echo-tools').map((c) => c.path), "C's backend is called through the Responses API").toEqual(['/v1/responses']);

    // An offer prices the epoch it is published in and the next: a service is listed from the running epoch on.
    const addedA = ok(await api(seller, 'POST', `${M}/seller/offerings`, { setup: setupOf(MODEL_A, 'echo-a', { contextTokens: CONTEXT_A }), fromEpoch: E + 1 }), 'add A');
    expect(addedA).toMatchObject({ serviceId: SERVICE_A, waitsForRestart: true, restartNeeded: true, listing: null });
    const addedB = ok(await api(seller, 'POST', `${M}/seller/offerings`, { setup: setupOf(MODEL_B, 'echo-b', { backendKey: BACKEND_KEY_B }), fromEpoch: E + 1 }), 'add B');
    expect(addedB).toMatchObject({ serviceId: SERVICE_B, waitsForRestart: true });
    const addedC = ok(await api(seller, 'POST', `${M}/seller/offerings`, { setup: setupOf(MODEL_C, 'echo-tools', { api: 'responses' }) }), 'add C, with no epoch');
    expect(addedC).toMatchObject({ serviceId: SERVICE_C, waitsForRestart: true });

    const block = marketplaceBlock(SELLER)!;
    expect(block.contextGraphId).toBe(MCG);
    expect(block.seller.enabled, 'the first service added turns selling on').toBe(true);
    expect(block.seller.services.map((s: any) => [s.model, s.listFromEpoch]), 'C, given no epoch, is listed from the running one')
      .toEqual([[MODEL_A, E + 1], [MODEL_B, E + 1], [MODEL_C, E]]);
    expect(block.seller.services[1].backend.apiKeyFile, 'the pasted key is kept in a file').toMatch(/backend-keys/);
    expect(JSON.stringify(block), 'the pasted key is not in the config').not.toContain(BACKEND_KEY_B);
    expect(block.seller.services[2].backend.api).toBe('responses');

    await restartNode(SELLER);
    await waitForMarketplace(seller, { selling: true });
    const view = await sellerView();
    expect(view.identityId).toBe(sellerId);
    expect(view.offerings.map((o: any) => o.serviceId).sort()).toEqual([SERVICE_A, SERVICE_B, SERVICE_C].sort());
    for (const o of view.offerings.filter((o: any) => o.serviceId !== SERVICE_C)) {
      expect(o.listing?.listed ?? false, `${o.serviceId} is not listed before epoch ${E + 1}`).toBe(false);
    }
    await waitFor(`the seller lists C in epoch ${E}`, LISTING_TIMEOUT_MS, 3_000, async () => {
      const offering = (await sellerView()).offerings.find((o: any) => o.serviceId === SERVICE_C);
      return offering?.listing?.listed ? offering : null;
    });
    expect(Number(await chain.chronos.getCurrentEpoch()), 'still the running epoch').toBe(E);
  }, LISTING_TIMEOUT_MS + 360_000);

  step('1b. the buyers turn buying on; their catalogs offer C in the running epoch, and not A or B yet', async () => {
    for (const node of [buyer, accountBuyer]) {
      editMarketplaceBlock(node.num, (block) => ({ ...block, contextGraphId: MCG, tickSeconds: 5 }));
      const saved = ok(await api(node, 'PUT', `${M}/settings`, { buying: true }), `node${node.num} buying on`);
      expect(saved.restartNeeded).toBe(true);
      await restartNode(node.num);
      await waitForMarketplace(node, { buying: true });
      const catalog = await waitFor(`node${node.num} lists C`, LISTING_TIMEOUT_MS, 3_000, async () => {
        const c = await api(node, 'GET', `${M}/catalog`);
        return (c.json?.services ?? []).some((s: any) => s.serviceId === SERVICE_C) ? c.json : null;
      });
      expect(catalog.epoch, 'the running epoch').toBe(E);
      expectOffered(catalog, SERVICE_C, MODEL_C);
      const ids = catalog.services.map((s: any) => s.serviceId);
      expect(ids).not.toContain(SERVICE_A);
      expect(ids).not.toContain(SERVICE_B);
    }
  }, 2 * LISTING_TIMEOUT_MS + 480_000);

  step('1c. in the next epoch the seller lists all three services, and both buyers see the offers; a service from the epoch that ended is refused', async () => {
    await warpToEpoch(state, chain.chronos, E + 1);
    await waitFor('the seller lists A, B and C', LISTING_TIMEOUT_MS, 3_000, async () => {
      const view = await sellerView();
      return view.offerings.filter((o: any) => o.listing?.listed).length === 3 ? view : null;
    });
    // Epoch E, before the running one, and at least 1 even on a fresh devnet: only the running epoch's rule refuses it.
    const past = await api(seller, 'POST', `${M}/seller/offerings`, { setup: setupOf(MODEL_PAST, 'echo-a'), fromEpoch: E });
    expect(past.status, `a service listed from epoch ${E}, before the running one: ${JSON.stringify(past.json)}`).toBe(400);
    expect(String(past.json?.error)).toContain(`the running epoch (${E + 1})`);
    for (const node of [buyer, accountBuyer]) {
      const catalog = await waitFor(`node${node.num} lists A, B and C`, LISTING_TIMEOUT_MS, 3_000, async () => {
        const c = await api(node, 'GET', `${M}/catalog`);
        const ids = (c.json?.services ?? []).map((s: any) => s.serviceId);
        return [SERVICE_A, SERVICE_B, SERVICE_C].every((id) => ids.includes(id)) ? c.json : null;
      });
      expect(catalog.epoch).toBe(E + 1);
      for (const [serviceId, model] of [[SERVICE_A, MODEL_A], [SERVICE_B, MODEL_B], [SERVICE_C, MODEL_C]]) expectOffered(catalog, serviceId, model);
    }
  }, 2 * LISTING_TIMEOUT_MS + 60_000);

  step('2a. the wallet buyer funds the epoch; the chain and its records agree', async () => {
    const request = { epoch: 'current', source: { kind: 'wallet' }, services: [budgetOf(SERVICE_A), budgetOf(SERVICE_B), budgetOf(SERVICE_C)] };
    const preview = ok(await api(buyer, 'POST', `${M}/subscriptions/preview`, request), 'preview');
    expect(preview).toMatchObject({ epoch: E + 1, source: { kind: 'wallet' }, value: String(3n * BUDGET), discountBps: 0 });
    expect(preview.refusal).toBeUndefined();
    const balance = await state.token.balanceOf(buyerWallet);

    const funded = ok(await api(buyer, 'POST', `${M}/subscriptions`, request), 'fund from the wallet');
    walletSubscription = String(await chain.ss.subscriptionIdOf(buyerWallet, E + 1)).toLowerCase();
    expect(funded.subscription.subscriptionId.toLowerCase()).toBe(walletSubscription);
    const onChain = await chain.sss.getSubscription(walletSubscription);
    expect(onChain.buyer).toBe(buyerWallet);
    expect(onChain.accountId).toBe(0n);
    expect(Number(onChain.epoch)).toBe(E + 1);
    expect(onChain.value).toBe(3n * BUDGET);
    expect(onChain.cost).toBe(BigInt(preview.cost));
    expect(balance - (await state.token.balanceOf(buyerWallet)), 'the wallet paid the cost').toBe(onChain.cost);
    const budgets = await chain.sss.getBudgets(walletSubscription);
    expect(budgets.map((b: any) => [String(b.serviceId).toLowerCase(), b.value, b.maxPricePerUnit]).sort())
      .toEqual([[SERVICE_A, BUDGET, MAX_PRICE], [SERVICE_B, BUDGET, MAX_PRICE], [SERVICE_C, BUDGET, MAX_PRICE]].sort());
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
    accountId = await accountThatGrants(state, accountBuyer, chain.chronos, E + 1);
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

  step('3a2. calls of 3 MB and of the largest body A states reach it and pay for the tokens the backend counted; one past what A takes is refused unsent', async () => {
    const models = ok(await api(buyer, 'GET', `${M}/v1/models`, undefined, accessKey.secret), 'models').data;
    expect(models.find((m: any) => m.service_id === SERVICE_A)).toMatchObject({ max_request_bytes: LARGEST_BODY_A, context_length: CONTEXT_A });
    expect(models.find((m: any) => m.service_id === SERVICE_B)).toMatchObject({ max_request_bytes: 516_096 });

    const content = 'A synthetic line of devnet text. '.repeat(91_000);
    const answered = stub.answeredFor('echo-a').length;
    const large = await servedCall(buyer, accessKey, MODEL_A, 'wallet', { messages: [{ role: 'user', content }] });
    expect(Number(large.marketplace.units), "the backend's count, not the call's size").toBe(UNITS_PER_CALL);
    const taken = stub.answeredFor('echo-a').slice(answered);
    expect(taken, 'the backend answered it once').toHaveLength(1);
    expect((taken[0]!.body.messages as Array<{ content: string }>)[0]!.content.length, 'it got the whole text').toBe(content.length);

    // The largest body, to the byte: past the 4 MiB that stream buffers often stop at.
    const filled = (bytes: number) => ({ messages: [{ role: 'user', content: 'x'.repeat(bytes) }], max_tokens: 16 });
    const most = LARGEST_BODY_A - JSON.stringify({ model: MODEL_A, ...filled(0) }).length;
    const largest = await servedCall(buyer, accessKey, MODEL_A, 'wallet', filled(most));
    expect(Number(largest.marketplace.units)).toBe(UNITS_PER_CALL);
    const all = stub.answeredFor('echo-a').slice(answered);
    expect(all, 'the backend answered each once').toHaveLength(2);
    expect((all[1]!.body.messages as Array<{ content: string }>)[0]!.content.length, 'it got all of the largest').toBe(most);

    // One the route still reads and the gateway refuses, and one the route does not read.
    for (const bytes of [most + 8_192, 5 * CONTEXT_A + 1]) {
      expect(await chat(buyer, accessKey.secret, MODEL_A, filled(bytes)), 'a call past what A takes')
        .toMatchObject({ status: 413, json: { error: { code: 'request_too_large' }, max_request_bytes: LARGEST_BODY_A } });
    }
    expect(stub.answeredFor('echo-a')).toHaveLength(answered + 2);
  }, 240_000);

  step("3b. a call with tools reaches C, which the seller calls through its backend's Responses API; the tool's result goes back in the next call", async () => {
    const sent = stub.calls.length;
    const asked = await servedCall(buyer, accessKey, MODEL_C, 'wallet', { ...C_CALL, messages: [ASK], tools: [TOOL], tool_choice: 'auto' });
    expect(asked.choices, 'the model called the tool').toEqual([{
      index: 0,
      message: { role: 'assistant', content: null, tool_calls: [{ id: expect.any(String), type: 'function', function: { name: TOOL.function.name, arguments: TOOL_ARGUMENTS } }] },
      finish_reason: 'tool_calls',
    }]);
    expect(asked.usage, "the backend's token counts").toEqual({ prompt_tokens: PROMPT_TOKENS, completion_tokens: COMPLETION_TOKENS, total_tokens: UNITS_PER_CALL });
    // The seller sent a Responses request: the history as input items, the function as a Responses tool, the call's
    // output limit as max_output_tokens, and nothing kept by the backend.
    const backendCalls = stub.calls.slice(sent);
    expect(backendCalls.map((c) => [c.path, c.model]), "the backend's calls").toEqual([['/v1/responses', 'echo-tools']]);
    expect(backendCalls[0]!.body).toMatchObject({
      model: 'echo-tools', input: [ASK], store: false, stream: false, max_output_tokens: C_CALL.max_tokens, tool_choice: 'auto',
      tools: [{ type: 'function', ...TOOL.function, strict: false }],
    });
    // The tool call is named by the backend's call_id, which links the tool's result to it, not by the id of the output item.
    const [item] = backendCalls[0]!.reply!.output as Array<{ id: string; call_id: string }>;
    expect(asked.choices[0].message.tool_calls[0].id, "the tool call's id").toBe(item!.call_id);
    expect(item!.call_id).not.toBe(item!.id);

    // The client runs the tool, and sends its result with the history: the backend gets the call and its output,
    // linked by the call's id, and answers with the result.
    const toolCall = asked.choices[0].message.tool_calls[0];
    const answered = await servedCall(buyer, accessKey, MODEL_C, 'wallet', {
      ...C_CALL,
      messages: [ASK, { role: 'assistant', content: null, tool_calls: [toolCall] }, { role: 'tool', tool_call_id: toolCall.id, content: TOOL_RESULT }],
      tools: [TOOL],
    });
    expect(answered.choices).toEqual([{ index: 0, message: { role: 'assistant', content: toolAnswerText('echo-tools', TOOL_RESULT) }, finish_reason: 'stop' }]);
    const followUp = stub.calls.slice(sent + 1);
    expect(followUp.map((c) => c.path)).toEqual(['/v1/responses']);
    expect(followUp[0]!.body.input, 'the history, as Responses input items').toEqual([
      ASK,
      { type: 'function_call', call_id: toolCall.id, name: TOOL.function.name, arguments: TOOL_ARGUMENTS },
      { type: 'function_call_output', call_id: toolCall.id, output: TOOL_RESULT },
    ]);
  }, 120_000);

  step('3c. a streamed call is answered whole once it is paid, as server-sent events, with tool calls too; a refused one keeps its status and JSON', async () => {
    const answered = stub.answeredFor('echo-a').length;
    const streamed = await streamedChat(buyer, accessKey.secret, MODEL_A);
    expect(streamed.status, streamed.text.slice(0, 1_000)).toBe(200);
    expect(streamed.contentType).toMatch(/^text\/event-stream/);
    expect(streamed.events.at(-1), 'the stream ends').toBe('[DONE]');
    const chunks = streamed.events.slice(0, -1).map((data) => JSON.parse(data));
    expect(chunks, 'the answer, its finish, and its usage').toHaveLength(3);
    const [text, finish, usage] = chunks;
    expect(text).toMatchObject({ object: 'chat.completion.chunk', model: MODEL_A, choices: [{ index: 0, delta: { role: 'assistant', content: answerText('echo-a') }, finish_reason: null }] });
    expect(finish.choices).toEqual([{ index: 0, delta: {}, finish_reason: 'stop' }]);
    expect(usage).toMatchObject({ choices: [], usage: { prompt_tokens: PROMPT_TOKENS, completion_tokens: COMPLETION_TOKENS, total_tokens: UNITS_PER_CALL } });
    recordCall('wallet', MODEL_A, usage.marketplace);
    for (const chunk of chunks) expect(chunk.id, 'each event names the call').toBe(usage.marketplace.callId);
    expect(stub.answeredFor('echo-a'), 'the backend answered the call once').toHaveLength(answered + 1);

    const toolStream = await streamedChat(buyer, accessKey.secret, MODEL_C, { ...C_CALL, messages: [ASK], tools: [TOOL] });
    expect(toolStream.status, toolStream.text.slice(0, 1_000)).toBe(200);
    expect(toolStream.events.at(-1)).toBe('[DONE]');
    const [call, called, used] = toolStream.events.slice(0, -1).map((data) => JSON.parse(data));
    expect(call.choices[0].delta.tool_calls, 'the tool call, whole, with its index')
      .toEqual([{ index: 0, id: expect.any(String), type: 'function', function: { name: TOOL.function.name, arguments: TOOL_ARGUMENTS } }]);
    expect(called.choices).toEqual([{ index: 0, delta: {}, finish_reason: 'tool_calls' }]);
    recordCall('wallet', MODEL_C, used.marketplace);

    // Refused before anything is sent: the status and the JSON body of a call that is not streamed.
    const refused = await streamedChat(accountBuyer, accountKey.secret, MODEL_B);
    expect(refused.status, 'a streamed call to a service the subscription does not fund').toBe(402);
    expect(refused.contentType).toMatch(/^application\/json/);
    expect(JSON.parse(refused.text)).toMatchObject({ error: { code: 'no_subscription' } });
  }, 120_000);

  step('3d. once the seller has a proof score in the epoch, its receipts land, and the chain counts them', async () => {
    await waitFor(`node${SELLER} has a proof score in epoch ${E + 1}`, SCORE_TIMEOUT_MS, 5_000, async () =>
      (await sellerView()).scoredThisEpoch ? true : null);
    await landAll();
    await expectLandedOnChain();
  }, SCORE_TIMEOUT_MS + 360_000);

  step("3e. the buyers' reconciliations and statements, and the seller's earnings, show the calls", async () => {
    await expectLedgersAgree();
    const keys = ok(await api(buyer, 'GET', `${M}/keys`), 'keys').keys;
    expect(keys.find((k: any) => k.keyId === accessKey.keyId), 'the key is listed, without its secret').toBeDefined();
    expect(JSON.stringify(keys)).not.toContain(accessKey.secret);
  }, 120_000);

  step("3e2. a refused call's amount is free once the next one, under the same nonce, has landed, and the chain counts that one alone", async () => {
    const budgetOfA = async () => {
      const listed = ok(await api(buyer, 'GET', `${M}/subscriptions`), 'subscriptions').subscriptions
        .find((s: any) => s.subscriptionId.toLowerCase() === walletSubscription.toLowerCase());
      return listed.budgets.find((b: any) => b.serviceId.toLowerCase() === SERVICE_A);
    };
    await waitFor(`node${BUYER} has seen its calls land`, 60_000, 2_000, async () => ((await budgetOfA()).held === '0' ? true : null));
    const index = (await budgetOfA()).budgetIndex;
    const usedBefore = await chain.qis.budgetUsed(walletSubscription, index);
    // The seller's place among the subscription's nonces: the word its next one is in, before and after.
    const nonceBits = async () => {
      const word = BigInt(await chain.qis.nonceWord(walletSubscription, sellerId, 0));
      return word.toString(2).replaceAll('0', '').length;
    };
    const noncesBefore = await nonceBits();

    stub.refuseNext('echo-a', 400);
    const refused = await chat(buyer, accessKey.secret, MODEL_A, { max_tokens: 4_000 });
    expect(refused, "the backend's refusal").toMatchObject({ status: 502, json: { error: { code: 'seller_refused' }, sellerCode: 'BadRequest' } });
    const { held: most } = await budgetOfA();
    expect(BigInt(most), "the refused call's most, more than its output limit costs").toBeGreaterThan(4_000n * PRICE);

    // The next one is served, and holds nothing more.
    await servedCall(buyer, accessKey, MODEL_A, 'wallet');
    expect((await budgetOfA()).held).toBe(most);
    await landAll();
    await waitFor(`node${BUYER} holds nothing of A's budget any more`, 60_000, 2_000, async () => ((await budgetOfA()).held === '0' ? true : null));
    expect(await chain.qis.budgetUsed(walletSubscription, index) - usedBefore, 'the chain charged the receipt alone').toBe(BigInt(UNITS_PER_CALL) * PRICE);
    expect(await nonceBits() - noncesBefore, 'one nonce for the two calls').toBe(1);
    await expectLandedOnChain();
    await expectLedgersAgree();
  }, 480_000);

  step('3f. the seller withdraws service B: its offer leaves the catalog, and calls to it stop', async () => {
    ok(await api(seller, 'POST', `${M}/seller/offerings/${SERVICE_B}/withdraw`), 'withdraw B');
    await waitFor('the seller shows B withdrawn', LISTING_TIMEOUT_MS, 3_000, async () => {
      const offering = (await sellerView()).offerings.find((o: any) => o.serviceId === SERVICE_B);
      return offering?.listing?.withdrawn ? offering : null;
    });
    await waitFor(`node${BUYER} no longer lists B`, LISTING_TIMEOUT_MS, 3_000, async () => {
      const ids = (await catalogOf(buyer)).services.map((s: any) => s.serviceId);
      return ids.includes(SERVICE_A) && ids.includes(SERVICE_C) && !ids.includes(SERVICE_B) ? true : null;
    });
    const answered = stub.answeredFor('echo-b').length;
    // Its budget is funded, but no seller offers it any more.
    const refused = await chat(buyer, accessKey.secret, MODEL_B);
    expect(refused, 'a call to the withdrawn service').toMatchObject({ status: 503, json: { error: { code: 'no_seller' } } });
    expect(stub.answeredFor('echo-b')).toHaveLength(answered);
  }, 2 * LISTING_TIMEOUT_MS + 60_000);

  step('4a. ServiceSubscriptions is replaced through the Hub mid-epoch: both buyers take up the new contract, and the old one takes no more writes', async () => {
    // Before: the account buyer's node prepares a grant from a second account, whose owner holds it unsent.
    const second = await createFreshPca(state, { committedTrac: 50_000n * TRAC });
    const { endsAt } = ok(await api(accountBuyer, 'GET', `${M}/status`), 'status');
    held = {
      accountId: second.accountId,
      owner: second.admin,
      prepared: ok(await api(accountBuyer, 'POST', `${M}/accounts/${second.accountId}/wallet-grant`, {
        owner: second.admin.address, maxCostPerEpoch: String(100n * TRAC), expiresAt: endsAt + 30 * 86_400,
      }), 'prepare a grant before the replacement'),
    };
    const old = chain.ss;
    const oldAddress = ethers.getAddress(await old.getAddress());
    expect(held.prepared.transactions.map((t: any) => [t.purpose, ethers.getAddress(t.to)])).toEqual([['service-spending', oldAddress], ['add-buyer', oldAddress]]);
    expect(held.prepared.consent.digest, 'the consent is signed for the contract the Hub names').toBe(await old.hashGrant(termsOf(held.prepared.consent)));

    const { address, blockNumber } = await replaceInHub(state, 'ServiceSubscriptions');
    replaced = { old, address, blockNumber };
    chain = await marketplaceContracts(state);
    expect(ethers.getAddress(await chain.ss.getAddress())).toBe(address);
    expect(address).not.toBe(oldAddress);
    expect(await chain.ss.version(), 'the same build').toBe(await old.version());
    expect(Number(await chain.chronos.getCurrentEpoch()), 'mid-epoch').toBe(E + 1);

    // Each buyer's node takes up the new address, and the domain it signs grant consents in, with no restart.
    for (const node of [buyer, accountBuyer]) {
      await waitFor(`node${node.num} names the new ServiceSubscriptions`, 120_000, 3_000, async () => {
        const contracts = ok(await api(node, 'GET', `${M}/accounts/contracts`), `GET /accounts/contracts on node${node.num}`);
        return ethers.getAddress(contracts.addresses.ServiceSubscriptions) === address
          && ethers.getAddress(contracts.grantDomain.verifyingContract) === address ? contracts : null;
      });
    }
    // The old contract is out of the Hub: its storage refuses its writes, the owner's held transaction among them.
    const [spending] = held.prepared.transactions;
    expect(await revertOf(state.provider, { from: held.owner.address, to: spending.to, data: spending.data }, SUBSCRIPTION_ERRORS),
      'the held transaction, to the old contract').toEqual({ name: 'UnauthorizedAccess', args: ['Only Contracts in Hub'] });
  }, 300_000);

  step('4b. a grant consent signed for the old contract and not yet sent is refused by the new one; the node signs it again, and the grant lands', async () => {
    const { owner } = held;
    const old = held.prepared;
    // The owner asks again: the same terms, at the same nonce, now for the new contract.
    const again = ok(await api(accountBuyer, 'POST', `${M}/accounts/${held.accountId}/wallet-grant`, {
      owner: owner.address, maxCostPerEpoch: old.consent.terms.maxCostPerEpoch, expiresAt: old.consent.terms.expiresAt,
    }), 'prepare the grant again');
    expect(again.consent.terms, 'the same terms').toEqual(old.consent.terms);
    expect(again.transactions.map((t: any) => [t.purpose, ethers.getAddress(t.to)])).toEqual([['service-spending', replaced.address], ['add-buyer', replaced.address]]);
    const terms = termsOf(again.consent);
    expect(again.consent.digest, 'signed for the new contract').toBe(await chain.ss.hashGrant(terms));
    expect(old.consent.digest, 'the held consent, for the old one').toBe(await replaced.old.hashGrant(terms));
    expect(again.consent.digest).not.toBe(old.consent.digest);

    const [spending, addBuyer] = again.transactions;
    await sendPrepared(owner, state.provider, spending);
    const heldAdd = old.transactions.find((t: any) => t.purpose === 'add-buyer');
    expect(await revertOf(state.provider, { from: owner.address, to: replaced.address, data: heldAdd.data }, SUBSCRIPTION_ERRORS),
      'the held consent, sent to the new contract').toEqual({ name: 'InvalidConsentSignature', args: [accountBuyerWallet] });
    expect(await revertOf(state.provider, { from: owner.address, to: heldAdd.to, data: heldAdd.data }, SUBSCRIPTION_ERRORS),
      'the held consent, to the old contract').toEqual({ name: 'UnauthorizedAccess', args: ['Only Contracts in Hub'] });

    await sendPrepared(owner, state.provider, addBuyer);
    expect(await chain.sss.isGrantActive(held.accountId, accountBuyerWallet)).toBe(true);
    const granted = ok(await api(accountBuyer, 'GET', `${M}/accounts/of/${owner.address}`), 'accounts of the second owner').accounts[0];
    expect(granted).toMatchObject({ accountId: String(held.accountId), serviceSpending: true, grant: { live: true } });
    // The node keeps the consent it signed again, and finds it added on chain.
    await waitFor(`node${ACCOUNT_BUYER} shows its consent to account ${held.accountId} added`, 120_000, 3_000, async () => {
      const consent = ok(await api(accountBuyer, 'GET', `${M}/accounts`), 'accounts').consents
        .find((c: any) => c.accountId === String(held.accountId));
      return consent?.state === 'added' && consent.consent.digest === again.consent.digest ? consent : null;
    });
    // And the buyer can pay from that account: a node that still read the old contract's grants wouldn't list it.
    await waitFor(`node${ACCOUNT_BUYER} lists account ${held.accountId}`, 120_000, 3_000, async () =>
      ok(await api(accountBuyer, 'GET', `${M}/accounts`), 'accounts').accounts.find((a: any) => a.accountId === String(held.accountId)) ?? null);
  }, 300_000);

  step("4c. after the replacement the account buyer tops up through the new contract, calls go on and land, and the chain, both buyers' statements and the seller's earnings agree", async () => {
    const before = await chain.sss.getSubscription(accountSubscription);
    const fundingBefore = (await chain.qis.fundingIn(E + 1)).account;
    const additions = { services: [budgetOf(SERVICE_C)] };
    const preview = ok(await api(accountBuyer, 'POST', `${M}/subscriptions/${accountSubscription}/top-up/preview`, additions), 'preview a top-up from the account');
    expect(preview.refusal).toBeUndefined();
    const toppedUp = ok(await api(accountBuyer, 'POST', `${M}/subscriptions/${accountSubscription}/top-up`, additions), 'top up from the account');
    const sent = await state.provider.getTransaction(toppedUp.txHash);
    expect(ethers.getAddress(sent!.to!), 'sent to the new ServiceSubscriptions').toBe(replaced.address);
    expect(toppedUp.blockNumber).toBeGreaterThan(replaced.blockNumber);
    const after = await chain.sss.getSubscription(accountSubscription);
    expect(after.value - before.value).toBe(BUDGET);
    expect(after.cost - before.cost, 'the top-up cost, as previewed').toBe(BigInt(preview.cost));
    expect((await chain.qis.fundingIn(E + 1)).account - fundingBefore, "the epoch's pool holds the top-up").toBe(after.cost - before.cost);
    expect((await chain.sss.getBudgets(accountSubscription)).map((b: any) => String(b.serviceId).toLowerCase())).toEqual([SERVICE_A, SERVICE_C]);

    const answered = stub.calls.filter((c) => c.answered > 0).length;
    await servedCall(buyer, accessKey, MODEL_A, 'wallet');
    await servedCall(buyer, accessKey, MODEL_C, 'wallet', C_CALL);
    await servedCall(accountBuyer, accountKey, MODEL_A, 'account');
    await servedCall(accountBuyer, accountKey, MODEL_C, 'account', C_CALL);
    expect(stub.calls.filter((c) => c.answered > 0).length - answered, 'the backend answered each call').toBe(4);
    await landAll();
    await expectLandedOnChain();
    const landedSince = await receiptsLanded(chain.qs, replaced.blockNumber, [walletSubscription, accountSubscription]);
    expect(sum(landedSince.map((l) => l.itemCount)), 'the receipts of the calls made since the replacement landed').toBe(4n);
    await expectLedgersAgree();
  }, 600_000);

  step('5. the buyer and the seller restart; the plan, the key and both ledgers are kept, and the key still calls', async () => {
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
    expect((await statementOf(buyer, E + 1)).calls).toBe(callsBy('wallet').length);
  }, 2 * LISTING_TIMEOUT_MS + 600_000);

  step('6. once the epoch ends, the statement is final, the earnings show it, and the plan funds the next epoch', async () => {
    await warpToEpoch(state, chain.chronos, E + 2);
    const landed = await receiptsLanded(chain.qs, firstBlock, [walletSubscription]);
    const counted = sum(landed.map((l) => l.counted));
    const value = (await chain.sss.getSubscription(walletSubscription)).value as bigint;
    const statement = await waitFor(`the statement of epoch ${E + 1} is final`, 120_000, 3_000, async () => {
      const s = await statementOf(buyer, E + 1);
      return s?.final ? s : null;
    });
    expect(statement).toMatchObject({ calls: callsBy('wallet').length, counted: String(counted), held: '0', unused: String(value - counted) });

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
