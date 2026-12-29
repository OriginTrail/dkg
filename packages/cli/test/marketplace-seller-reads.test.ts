// SPDX-License-Identifier: Apache-2.0
/**
 * The seller's reads under /api/marketplace against MockChainAdapter: what
 * selling needs and the node's wallets answer while buying and selling are
 * off, the services and landing need selling on, landing and the wallets need
 * the node-admin token, the Marketplace Context Graph is the node config's or
 * its network's, the publisher keys show by address only, and the
 * `dkg marketplace` commands for each. The views themselves are tested in
 * packages/marketplace (seller-reads.test.ts).
 */
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { ethers } from 'ethers';
import { ChainRpcTransportError, HubContractNotFoundError, MockChainAdapter, marketplaceChainOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { AccessKeys, Buyer, BuyerStore, Gateway, MarketplaceRefusal, PlanError, Router, Seller, serviceIdOf } from '@origintrail-official/dkg-marketplace';
import { ApiClient } from '../src/api-client.js';
import { registerMarketplaceCommand } from '../src/commands/marketplace.js';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import { SellerRouteRefusal, admitsWithin, answerSellerRoute } from '../src/daemon/routes/marketplace-seller-reads.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const ADMIN = ethers.getAddress(`0x${'ad'.repeat(20)}`);
const OTHER = ethers.getAddress(`0x${'0c'.repeat(20)}`);
const MODEL = 'urn:test:model:seller-reads';
const A = serviceIdOf(MODEL);
const nodeAdmin = requestAuthentication({ kind: 'nodeOperator' });
const agentToken = requestAuthentication({ kind: 'agent', agentAddress: OTHER });

let dir: string;
let home: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter | null;
let parts: Partial<Pick<RequestContext, 'marketplace' | 'marketplaceGateway' | 'marketplaceSeller'>>;
let config: Record<string, unknown>;
let network: unknown;
let subscribed: Map<string, { subscribed: boolean }>;
/** What the graph's admission read answers for the node's agent, as the subscribe route reads it; or throws. */
let admission: 'allowed' | 'denied' | 'unavailable' | 'throws';
let homeBefore: string | undefined;

async function api(method: string, path: string, authentication = nodeAdmin): Promise<{ status: number; body: any }> {
  const res: any = Object.assign(new EventEmitter(), { statusCode: 0, body: '', writableEnded: false });
  res.writeHead = (status: number) => { res.statusCode = status; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; res.writableEnded = true; };
  const req: any = Object.assign(new EventEmitter(), { method, url: path });
  const url = new URL(`http://127.0.0.1${path}`);
  const agent = {
    marketplaceChain: () => chain, getSubscribedContextGraphs: () => subscribed, peerId: 'node-peer',
    findLocalAgentForContextGraph: async () => undefined, listLocalAgents: () => [], getDefaultAgentAddress: () => OTHER,
    resolveContextGraphSubscriptionBootstrapAuthority: async () => {
      if (admission === 'throws') throw new Error('no peer answered');
      return { outcome: admission };
    },
  };
  await handleMarketplaceRoutes({
    req, res, url, path: url.pathname, agent, config, network, actor: { authentication },
    opWallets: { wallets: [{ address: SIGNER.address }], adminWallet: { address: ADMIN } },
    ...parts,
  } as unknown as RequestContext);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
}

async function startedSeller(): Promise<Seller> {
  const seller = new Seller({
    chain: chain!, dir, signer: SIGNER.address, peerId: 'node-peer', stopServingSeconds: 180, tickSeconds: 300,
    services: [{
      model: MODEL, serviceId: A, pricePerUnit: 10n, capacity: 2, provenance: 'weights-pinned',
      connector: { kind: 'llamacpp', host: '127.0.0.1:8080', complete: async () => ({ content: 'synthetic answer', promptTokens: 1, completionTokens: 1 }) },
    }],
  });
  await seller.load();
  await seller.tick();
  return seller;
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-seller-reads-'));
  home = await mkdtemp(join(tmpdir(), 'marketplace-seller-reads-home-'));
  homeBefore = process.env.DKG_HOME;
  process.env.DKG_HOME = home;
  mock = new MockChainAdapter('mock:31337', SIGNER.address);
  mock.setMockACKSigner(SIGNER);
  await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  parts = {};
  config = { nodeRole: 'core' };
  network = { marketplace: { contextGraphId: 'network-marketplace' } };
  subscribed = new Map();
  admission = 'unavailable';
});
afterEach(async () => {
  vi.restoreAllMocks();
  if (homeBefore === undefined) delete process.env.DKG_HOME;
  else process.env.DKG_HOME = homeBefore;
  await rm(dir, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

describe('what selling needs', () => {
  it('answers while buying and selling are off, to any valid token, with the settings and the network graph', async () => {
    config = { nodeRole: 'core', marketplace: { seller: { enabled: false, services: [{ model: MODEL }, { model: 7 }, null] } } };
    const answer = await api('GET', '/api/marketplace/seller/readiness', agentToken);
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      role: 'core', selling: false, services: 1, shardingTable: true, proved: true, stakingUrl: null,
      graph: { id: 'network-marketplace', admitted: false },
      operational: { wallets: [{ address: null, ethEther: '100.0' }] },
      addressesRedacted: true,
    });
    const forOperator = await api('GET', '/api/marketplace/seller/readiness');
    expect(forOperator.body.operational.wallets).toMatchObject([{ address: SIGNER.address, ethEther: '100.0' }]);
    expect(forOperator.body).not.toHaveProperty('addressesRedacted');
    // A subscription is no admission: the node subscribes to the graphs its config names whatever they admit.
    subscribed.set('network-marketplace', { subscribed: true });
    admission = 'denied';
    expect((await api('GET', '/api/marketplace/seller/readiness')).body.graph).toEqual({ id: 'network-marketplace', admitted: false });
    admission = 'allowed';
    expect((await api('GET', '/api/marketplace/seller/readiness')).body.graph).toEqual({ id: 'network-marketplace', admitted: true });
    // The call services the settings list count too: saved queries and operations.
    const calls = [{ kind: 'catalog-query' }, { kind: 'graph-operation' }, { kind: 'model' }, null];
    config = { nodeRole: 'core', marketplace: { seller: { enabled: false, services: [{ model: MODEL }], calls } } };
    expect((await api('GET', '/api/marketplace/seller/readiness')).body.services).toBe(3);
    config = { nodeRole: 'core', marketplace: { seller: { enabled: false, services: [{ model: MODEL }], calls: 'none' } } };
    expect((await api('GET', '/api/marketplace/seller/readiness')).body.services).toBe(1);
  });

  it('takes an admission read that fails, or answers too late, as none', async () => {
    admission = 'throws';
    expect((await api('GET', '/api/marketplace/seller/readiness')).body.graph).toEqual({ id: 'network-marketplace', admitted: false });
    expect(await admitsWithin(new Promise<never>(() => undefined), 5)).toBe(false);
    expect(await admitsWithin(Promise.reject(new Error('no peer answered')), 1_000)).toBe(false);
  });

  it("takes the node config's own graph over the network's, none for an empty one, and an edge node's role", async () => {
    config = { nodeRole: 'edge', marketplace: { contextGraphId: 'own-marketplace' } };
    expect((await api('GET', '/api/marketplace/seller/readiness')).body).toMatchObject({ role: 'edge', services: 0, graph: { id: 'own-marketplace', admitted: false } });
    for (const contextGraphId of ['', '  ', 7]) {
      config = { nodeRole: 'edge', marketplace: { contextGraphId } };
      expect((await api('GET', '/api/marketplace/seller/readiness')).body.graph).toBeNull();
    }
    config = {};
    network = null;
    expect((await api('GET', '/api/marketplace/seller/readiness')).body).toMatchObject({ role: 'edge', graph: null, services: 0 });
  });

  it('reads the running seller while selling is on', async () => {
    parts = { marketplaceSeller: await startedSeller() };
    expect((await api('GET', '/api/marketplace/seller/readiness')).body).toMatchObject({ selling: true, services: 1, identityId: Number(await chain!.getIdentityId()) });
  });

  it('refuses without a chain with the marketplace, and maps what the chain answers as the other marketplace routes do', async () => {
    chain = null;
    expect(await api('GET', '/api/marketplace/seller/readiness')).toEqual({
      status: 503, body: { error: 'The node has no chain with the marketplace', code: 'MarketplaceOff', retryable: true },
    });
    chain = marketplaceChainOf(mock)!;
    const times = vi.spyOn(chain, 'getEpochTimes');
    // A timeout is 504, to retry; a chain without the marketplace's contracts, off; anything else, 500.
    times.mockRejectedValueOnce(new ChainRpcTransportError('RPC_TIMEOUT', 'timed out after 30000ms'));
    expect(await api('GET', '/api/marketplace/seller/readiness')).toMatchObject({ status: 504, body: { retryable: true } });
    times.mockRejectedValueOnce(new HubContractNotFoundError('Chronos', '0x0000000000000000000000000000000000000001'));
    expect(await api('GET', '/api/marketplace/seller/readiness')).toEqual({
      status: 503, body: { error: 'The chain has no marketplace contracts', code: 'MarketplaceOff', retryable: true },
    });
    times.mockRejectedValueOnce(new Error('the read failed'));
    expect(await api('GET', '/api/marketplace/seller/readiness')).toEqual({ status: 500, body: { error: 'the read failed', code: 'Error', retryable: false } });
    times.mockRejectedValueOnce('not an error');
    expect((await api('GET', '/api/marketplace/seller/readiness')).body.error).toBe('not an error');
  });
});

describe("the seller's services and landing", () => {
  it('answer with selling off: no services, and landing refused', async () => {
    const { epoch } = await chain!.getEpochTimes();
    expect(await api('GET', '/api/marketplace/seller/offerings', agentToken)).toEqual({ status: 200, body: { epoch, services: [] } });
    expect(await api('GET', '/api/marketplace/seller/landing')).toEqual({
      status: 503,
      body: { error: 'Selling is off on this node: it needs marketplace.seller.enabled and a chain with the marketplace contracts', code: 'MarketplaceOff', retryable: true },
    });
    chain = null;
    expect(await api('GET', '/api/marketplace/seller/offerings')).toMatchObject({ status: 503, body: { code: 'MarketplaceOff' } });
  });

  it("list the services, with the other sellers' prices while buying is on", async () => {
    const seller = await startedSeller();
    parts = { marketplaceSeller: seller };
    const answer = await api('GET', '/api/marketplace/seller/offerings', agentToken);
    expect(answer.status).toBe(200);
    expect(answer.body.services).toEqual([expect.objectContaining({
      serviceId: A, kind: 'model', name: 'seller-reads', backend: expect.objectContaining({ state: 'up', host: '127.0.0.1:8080' }), others: null, listing: null,
    })]);
    const buyer = new Buyer({ chain: chain!, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
    const gateway = new Gateway({
      chain: chain!, buyerWallet: SIGNER.address, store: buyer.store, keys: new AccessKeys(dir),
      router: new Router({ chain: chain!, offers: async () => [], quote: async () => { throw new Error('no sellers'); } }),
      send: async () => { throw new Error('no sellers'); },
    });
    parts = { marketplaceSeller: seller, marketplace: buyer, marketplaceGateway: gateway };
    expect((await api('GET', '/api/marketplace/seller/offerings')).body.services[0].others).toEqual([]);
  });

  it('shows seller activity only to the node admin and only while selling runs', async () => {
    const path = '/api/marketplace/seller/activity';
    expect(await api('GET', path, agentToken)).toMatchObject({ status: 403, body: { code: 'NodeAdminRequired' } });
    expect(await api('GET', path)).toMatchObject({ status: 503, body: { code: 'MarketplaceOff' } });
    parts = { marketplaceSeller: await startedSeller() };
    const { epoch } = await chain!.getEpochTimes();
    expect(await api('GET', path)).toEqual({ status: 200, body: { epoch, pruned: false, calls: [] } });
    expect(await api('GET', `${path}?epoch=${epoch + 1}`)).toEqual({
      status: 200, body: { epoch: epoch + 1, pruned: false, calls: [] },
    });
  });

  it("show landing to the node admin alone, with the chain's explorer", async () => {
    parts = { marketplaceSeller: await startedSeller() };
    expect(await api('GET', '/api/marketplace/seller/landing', agentToken)).toEqual({
      status: 403, body: { error: "A node-admin token is required to read landing and the node's wallets", code: 'NodeAdminRequired', retryable: false },
    });
    // The explorer the node config names, or the one its chain id has.
    config = { nodeRole: 'core', blockExplorerUrl: 'https://explorer.example' };
    expect((await api('GET', '/api/marketplace/seller/landing')).body).toMatchObject({ explorer: 'https://explorer.example', settings: { stopServingSeconds: 180 } });
    // When new calls stop, as the settings the seller started with say.
    config = { nodeRole: 'core', marketplace: { seller: { enabled: true, stopServingSeconds: 240 } } };
    expect((await api('GET', '/api/marketplace/seller/landing')).body.settings).toEqual({ landingIntervalMinutes: 120, nearLimitShare: 0.5, stopServingSeconds: 240 });
    config = { nodeRole: 'core', chain: { type: 'evm', rpcUrl: 'http://127.0.0.1:8545', hubAddress: OTHER, chainId: 'base:84532' } };
    expect((await api('GET', '/api/marketplace/seller/landing')).body.explorer).toBe('https://sepolia.basescan.org');
    config = { nodeRole: 'core' };
    expect((await api('GET', '/api/marketplace/seller/landing')).body.explorer).toBeNull();
  });
});

describe("the node's wallets", () => {
  it('show to the node admin alone, while buying and selling are off, by role, with the publisher keys by address only', async () => {
    expect(await api('GET', '/api/marketplace/wallets', agentToken)).toMatchObject({ status: 403, body: { code: 'NodeAdminRequired' } });
    const publisher = ethers.Wallet.createRandom();
    await writeFile(join(home, 'publisher-wallets.json'), JSON.stringify({ wallets: [{ address: publisher.address, privateKey: publisher.privateKey }] }));
    const answer = await api('GET', '/api/marketplace/wallets');
    expect(answer.status).toBe(200);
    expect(answer.body.wallets.map((w: { address: string; roles: string[] }) => [w.address, w.roles])).toEqual([
      [SIGNER.address, ['operational']],
      [ADMIN, ['admin']],
      [publisher.address, ['publisher']],
    ]);
    expect(JSON.stringify(answer.body)).not.toContain(publisher.privateKey.slice(2));
  });

  it('name the wallet buying pays from while it is on, and no publisher keys from a file that cannot be read', async () => {
    parts = { marketplace: new Buyer({ chain: chain!, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } }) };
    await writeFile(join(home, 'publisher-wallets.json'), '{ not json');
    const answer = await api('GET', '/api/marketplace/wallets');
    expect(answer.status).toBe(200);
    expect(answer.body.wallets.map((w: { roles: string[] }) => w.roles)).toEqual([['operational', 'buyer'], ['admin']]);
  });

  it('refuse without a chain with the marketplace', async () => {
    chain = null;
    expect(await api('GET', '/api/marketplace/wallets')).toMatchObject({ status: 503, body: { code: 'MarketplaceOff' } });
  });

  it('leave other methods on these paths to the other routes', async () => {
    expect(await api('POST', '/api/marketplace/wallets')).toMatchObject({ status: 503, body: { code: 'MarketplaceOff' } });
    parts = { marketplace: new Buyer({ chain: chain!, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } }) };
    expect(await api('POST', '/api/marketplace/wallets')).toMatchObject({ status: 404 });
    expect(await api('POST', '/api/marketplace/wallets', agentToken)).toMatchObject({ status: 403, body: { code: 'NodeAdminRequired' } });
  });
});

describe("the seller's routes' answers", () => {
  it('refuse as the other marketplace routes do', async () => {
    const answer = async (err: unknown) => {
      const res: any = { statusCode: 0, body: '', writeHead(status: number) { res.statusCode = status; }, setHeader() {}, end(text: string) { res.body = text; } };
      await answerSellerRoute(res, async () => { throw err; });
      return { status: res.statusCode, body: JSON.parse(res.body) };
    };
    expect(await answer(new SellerRouteRefusal(400, 'InvalidRequest', 'price must be a decimal string of wei'))).toEqual({
      status: 400, body: { error: 'price must be a decimal string of wei', code: 'InvalidRequest', retryable: false },
    });
    expect(await answer(new PlanError('the body must be a JSON object'))).toEqual({ status: 400, body: { error: 'the body must be a JSON object', code: 'InvalidRequest', retryable: false } });
    expect(await answer(new MarketplaceRefusal('ServiceNotFound', [A]))).toEqual({ status: 404, body: { error: `ServiceNotFound(${A})`, code: 'ServiceNotFound', args: [A], retryable: false } });
    expect(await answer(new MarketplaceRefusal('EpochStarted'))).toEqual({ status: 409, body: { error: 'EpochStarted()', code: 'EpochStarted', retryable: false } });
    expect(await answer(new MarketplaceRefusal('MarketplaceOff'))).toEqual({ status: 503, body: { error: 'MarketplaceOff()', code: 'MarketplaceOff', retryable: true } });
  });
});

describe('dkg marketplace', () => {
  it("sends the seller's reads and the wallets to their routes", async () => {
    const calls: unknown[][] = [];
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({
      marketplace: async (...args: unknown[]) => { calls.push(args); return { ok: true }; },
    } as unknown as ApiClient);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    for (const argv of [['seller', 'readiness'], ['seller', 'offerings'], ['seller', 'landing'], ['wallets']]) {
      const program = new Command();
      program.exitOverride();
      registerMarketplaceCommand(program);
      await program.parseAsync(['node', 'dkg', 'marketplace', ...argv]);
    }
    expect(calls).toEqual([
      ['GET', '/seller/readiness', undefined],
      ['GET', '/seller/offerings', undefined],
      ['GET', '/seller/landing', undefined],
      ['GET', '/wallets', undefined],
    ]);
  });
});
