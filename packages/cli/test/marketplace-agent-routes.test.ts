// SPDX-License-Identifier: Apache-2.0
/**
 * The marketplace's routes for the node's agents against MockChainAdapter, with offers a stub reads in place of the
 * Marketplace Context Graph: who may call them, what the operator's settings allow, a quote and the purchase of it,
 * each refusal with the sentence that says what to change, and a call through the gateway charged to the key the
 * operator named. The purchase rules themselves are tested in packages/marketplace (agent-purchases.test.ts).
 */
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, SERVICE_CLASS_INFERENCE, marketplaceChainOf, subscriptionIdOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { AccessKeys, Buyer, BuyerStore, Gateway, Router, hashServiceOffer, serviceIdOf, type ServiceOffer } from '@origintrail-official/dkg-marketplace';
import { DkgHomeFiles } from '../src/config.js';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const TRAC = 10n ** 18n;
const NODE = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const AGENT = ethers.getAddress(`0x${'0c'.repeat(20)}`);
const MODEL_A = 'urn:test:model:route-a';
const MODEL_B = 'urn:test:model:route-b';
const A = serviceIdOf(MODEL_A);
const B = serviceIdOf(MODEL_B);
const SELLER = 9n;
const agent = requestAuthentication({ kind: 'agent', agentAddress: AGENT });
const operator = requestAuthentication({ kind: 'nodeOperator' });
const anonymous = requestAuthentication({ kind: 'anonymous', mode: 'public' });

let dir: string;
let chain: MarketplaceChainAdapter;
let buyer: Buyer | undefined;
let gateway: Gateway;
let epoch: number;
let settings: Record<string, unknown>;

async function api(method: string, path: string, body?: unknown, authentication = agent, config?: object) {
  const res: any = Object.assign(new EventEmitter(), { statusCode: 0, body: '', writableEnded: false });
  res.writeHead = (status: number, headers?: Record<string, string>) => { res.statusCode = status; res.headers = headers; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; res.writableEnded = true; };
  const req: any = Object.assign(new EventEmitter(), { method, url: path });
  if (body !== undefined) req.__dkgPrebufferedBody = Buffer.from(JSON.stringify(body));
  const url = new URL(`http://127.0.0.1${path}`);
  await handleMarketplaceRoutes({
    req, res, url, path: url.pathname, marketplace: buyer, marketplaceGateway: gateway, actor: { authentication },
    config: config ?? { marketplace: { enabled: true, agents: settings } },
  } as unknown as RequestContext);
  return { status: res.statusCode as number, body: res.body ? JSON.parse(res.body) : undefined, text: res.body as string, headers: res.headers };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-agent-routes-'));
  const mock = new MockChainAdapter('mock:31337', NODE.address);
  await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  ({ epoch } = await chain.getEpochTimes());
  const domain = (await chain.getMarketplaceContracts()).requestDomain;
  const seller = ethers.Wallet.createRandom();
  mock.seedIdentity(seller.address, SELLER);
  vi.spyOn(chain, 'isShardingTableMember').mockResolvedValue(true);
  const offer = (serviceId: string): ServiceOffer => {
    const unsigned = {
      seller: SELLER, serviceId, serviceClass: SERVICE_CLASS_INFERENCE, unit: 'token' as const, model: serviceId === A ? MODEL_A : MODEL_B,
      provenance: 'upstream-claimed' as const, capacity: null, peerId: 'peer-9', pricePerUnit: 10n, priceEpoch: epoch,
      validUntilEpoch: epoch + 12, withdrawn: false, signedAt: 1,
    };
    return { ...unsigned, signature: seller.signingKey.sign(hashServiceOffer(domain, unsigned)).serialized };
  };
  const offers = [offer(A), offer(B)];
  const store = new BuyerStore(dir);
  buyer = new Buyer({ chain, store, config: { enabled: true, buyerWallet: NODE.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  gateway = new Gateway({
    chain, buyerWallet: NODE.address, store, keys: new AccessKeys(dir),
    router: new Router({ chain, offers: async () => offers, quote: async () => { throw new Error('no sellers'); } }),
    send: async () => { throw new Error('no sellers'); },
  });
  await gateway.load();
  settings = { buying: true, maxSpendPerEpoch: String(20n * TRAC) };
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("the agents' routes", () => {
  it("open to an agent's token or the node operator's, and to no one else", async () => {
    expect((await api('GET', '/api/marketplace/agent')).status).toBe(200);
    expect((await api('GET', '/api/marketplace/agent', undefined, operator)).status).toBe(200);
    expect(await api('GET', '/api/marketplace/agent', undefined, anonymous)).toMatchObject({ status: 403, body: { code: 'AgentOrOperatorRequired' } });
    // A quote needs no node-admin token; the buyer's own dry run still does.
    expect((await api('POST', '/api/marketplace/agent/purchases/preview', { service: MODEL_A, valueTrac: '1' })).status).toBe(200);
    expect(await api('POST', '/api/marketplace/subscriptions/preview', { epoch: 'next', source: { kind: 'wallet' }, services: [] }))
      .toMatchObject({ status: 403, body: { code: 'NodeAdminRequired' } });
    buyer = undefined;
    expect(await api('GET', '/api/marketplace/agent')).toMatchObject({ status: 503, body: { code: 'MarketplaceOff' } });
  });

  it("read marketplace.agents from the node's config file, as the daemon loads it", async () => {
    await writeFile(join(dir, 'config.json'), JSON.stringify({
      marketplace: { enabled: true, agents: { buying: true, maxSpendPerEpoch: String(7n * TRAC), callKey: 'dkgmk_00000000000000aa' } },
    }));
    const config = await new DkgHomeFiles(dir).loadConfig();
    const status = await api('GET', '/api/marketplace/agent', undefined, agent, config);
    expect(status.body.buying).toMatchObject({ enabled: true, maxSpendPerEpoch: String(7n * TRAC), source: { kind: 'wallet' } });
    expect(status.body.calls).toMatchObject({ enabled: false, keyId: 'dkgmk_00000000000000aa' });
  });

  it('quote the next epoch, buy it once, and never touch the plan', async () => {
    const quote = await api('POST', '/api/marketplace/agent/purchases/preview', { service: MODEL_A, valueTrac: '10' });
    expect(quote).toMatchObject({ status: 200, body: { epoch: epoch + 1, kind: 'fund', serviceId: A, value: String(10n * TRAC) } });
    expect(quote.body.notice).toContain(`The money goes to epoch ${epoch + 1}'s service pool when it is sent, and is not refunded`);
    expect(await api('POST', '/api/marketplace/agent/purchases', { service: MODEL_A, valueTrac: '10' }))
      .toMatchObject({ status: 400, body: { code: 'InvalidRequest', error: expect.stringMatching(/ask for a quote first/) } });

    const order = { service: MODEL_A, valueTrac: '10', quoteId: quote.body.quoteId };
    const bought = await api('POST', '/api/marketplace/agent/purchases', order);
    expect(bought).toMatchObject({ status: 200, body: { repeated: false, epoch: epoch + 1, kind: 'fund', subscriptionId: subscriptionIdOf(NODE.address, epoch + 1) } });
    expect(bought.body.subscription.budgets).toEqual([expect.objectContaining({ serviceId: A, value: String(10n * TRAC), left: String(10n * TRAC) })]);
    expect(await api('POST', '/api/marketplace/agent/purchases', order)).toMatchObject({ status: 200, body: { repeated: true, txHash: bought.body.txHash } });
    expect(await api('GET', '/api/marketplace/plan')).toMatchObject({ status: 404, body: { code: 'PlanNotFound' } });
    const status = await api('GET', '/api/marketplace/agent');
    expect(status.body.buying.spending).toEqual([
      { epoch, spent: '0', spentTrac: '0.0', left: String(20n * TRAC), leftTrac: '20.0' },
      { epoch: epoch + 1, spent: String(10n * TRAC), spentTrac: '10.0', left: String(10n * TRAC), leftTrac: '10.0' },
    ]);
  });

  it('refuse with a sentence that says what to change', async () => {
    const quote = (await api('POST', '/api/marketplace/agent/purchases/preview', { service: MODEL_A, valueTrac: '10' })).body;
    const order = { service: MODEL_A, valueTrac: '10', quoteId: quote.quoteId };

    settings = { buying: false };
    expect(await api('POST', '/api/marketplace/agent/purchases', order)).toMatchObject({
      status: 403, body: { code: 'AgentBuyingOff', retryable: false, error: expect.stringMatching(/marketplace.agents.buying and marketplace.agents.maxSpendPerEpoch .* restart the node/) },
    });
    settings = { buying: true };
    expect(await api('GET', '/api/marketplace/agent')).toMatchObject({
      status: 503, body: { code: 'AgentSettingsInvalid', error: expect.stringMatching(/maxSpendPerEpoch, in TRAC wei, is required while buying is on/) },
    });
    settings = { buying: true, maxSpendPerEpoch: String(5n * TRAC) };
    expect(await api('POST', '/api/marketplace/agent/purchases', order)).toMatchObject({
      status: 403, body: { code: 'AgentSpendCapReached', error: expect.stringMatching(/buy at most 5.0 TRAC, or the node operator raises marketplace.agents.maxSpendPerEpoch/) },
    });
    settings = { buying: true, maxSpendPerEpoch: String(20n * TRAC) };
    const running = (await api('POST', '/api/marketplace/agent/purchases/preview', { service: MODEL_A, valueTrac: '1', epoch: 'current' })).body;
    expect(running.refusal.code).toBe('RunningEpochNotAsked');
    expect(await api('POST', '/api/marketplace/agent/purchases', { service: MODEL_A, valueTrac: '1', epoch: 'current', quoteId: running.quoteId }))
      .toMatchObject({ status: 400, body: { code: 'RunningEpochNotAsked', error: expect.stringMatching(/userAskedForRunningEpoch/) } });
    expect(await api('POST', '/api/marketplace/agent/purchases/preview', { service: 'urn:test:model:none', valueTrac: '1' }))
      .toMatchObject({ status: 404, body: { code: 'ServiceNotOffered' } });

    // The epoch's subscription funded meanwhile: the purchase would add to it now, so its quote changed.
    await buyer!.fund({ epoch: epoch + 1, source: { kind: 'wallet' }, services: [{ serviceId: B, serviceClass: SERVICE_CLASS_INFERENCE, value: TRAC, maxPricePerUnit: 10n }] });
    const changed = await api('POST', '/api/marketplace/agent/purchases', order);
    expect(changed).toMatchObject({ status: 409, body: { code: 'QuoteChanged', quote: { kind: 'top-up', serviceId: A } } });
    expect(changed.body.quote.quoteId).not.toBe(quote.quoteId);
  });

  it("list the services on offer with what the node holds of each", async () => {
    const services = await api('GET', '/api/marketplace/agent/services?match=route-a');
    expect(services).toMatchObject({ status: 200, body: { epoch, buying: true } });
    expect(services.body.services).toEqual([expect.objectContaining({ serviceId: A, model: MODEL_A, plan: null, thisEpoch: { funded: false } })]);
  });

  it("call through the gateway, charged to the operator's key, whose secret no answer shows", async () => {
    const chat = { model: MODEL_A, messages: [{ role: 'user', content: 'synthetic question' }] };
    expect(await api('POST', '/api/marketplace/agent/chat', chat)).toMatchObject({
      status: 403, body: { code: 'AgentCallsOff', error: expect.stringMatching(/dkg marketplace keys make.*marketplace.agents.callKey/) },
    });
    settings = { ...settings, callKey: 'dkgmk_00000000000000aa' };
    expect(await api('POST', '/api/marketplace/agent/chat', chat)).toMatchObject({
      status: 403, body: { code: 'CallKeyUnusable', error: expect.stringMatching(/dkgmk_00000000000000aa\) is not a key of this node/) },
    });
    const { secret, key } = await gateway.keys.make({ label: 'agent calls', budget: TRAC, services: null, rps: 1, expiresAt: null }, 1);
    settings = { ...settings, callKey: key.keyId };
    // The gateway answers: no subscription funds the service this epoch.
    const answer = await api('POST', '/api/marketplace/agent/chat', chat);
    expect(answer).toMatchObject({ status: 402, body: { error: { code: 'no_subscription' }, serviceId: A } });
    // The key's rate holds for calls through the node.
    expect(await api('POST', '/api/marketplace/agent/chat', chat)).toMatchObject({ status: 429, body: { code: 'key_rate' } });
    const status = await api('GET', '/api/marketplace/agent');
    expect(status.body.calls).toMatchObject({ enabled: true, keyId: key.keyId, budget: String(TRAC), left: String(TRAC) });
    for (const text of [answer.text, status.text]) expect(text).not.toContain(secret);
  });

  it('answer 503, to try again, to a chat call past 512 KiB the node has no room for, and the gateway answers one it has room for', async () => {
    const { key } = await gateway.keys.make({ label: 'agent calls', budget: TRAC, services: null, rps: 1_000, expiresAt: null }, 1);
    settings = { ...settings, callKey: key.keyId };
    const chat = { model: MODEL_A, messages: [{ role: 'user', content: 'x'.repeat(600 * 1024) }] };
    const room = gateway.largeRoom;
    const before = room.free;
    const held = Array.from({ length: before }, () => room.take()!);
    try {
      expect(await api('POST', '/api/marketplace/agent/chat', chat)).toMatchObject({ status: 503, body: { code: 'large_calls_busy', retryable: true } });
    } finally {
      for (const giveBack of held) giveBack();
    }
    expect(await api('POST', '/api/marketplace/agent/chat', chat)).toMatchObject({ status: 402, body: { error: { code: 'no_subscription' } } });
    expect(room.free).toBe(before);
  });

  it('answer 413 to a chat call whose body is over the limit', async () => {
    const { key } = await gateway.keys.make({ label: 'agent calls', budget: TRAC, services: null, rps: 1, expiresAt: null }, 1);
    settings = { ...settings, callKey: key.keyId };
    const chat = { model: MODEL_A, messages: [{ role: 'user', content: 'x'.repeat(5 * 1024 * 1024) }] };
    expect(await api('POST', '/api/marketplace/agent/chat', chat)).toMatchObject({
      status: 413,
      body: { code: 'request_too_large', retryable: false, error: 'the body is larger than 5242880 bytes: send a shorter conversation', max_request_bytes: 5_234_688 },
    });
  });
});
