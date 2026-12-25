// SPDX-License-Identifier: Apache-2.0
/**
 * A TRIAL, not a suite and not for the repository: what does a buyer see, and pay, when a service's only seller has
 * paused it? It asserts only that its steps ran. The lines it prints, each beginning with FACT, are the result.
 *
 * Node 2 sells one service. Node 6 has paid for the running epoch and called before the pause, so its node can learn
 * of the pause from a call; it then subscribes for the next epoch. Node 4 is new: it subscribes for the running epoch
 * right after the pause.
 *
 * Needs a fresh six-node devnet: ./scripts/devnet.sh start 6
 * Run: pnpm exec vitest run --config devnet/marketplace-flows/paused-seller.trial.config.ts
 */
import { afterAll, beforeAll, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { detectDevnet, readNodeConfig, sleep, waitFor, type DevnetNode, type DevnetState } from '../_bootstrap/harness';
import { startBackendStub, type BackendStub } from './backend-stub';
import {
  MARKETPLACE as M,
  QUICK_SELLER,
  TRAC,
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
  type Answer,
  type MarketplaceContracts,
} from './marketplace-devnet';

const STAMP = Date.now().toString(36);
const MCG = `devnet-marketplace-trial-${STAMP}`;
const MODEL = `urn:devnet:marketplace-trial:${STAMP}`;
const SERVICE = ethers.id(MODEL).toLowerCase();
const PRICE = 1_000_000_000_000n;
/** The whole trial's limit is ten minutes: the wait after the resume stops here, to leave time for the clean-up. */
const STARTED = Date.now();
const STOP_WAITING_AT = STARTED + 530_000;

interface Buyer { name: string; node: DevnetNode; wallet: string; key: { keyId: string; secret: string } }

let state: DevnetState;
let chain: MarketplaceContracts;
let stub: BackendStub;
let seller: DevnetNode;
let sellerWallets: string[];
let earlier: Buyer;
let fresh: Buyer;
let S: number;
let pausedAt = 0;
const savedConfigs = new Map<number, string>();

const seconds = (since: number): string => `${((Date.now() - since) / 1_000).toFixed(1)} s`;
const fact = (text: string): void => console.log(`FACT [${seconds(STARTED)}] ${text}`);
const trac = (wei: bigint): string => `${ethers.formatEther(wei)} TRAC`;
const short = (value: unknown): string => JSON.stringify(value)?.slice(0, 1_500) ?? 'nothing';
const says = (body: unknown): string => (/paus|unavailable|"available"/i.test(JSON.stringify(body) ?? '') ? 'YES' : 'NO');

const budgets = (value: bigint) => [{ serviceId: SERVICE, serviceClass: 'inference', value: String(value), maxPricePerUnit: String(5n * PRICE) }];
const idOf = async (owner: string, epoch: number): Promise<string> => String(await chain.ss.subscriptionIdOf(owner, epoch)).toLowerCase();

async function offerSeenBy(node: DevnetNode): Promise<any> {
  const catalog = ok(await api(node, 'GET', `${M}/catalog`), `catalog of node${node.num}`);
  return catalog.services.find((s: any) => s.serviceId === SERVICE)?.offers[0];
}
const offerInWords = (offer: any): string => (offer
  ? `listed, available=${offer.available}${offer.quotedAt ? `, from a quote ${Math.floor(Date.now() / 1_000) - offer.quotedAt} s old` : ', no quote kept'}, price ${offer.pricePerUnit}`
  : 'not listed');

const callInWords = ({ status, json }: Answer): string => (status === 200
  ? `200, answered by seller ${json.marketplace?.seller}, value ${json.marketplace?.value}`
  : `${status} ${json?.error?.code}${json?.sellerCode ? ` (seller: ${json.sellerCode})` : ''}: ${json?.error?.message}`);

/** What is on chain: the buyer's and the seller's TRAC, the epoch's pool, and the buyer's subscription. */
async function money(owner: string, epoch: number) {
  const id = await idOf(owner, epoch);
  const [buyer, sellers, pool, subscription] = await Promise.all([
    state.token.balanceOf(owner) as Promise<bigint>,
    Promise.all(sellerWallets.map((address) => state.token.balanceOf(address) as Promise<bigint>)),
    chain.qis.fundingIn(epoch), chain.sss.getSubscription(id),
  ]);
  return { buyer, seller: sellers.reduce((a, b) => a + b, 0n), pool: BigInt(pool.wallet + pool.account), value: BigInt(subscription.value), cost: BigInt(subscription.cost) };
}

/** Ask for the price, then subscribe, as a client does with the node's own routes, and print all of it. */
async function askAndSubscribe(when: string, who: Buyer, epoch: number): Promise<void> {
  const name = `${when}, ${who.name}, epoch ${epoch}`;
  const { node, wallet } = who;
  const request = { epoch, source: { kind: 'wallet' }, services: budgets(5n * TRAC) };
  fact(`${name}: the catalog says: ${offerInWords(await offerSeenBy(node))}`);
  const price = await api(node, 'POST', `${M}/subscriptions/preview`, request);
  fact(`${name}: the price answer: ${price.status} ${short(price.json)}`);
  fact(`${name}: does the price answer mention a pause or availability? ${says(price.json)}`);
  const quote = await api(node, 'POST', `${M}/agent/purchases/preview`, {
    service: SERVICE, value: String(5n * TRAC), epoch, userAskedForRunningEpoch: true,
  });
  fact(`${name}: the agents' quote (asked for, not bought): ${quote.status}, refusal ${short(quote.json?.refusal ?? quote.json?.code ?? null)}, notice: ${quote.json?.notice ?? quote.json?.error}`);
  fact(`${name}: does the agents' quote mention a pause or availability? ${says(quote.json)}`);

  const before = await money(wallet, epoch);
  const asked = Date.now();
  const answer = await api(node, 'POST', `${M}/subscriptions`, request);
  fact(`${name}: SUBSCRIBE answered ${answer.status} after ${seconds(asked)}, code ${answer.json?.code ?? 'none'}, text ${answer.json?.error ?? 'none'}, tx ${answer.json?.txHash ?? 'none'}`);
  fact(`${name}: does the subscribe answer mention a pause or availability? ${says(answer.json)}`);
  const after = await money(wallet, epoch);
  fact(`${name}: buyer's TRAC on chain: ${trac(before.buyer)} -> ${trac(after.buyer)} (${trac(after.buyer - before.buyer)})`);
  fact(`${name}: seller's TRAC on chain, all its wallets (publishing its offer is paid from them too): ${trac(before.seller)} -> ${trac(after.seller)} (${trac(after.seller - before.seller)})`);
  fact(`${name}: the epoch's pool on chain: ${trac(before.pool)} -> ${trac(after.pool)} (${trac(after.pool - before.pool)})`);
  fact(`${name}: the subscription on chain: value ${trac(after.value)}, cost ${trac(after.cost)}`);
  await bothNodesShow(name, who, epoch);
}

async function bothNodesShow(name: string, { node }: Buyer, epoch: number): Promise<void> {
  const held = await api(node, 'GET', `${M}/subscriptions?epoch=${epoch}`);
  fact(`${name}: the buyer's node shows: ${held.status} ${short((held.json?.subscriptions ?? []).map((s: any) => ({
    epoch: s.epoch, value: s.valueTrac, cost: s.costTrac, budgets: s.budgets.map((b: any) => ({ used: b.used, held: b.held, reserved: b.heldReserved, left: b.leftTrac })),
  })))}`);
  // The seller's node has no list of subscriptions: its service, the calls it had, and the running epoch's pool are all it shows.
  const service = (await api(seller, 'GET', `${M}/seller/offerings`)).json?.services?.find((s: any) => s.serviceId === SERVICE);
  const operate = (await api(seller, 'GET', `${M}/seller`)).json;
  fact(`${name}: the seller's node shows: paused=${service?.paused}, listed=${service?.listing?.listed}, calls ${short(service?.demand)}, running epoch's pool ${operate?.thisEpoch?.poolSoFarTrac} TRAC`);
}

beforeAll(async () => {
  const detected = await detectDevnet(6);
  if (!detected) throw new Error('no devnet: run ./scripts/devnet.sh start 6 first');
  state = detected;
  chain = await marketplaceContracts(state);
  seller = readNodeConfig(2);
  const nodes = [readNodeConfig(6), readNodeConfig(4)];
  for (const { num } of [seller, ...nodes]) savedConfigs.set(num, configText(num));
  stub = await startBackendStub(['trial']);
  await createMarketplaceGraph(readNodeConfig(1), MCG, [3, 4].map(readNodeConfig));

  const buyers: Buyer[] = [];
  for (const node of nodes) {
    // Agents may buy: their quote then says what stops a purchase, and not that they may not.
    editMarketplaceBlock(node.num, () => ({ contextGraphId: MCG, enabled: true, tickSeconds: 5, agents: { buying: true, maxSpendPerEpoch: String(100n * TRAC) } }));
    await restartNode(node.num);
    await waitForMarketplace(node, { buying: true });
    const { buyerWallet } = ok(await api(node, 'GET', `${M}/status`), `status of node${node.num}`);
    const key = ok(await api(node, 'POST', `${M}/keys`, { label: `trial ${STAMP}`, budget: String(10n * TRAC), rps: 50 }), 'access key');
    buyers.push({ name: `node${node.num}`, node, wallet: buyerWallet, key });
  }
  [earlier, fresh] = buyers as [Buyer, Buyer];

  editMarketplaceBlock(seller.num, () => ({ contextGraphId: MCG, seller: QUICK_SELLER }));
  ok(await api(seller, 'POST', `${M}/seller/offerings`, {
    setup: { kind: 'model', config: { model: MODEL, pricePerUnit: String(PRICE), capacity: 4, backend: { kind: 'openai', baseUrl: stub.baseUrl, model: 'trial', timeoutMs: 20_000 } } },
  }), 'add the service');
  await restartNode(seller.num);
  await waitForMarketplace(seller, { selling: true });
  const operate = await waitFor('the seller has read the chain', 60_000, 1_000, async () => {
    const view = ok(await api(seller, 'GET', `${M}/seller`), 'the seller');
    return view.lastLanding ? view : null;
  });
  sellerWallets = operate.wallets.map((w: any) => w.address);
  expect(sellerWallets.length).toBeGreaterThan(0);
  // A buyer that cannot reach a seller leaves it out for ten minutes: connected first, so no answer below comes from that.
  const { peerId } = ok(await api(seller, 'GET', '/api/status'), 'the seller node');
  for (const { node } of buyers) {
    await waitFor(`node${node.num} is connected to the seller`, 60_000, 1_000, async () =>
      ((await api(node, 'POST', '/api/connect', { peerId })).status === 200 ? true : null));
  }
  for (const { node } of buyers) await waitFor(`node${node.num} lists the service`, 180_000, 2_000, async () => (await offerSeenBy(node)) ?? null);

  S = Number(await chain.chronos.getCurrentEpoch());
  for (const { name, wallet } of buyers) {
    for (const epoch of [S, S + 1]) expect((await money(wallet, epoch)).cost, `${name} has paid nothing for epoch ${epoch}: start on a fresh network`).toBe(0n);
  }
}, 420_000);

afterAll(async () => {
  for (const { node, key } of [earlier, fresh].filter(Boolean)) {
    await api(node, 'POST', `${M}/keys/${key.keyId}/revoke`).then((a) => ok(a, 'revoke')).catch((err) => console.warn(`cleanup: ${err.message}`));
  }
  await stub?.close();
  await putConfigsBack(savedConfigs);
  fact('the end');
}, 600_000);

it('before the pause: one buyer has paid and called, the other has done neither', async () => {
  ok(await api(earlier.node, 'POST', `${M}/subscriptions`, { epoch: S, source: { kind: 'wallet' }, services: budgets(TRAC) }), 'the first subscription');
  const served = await waitFor('a first call is served', 60_000, 2_000, async () => {
    const answer = await chat(earlier.node, earlier.key.secret, MODEL);
    return answer.status === 200 ? answer : null;
  });
  fact(`before the pause, ${earlier.name}, subscribed: a call: ${callInWords(served)}`);
  fact(`before the pause, ${earlier.name}: the catalog says: ${offerInWords(await offerSeenBy(earlier.node))}`);
  fact(`before the pause, ${fresh.name}, not subscribed: a call: ${callInWords(await chat(fresh.node, fresh.key.secret, MODEL))}`);
  fact(`before the pause, ${fresh.name}: the catalog says (a call without a subscription asks no seller): ${offerInWords(await offerSeenBy(fresh.node))}`);
}, 90_000);

it('a moment after the pause: the new buyer asks and subscribes', async () => {
  const nonces = () => Promise.all(sellerWallets.map((address) => state.provider.getTransactionCount(address)));
  const sent = await nonces();
  const paused = ok(await api(seller, 'POST', `${M}/seller/offerings/${SERVICE}/pause`), 'pause');
  pausedAt = Date.now();
  fact(`PAUSED: the seller's node answers paused=${paused.paused}`);
  await askAndSubscribe('a moment after the pause', fresh, S);
  fact(`a moment after the pause: all of the above took ${seconds(pausedAt)}`);
  fact(`transactions of the seller's wallets, before the pause and now: ${short(sent)} -> ${short(await nonces())} (the same: the pause is not on the chain)`);
  for (const nth of ['first', 'second']) {
    fact(`during the pause, ${fresh.name}, now subscribed: its ${nth} call: ${callInWords(await chat(fresh.node, fresh.key.secret, MODEL))}`);
    fact(`during the pause, ${fresh.name}: the catalog says: ${offerInWords(await offerSeenBy(fresh.node))}`);
  }
}, 120_000);

it('when the buyer knows of the pause: it asks and subscribes for the next epoch', async () => {
  // Without a call: does the node learn of the pause by itself?
  await sleep(Math.max(0, pausedAt + 20_000 - Date.now()));
  fact(`during the pause, ${earlier.name}, ${seconds(pausedAt)} after it, no call made since: the catalog says: ${offerInWords(await offerSeenBy(earlier.node))}`);
  await waitFor(`${earlier.name} knows of the pause`, 60_000, 1_000, async () => {
    const answer = await chat(earlier.node, earlier.key.secret, MODEL);
    const offer = await offerSeenBy(earlier.node);
    fact(`during the pause, ${earlier.name}: a call: ${callInWords(answer)}; then the catalog says: ${offerInWords(offer)}`);
    return offer?.available === false ? true : null;
  });
  fact(`${earlier.name} KNOWS OF THE PAUSE, ${seconds(pausedAt)} after it, from its own calls`);
  await askAndSubscribe('with the pause known', earlier, S + 1);
  fact(`during the pause, ${earlier.name}: a call: ${callInWords(await chat(earlier.node, earlier.key.secret, MODEL))}`);
}, 150_000);

it('after the resume: the same questions, and the time until each buyer gets an answer', async () => {
  const resumed = ok(await api(seller, 'POST', `${M}/seller/offerings/${SERVICE}/resume`), 'resume');
  const resumedAt = Date.now();
  fact(`RESUMED, ${seconds(pausedAt)} after the pause: the seller's node answers paused=${resumed.paused}`);
  const untilAnswered = async ({ name, node, key }: Buyer): Promise<void> => {
    let last = '';
    for (;;) {
      const answer = await chat(node, key.secret, MODEL);
      const words = callInWords(answer);
      if (words !== last) fact(`${seconds(resumedAt)} after the resume, ${name}: a call: ${words}; the catalog says: ${offerInWords(await offerSeenBy(node))}`);
      last = words;
      if (answer.status === 200) return fact(`${name}: FIRST ANSWER ${seconds(resumedAt)} after the resume`);
      if (Date.now() > STOP_WAITING_AT) return fact(`${name}: NO ANSWER within ${seconds(resumedAt)} after the resume; the trial stops waiting here`);
      await sleep(3_000);
    }
  };
  await Promise.all([askAndSubscribe('after the resume', fresh, S + 1), untilAnswered(earlier), untilAnswered(fresh)]);
  for (const who of [earlier, fresh]) for (const epoch of [S, S + 1]) await bothNodesShow('at the end, ' + `${who.name}, epoch ${epoch}`, who, epoch);
}, 480_000);
