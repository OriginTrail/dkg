// SPDX-License-Identifier: Apache-2.0
/**
 * The marketplace's settings routes against MockChainAdapter: PUT /settings,
 * PUT /seller/offerings/:serviceId and PUT /seller/landing/settings write the
 * node config's `marketplace` block, checked as the node checks it when it
 * starts, for the node-admin token alone; the running node keeps the block it
 * started with, the agents' settings its agents are held to included, so
 * each answer, GET /status, the services and landing carry
 * what was saved beside what runs, and `restartNeeded`, until it restarts,
 * a saved backend address in full, and a backend's words of its last failure,
 * for the node-admin token alone; a check or
 * a save that fails changes nothing, a write that fails partway included, as
 * the config is replaced by a file written whole, with the old one's owner,
 * group and permissions; and the `dkg marketplace` commands for
 * each, which refuse what is not a number before they send it.
 */
import { EventEmitter } from 'node:events';
import { chmod, chown, lstat, mkdtemp, open, readdir, readFile, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { ethers } from 'ethers';
import { HubContractNotFoundError, MockChainAdapter, SERVICE_CLASS_INFERENCE, marketplaceChainOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import {
  AccessKeys, Buyer, BuyerStore, Gateway, Router, Seller, UpstreamError, hashServiceOffer, serviceIdOf, type SellerCallSetting, type ServiceOffer,
} from '@origintrail-official/dkg-marketplace';
import { ApiClient } from '../src/api-client.js';
import { registerMarketplaceCommand } from '../src/commands/marketplace.js';
import { loadConfig, saveConfig, type DkgConfig } from '../src/config.js';
import { inConfigSaveTurn } from '../src/config-saves.js';
import { saveConfigAtomically, saveMarketplaceBlock } from '../src/daemon/marketplace-saved-config.js';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { handleSharedMemoryTtlSettingsRequest } from '../src/daemon/shared-memory-ttl-route.js';
import { anotherGroup } from './_helpers/file-groups.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const SECOND = ethers.getAddress(`0x${'0d'.repeat(20)}`);
const AGENT = ethers.getAddress(`0x${'0c'.repeat(20)}`);
const MODEL = 'urn:test:model:settings';
const A = serviceIdOf(MODEL);
const nodeAdmin = requestAuthentication({ kind: 'nodeOperator' });
const agentToken = requestAuthentication({ kind: 'agent', agentAddress: AGENT });
const SERVICE = { model: MODEL, pricePerUnit: '10', backend: { kind: 'llamacpp', baseUrl: 'http://127.0.0.1:8080/v1', model: 'local-model' } };
const TRAC = 10n ** 18n;
/** A model another seller offers, which the node's agents buy, and that seller's key. */
const BOUGHT = 'urn:test:model:bought';
const OFFERER = new ethers.Wallet(`0x${'33'.repeat(32)}`);

let dir: string;
let home: string;
let homeBefore: string | undefined;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter | null;
/** The network config the routes are given: it names the chain, unless a test takes its name away. */
let network: { chain?: { chainId: string } };
let config: DkgConfig;
/** The buyer and its gateway, once a test starts them (`startedBuyer`). */
let buyer: Buyer | undefined;
let gateway: Gateway | undefined;
let seller: Seller | undefined;
/** Whether the backend refuses a call, in words that quote what the call carried, as some backends do. */
let refuses: boolean;

function response(): any {
  const res: any = Object.assign(new EventEmitter(), { statusCode: 0, body: '', writableEnded: false });
  res.writeHead = (status: number) => { res.statusCode = status; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; res.writableEnded = true; };
  return res;
}

async function api(method: string, path: string, body?: unknown, authentication = nodeAdmin): Promise<{ status: number; body: any }> {
  const res = response();
  const req: any = Object.assign(new EventEmitter(), { method, url: path });
  if (body !== undefined) req.__dkgPrebufferedBody = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const url = new URL(`http://127.0.0.1${path}`);
  await handleMarketplaceRoutes({
    req, res, url, path: url.pathname, config, network, actor: { authentication },
    agent: { marketplaceChain: () => chain, getSubscribedContextGraphs: () => new Map(), peerId: 'node-peer' },
    opWallets: { wallets: [{ address: SIGNER.address }, { address: SECOND }] },
    marketplace: buyer, marketplaceGateway: gateway, marketplaceSeller: seller,
  } as unknown as RequestContext);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/** `PUT /api/settings/shared-memory-ttl` for a week, as the node-admin token sends it: another route that saves the config. */
async function ttlForAWeek(): Promise<{ status: number; body: any }> {
  const res = response();
  const req: any = Object.assign(new EventEmitter(), { method: 'PUT', url: '/api/settings/shared-memory-ttl' });
  req.__dkgPrebufferedBody = Buffer.from(JSON.stringify({ ttlDays: 7 }));
  await handleSharedMemoryTtlSettingsRequest({
    req, res, pathname: '/api/settings/shared-memory-ttl', authentication: nodeAdmin, config, setSharedMemoryTtlMs: () => undefined, saveConfig,
  });
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

const saved = async () => JSON.parse(await readFile(join(home, 'config.json'), 'utf8')) as DkgConfig;

async function startedSeller(calls?: SellerCallSetting[]): Promise<Seller> {
  const s = new Seller({
    chain: chain!, dir, signer: SIGNER.address, peerId: 'node-peer', stopServingSeconds: 180, tickSeconds: 300,
    services: [{
      model: MODEL, serviceId: A, pricePerUnit: 10n, capacity: null, provenance: 'weights-pinned', backendTimeoutMs: 60_000,
      connector: {
        kind: 'llamacpp', host: '127.0.0.1:8080',
        complete: async (call) => {
          if (refuses) throw new UpstreamError(`the backend answered 400: invalid argument: ${call.messages.flatMap((m) => (m.role === 'user' ? [m.content] : [])).join(' ')}`, 400);
          return { content: 'synthetic answer', promptTokens: 1, completionTokens: 1 };
        },
      },
    }],
    ...(calls ? { calls } : {}),
  });
  await s.load();
  await s.tick();
  return s;
}

/** A buyer and its gateway, running, whose router reads another seller's signed offer of `BOUGHT`. */
async function startedBuyer(): Promise<void> {
  const { epoch } = await chain!.getEpochTimes();
  const domain = (await chain!.getMarketplaceContracts()).requestDomain;
  mock.seedIdentity(OFFERER.address, 9n);
  vi.spyOn(chain!, 'isShardingTableMember').mockResolvedValue(true);
  const unsigned = {
    seller: 9n, serviceId: serviceIdOf(BOUGHT), serviceClass: SERVICE_CLASS_INFERENCE, unit: 'token' as const, model: BOUGHT,
    provenance: 'upstream-claimed' as const, capacity: null, peerId: 'peer-9', pricePerUnit: 10n, priceEpoch: epoch,
    validUntilEpoch: epoch + 12, withdrawn: false, signedAt: 1,
  };
  const offers: ServiceOffer[] = [{ ...unsigned, signature: OFFERER.signingKey.sign(hashServiceOffer(domain, unsigned)).serialized }];
  const store = new BuyerStore(dir);
  buyer = new Buyer({ chain: chain!, store, config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  gateway = new Gateway({
    chain: chain!, buyerWallet: SIGNER.address, store, keys: new AccessKeys(dir),
    router: new Router({ chain: chain!, offers: async () => offers, quote: async () => { throw new Error('no sellers'); } }),
    send: async () => { throw new Error('no sellers'); },
  });
  await gateway.load();
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-settings-'));
  home = await mkdtemp(join(tmpdir(), 'marketplace-settings-home-'));
  homeBefore = process.env.DKG_HOME;
  process.env.DKG_HOME = home;
  mock = new MockChainAdapter('mock:31337', SIGNER.address);
  mock.setMockACKSigner(SIGNER);
  await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  network = { chain: { chainId: 'base:84532' } };
  config = { nodeRole: 'core', marketplace: { enabled: false } } as unknown as DkgConfig;
  buyer = undefined;
  gateway = undefined;
  seller = undefined;
  refuses = false;
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (homeBefore === undefined) delete process.env.DKG_HOME;
  else process.env.DKG_HOME = homeBefore;
  await rm(dir, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

describe('PUT /settings', () => {
  it('saves the settings while buying and selling are off, and answers the status that runs with the settings saved beside it', async () => {
    const answer = await api('PUT', '/api/marketplace/settings', { buying: true, buyerWallet: SECOND, tracUsd: 0.4 });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      buying: false, selling: false, buyerWallet: SIGNER.address, fx: { tracUsd: null },
      restartNeeded: true, pendingSettings: { buying: true, selling: false, buyerWallet: SECOND, tracUsd: 0.4 },
    });
    expect((await saved()).marketplace).toEqual({ enabled: true, buyerWallet: SECOND, fx: { tracUsd: 0.4, source: 'operator', asOf: expect.any(Number) } });
    // GET /status carries them until the node restarts, for any valid token.
    expect((await api('GET', '/api/marketplace/status', undefined, agentToken)).body).toMatchObject({ buying: false, restartNeeded: true, pendingSettings: { buying: true } });
  });

  it('answers what was saved back as the node runs as no change', async () => {
    await api('PUT', '/api/marketplace/settings', { tracUsd: 0.4 });
    const answer = await api('PUT', '/api/marketplace/settings', { tracUsd: null });
    expect(answer.body.restartNeeded).toBe(false);
    expect(answer.body.pendingSettings).toBeUndefined();
    expect((await saved()).marketplace).toEqual({ enabled: false });
  });

  it('refuses a caller without the node-admin token, a setting the node would not start with, and a node without a chain, saving nothing', async () => {
    expect(await api('PUT', '/api/marketplace/settings', { buying: true }, agentToken)).toMatchObject({ status: 403, body: { code: 'NodeAdminRequired' } });
    expect(await api('PUT', '/api/marketplace/settings', { buyerWallet: AGENT })).toMatchObject({ status: 400, body: { code: 'InvalidRequest', error: expect.stringMatching(/not one of this node's operational wallets/) } });
    expect(await api('PUT', '/api/marketplace/settings', { selling: true })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/must list at least one service/) } });
    expect(await api('PUT', '/api/marketplace/settings', 'not json')).toMatchObject({ status: 400, body: { code: 'InvalidRequest', error: 'the body must be a JSON object' } });
    expect(await api('PUT', '/api/marketplace/settings', { enabled: true })).toMatchObject({ status: 400 });
    chain = null;
    expect(await api('PUT', '/api/marketplace/settings', { buying: true })).toMatchObject({ status: 503, body: { code: 'MarketplaceOff' } });
    await expect(readFile(join(home, 'config.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(config.marketplace).toEqual({ enabled: false });
  });

  it('turns selling on once a service is listed', async () => {
    config.marketplace = { enabled: false, seller: { enabled: false, services: [SERVICE] } } as DkgConfig['marketplace'];
    const answer = await api('PUT', '/api/marketplace/settings', { selling: true });
    expect(answer.body).toMatchObject({ selling: false, restartNeeded: true, pendingSettings: { selling: true } });
    expect((await saved()).marketplace).toMatchObject({ seller: { enabled: true, services: [SERVICE] } });
  });
});

describe("a service's settings", () => {
  it('need selling on, the node-admin token, and a service the node sells', async () => {
    expect(await api('PUT', `/api/marketplace/seller/offerings/${A}`, { tools: true })).toMatchObject({ status: 503, body: { code: 'MarketplaceOff' } });
    seller = await startedSeller();
    expect(await api('PUT', `/api/marketplace/seller/offerings/${A}`, { tools: true }, agentToken)).toMatchObject({ status: 403 });
    expect(await api('PUT', `/api/marketplace/seller/offerings/0x${'99'.repeat(32)}`, { tools: true })).toMatchObject({ status: 404, body: { code: 'ServiceNotFound' } });
    // A service the node sells that its config no longer lists.
    config.marketplace = { enabled: false, seller: { enabled: true, services: [] } } as DkgConfig['marketplace'];
    expect(await api('PUT', `/api/marketplace/seller/offerings/${A}`, { tools: true })).toMatchObject({ status: 404, body: { code: 'ServiceNotFound', args: [A] } });
  });

  it("save a service's settings, answered and listed beside those it runs with until the node restarts", async () => {
    config.marketplace = { enabled: false, seller: { enabled: true, services: [SERVICE] } } as DkgConfig['marketplace'];
    seller = await startedSeller();
    const answer = await api('PUT', `/api/marketplace/seller/offerings/${A.toUpperCase().replace('0X', '0x')}`, { baseUrl: 'http://127.0.0.1:9090/v1', capacity: 3, timeoutMs: 20_000 });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({
      serviceId: A, capacity: null, timeoutMs: 60_000, backend: { host: '127.0.0.1:8080' },
      pendingSettings: { baseUrl: 'http://127.0.0.1:9090/v1', capacity: 3, timeoutMs: 20_000 }, restartNeeded: true,
    });
    expect((await saved()).marketplace).toMatchObject({ seller: { services: [{ ...SERVICE, capacity: 3, backend: { ...SERVICE.backend, baseUrl: 'http://127.0.0.1:9090/v1', timeoutMs: 20_000 } }] } });
    expect((await api('GET', '/api/marketplace/seller/offerings', undefined, agentToken)).body.services[0]).toMatchObject({ pendingSettings: { capacity: 3 } });
    expect((await api('GET', '/api/marketplace/status')).body).toMatchObject({ restartNeeded: true });
    expect((await api('GET', '/api/marketplace/status')).body.pendingSettings).toBeUndefined();
  });

  it("answer the service with its backend's words of its last failure, which no token but the node-admin one reads", async () => {
    config.marketplace = { enabled: false, seller: { enabled: true, services: [SERVICE] } } as DkgConfig['marketplace'];
    seller = await startedSeller();
    refuses = true;
    await expect(seller.backends.get(A)!.complete({ messages: [{ role: 'user', content: 'buyer-marker-8' }], maxTokens: 1 })).rejects.toThrow('buyer-marker-8');
    const words = 'the backend answered 400: invalid argument: buyer-marker-8';
    expect((await api('PUT', `/api/marketplace/seller/offerings/${A}`, { capacity: 3 })).body.backend).toMatchObject({ state: 'down', problem: words });
    const read = (await api('GET', '/api/marketplace/seller/offerings', undefined, agentToken)).body;
    expect(read.services[0]).toMatchObject({ serviceId: A, backend: { state: 'down' }, pendingSettings: { capacity: 3 } });
    expect(read.services[0].backend).not.toHaveProperty('problem');
    expect(JSON.stringify(read)).not.toContain('buyer-marker-8');
    expect((await api('GET', '/api/marketplace/seller/offerings')).body.services[0].backend).toMatchObject({ state: 'down', problem: words });
  });

  it("tell a caller without the node-admin token a saved backend address's origin alone", async () => {
    config.marketplace = { enabled: false, seller: { enabled: true, services: [SERVICE] } } as DkgConfig['marketplace'];
    seller = await startedSeller();
    const address = 'http://usr-x1:pwd-x2@127.0.0.1:9090/v1/path-x3?key=query-x4';
    expect((await api('PUT', `/api/marketplace/seller/offerings/${A}`, { baseUrl: address })).body).toMatchObject({ pendingSettings: { baseUrl: address } });
    const read = (await api('GET', '/api/marketplace/seller/offerings', undefined, agentToken)).body;
    expect(read.services[0].pendingSettings).toEqual({ baseUrl: 'http://127.0.0.1:9090' });
    expect(JSON.stringify(read)).not.toMatch(/usr-x1|pwd-x2|path-x3|query-x4/);
    expect((await api('GET', '/api/marketplace/seller/offerings')).body.services[0].pendingSettings).toEqual({ baseUrl: address });
  });

  it('list a call service with none of these settings, and refuse to save them for it', async () => {
    const CALL = `0x${'ca'.repeat(32)}`;
    config.marketplace = { enabled: false, seller: { enabled: true, services: [SERVICE] } } as DkgConfig['marketplace'];
    seller = await startedSeller([{
      serviceId: CALL, pricePerUnit: 50n, capacity: 1, timeoutMs: 30_000, maxRows: 100, maxResultBytes: 65_536,
      backend: { describe: async () => null, run: async () => ({}) },
    }]);
    await api('PUT', `/api/marketplace/seller/offerings/${A}`, { capacity: 3 });
    const { services } = (await api('GET', '/api/marketplace/seller/offerings', undefined, agentToken)).body;
    expect(services.map((s: { serviceId: string }) => s.serviceId)).toEqual([A, CALL]);
    expect(services[0]).toMatchObject({ pendingSettings: { capacity: 3 } });
    expect(services[1]).toMatchObject({ kind: 'catalog-query', unit: 'call' });
    expect(services[1]).not.toHaveProperty('pendingSettings');
    expect(await api('PUT', `/api/marketplace/seller/offerings/${CALL}`, { capacity: 3 })).toMatchObject({ status: 404, body: { code: 'ServiceNotFound', args: [CALL] } });
  });

  it("refuse a call service's limits and a backend the node would not start, saving nothing", async () => {
    config.marketplace = { enabled: false, seller: { enabled: true, services: [SERVICE] } } as DkgConfig['marketplace'];
    seller = await startedSeller();
    expect(await api('PUT', `/api/marketplace/seller/offerings/${A}`, { maxRows: 100 })).toMatchObject({ status: 400 });
    expect(await api('PUT', `/api/marketplace/seller/offerings/${A}`, { baseUrl: 'http://gpu-2.example/v1' })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/loopback/) } });
    await expect(readFile(join(home, 'config.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    // The price route is the price route's.
    expect(await api('PUT', `/api/marketplace/seller/offerings/${A}/price`, { price: '25' })).toMatchObject({ status: 200, body: { nextPrice: '25' } });
  });
});

describe('the landing settings', () => {
  it('need selling on and all three settings', async () => {
    expect(await api('PUT', '/api/marketplace/seller/landing/settings', { landingIntervalMinutes: 60, nearLimitShare: 0.5, stopServingSeconds: 180 }))
      .toMatchObject({ status: 503, body: { code: 'MarketplaceOff' } });
    seller = await startedSeller();
    expect(await api('PUT', '/api/marketplace/seller/landing/settings', { landingIntervalMinutes: 60 })).toMatchObject({ status: 400 });
  });

  it('save them, answered and shown on landing beside those the seller runs with until the node restarts', async () => {
    config.marketplace = { enabled: false, seller: { enabled: true, services: [SERVICE] } } as DkgConfig['marketplace'];
    seller = await startedSeller();
    const answer = await api('PUT', '/api/marketplace/seller/landing/settings', { landingIntervalMinutes: 60, nearLimitShare: 0.25, stopServingSeconds: 240 });
    expect(answer.body).toMatchObject({
      settings: { landingIntervalMinutes: 120, nearLimitShare: 0.5, stopServingSeconds: 180 },
      pendingSettings: { landingIntervalMinutes: 60, nearLimitShare: 0.25, stopServingSeconds: 240 },
      restartNeeded: true,
    });
    expect((await saved()).marketplace).toMatchObject({ seller: { stopServingSeconds: 240, landing: { landingIntervalMinutes: 60, nearLimitShare: 0.25 } } });
    expect((await api('GET', '/api/marketplace/seller/landing')).body.pendingSettings).toEqual({ landingIntervalMinutes: 60, nearLimitShare: 0.25, stopServingSeconds: 240 });
    // Saved back as the seller runs, landing waits for nothing.
    const back = await api('PUT', '/api/marketplace/seller/landing/settings', { landingIntervalMinutes: 120, nearLimitShare: 0.5, stopServingSeconds: 180 });
    expect(back.body.pendingSettings).toBeUndefined();
    expect(back.body.restartNeeded).toBe(true);
  });
});

describe('a write whose answer the chain cannot give', () => {
  it('saves nothing, as what runs is read from the chain before the save', async () => {
    config.marketplace = { enabled: false, seller: { enabled: true, services: [SERVICE] } } as DkgConfig['marketplace'];
    seller = await startedSeller();
    const before = structuredClone(config.marketplace);
    const epochTimes = vi.spyOn(chain!, 'getEpochTimes').mockRejectedValue(new Error('synthetic chain timeout'));
    for (const [path, body] of [
      ['/api/marketplace/settings', { tracUsd: 0.4 }],
      [`/api/marketplace/seller/offerings/${A}`, { capacity: 3 }],
      ['/api/marketplace/seller/landing/settings', { landingIntervalMinutes: 60, nearLimitShare: 0.25, stopServingSeconds: 240 }],
    ] as const) {
      epochTimes.mockClear();
      expect(await api('PUT', path, body)).toMatchObject({ status: 500, body: { code: 'Error' } });
      expect(epochTimes).toHaveBeenCalled();
    }
    await expect(readFile(join(home, 'config.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(config.marketplace).toEqual(before);
  });

  it('saves nothing for a chain without the marketplace contracts, whether or not the node names its chain', async () => {
    const before = structuredClone(config.marketplace);
    const contracts = vi.spyOn(chain!, 'getMarketplaceContracts')
      .mockRejectedValue(new HubContractNotFoundError('ServiceSubscriptions', '0x0000000000000000000000000000000000000001'));
    for (const named of [{ chain: { chainId: 'base:84532' } }, {}]) {
      network = named;
      contracts.mockClear();
      expect(await api('PUT', '/api/marketplace/settings', { buying: true })).toMatchObject({ status: 503, body: { code: 'MarketplaceOff' } });
      expect(contracts).toHaveBeenCalled();
    }
    await expect(readFile(join(home, 'config.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(config.marketplace).toEqual(before);
  });
});

describe('saving the block', () => {
  it('takes turns, and a save that fails leaves the config as it was', async () => {
    const writes: unknown[] = [];
    const save = async (c: DkgConfig) => { writes.push(structuredClone(c.marketplace)); };
    // The first save is held until it fails: the second waits for it, then makes its change on the config as it was.
    let failFirst: ((err: Error) => void) | undefined;
    const first = saveMarketplaceBlock(config, (b) => ({ ...(b as object), first: 1 }), (c) => {
      writes.push(structuredClone(c.marketplace));
      return new Promise<void>((_resolve, reject) => { failFirst = reject; });
    });
    const second = saveMarketplaceBlock(config, (b) => ({ ...(b as object), second: 2 }), save);
    await vi.waitFor(() => expect(failFirst).toBeDefined());
    await new Promise((resolve) => setImmediate(resolve));
    expect(writes).toEqual([{ enabled: false, first: 1 }]);
    failFirst!(new Error('disk full'));
    await expect(first).rejects.toThrow('disk full');
    await second;
    expect(writes).toEqual([{ enabled: false, first: 1 }, { enabled: false, second: 2 }]);
    expect(config.marketplace).toEqual({ enabled: false, second: 2 });
    // A change that throws saves nothing, and the next save still runs.
    await expect(saveMarketplaceBlock(config, () => { throw new Error('refused'); }, save)).rejects.toThrow('refused');
    await saveMarketplaceBlock(config, (b) => ({ ...(b as object), third: 3 }), save);
    expect(writes).toHaveLength(3);
    expect(config.marketplace).toEqual({ enabled: false, second: 2, third: 3 });
  });

  it('keeps both of two saves that overlap and succeed, each made on what the one before it saved', async () => {
    const writes: unknown[] = [];
    let finishFirst: (() => void) | undefined;
    const first = saveMarketplaceBlock(config, (b) => ({ ...(b as object), buying: true }), (c) => {
      writes.push(structuredClone(c.marketplace));
      return new Promise<void>((resolve) => { finishFirst = resolve; });
    });
    const second = saveMarketplaceBlock(config, (b) => ({ ...(b as object), fx: { tracUsd: 0.4 } }), async (c) => { writes.push(structuredClone(c.marketplace)); });
    await vi.waitFor(() => expect(finishFirst).toBeDefined());
    await new Promise((resolve) => setImmediate(resolve));
    expect(writes).toEqual([{ enabled: false, buying: true }]);
    finishFirst!();
    await Promise.all([first, second]);
    expect(writes).toEqual([{ enabled: false, buying: true }, { enabled: false, buying: true, fx: { tracUsd: 0.4 } }]);
    expect(config.marketplace).toEqual({ enabled: false, buying: true, fx: { tracUsd: 0.4 } });
  });

  /** Resolves once `p` is done, or after the time a save takes if it is not. */
  const doneOrAWhile = (p: Promise<unknown>) => Promise.race([p, new Promise((resolve) => setTimeout(resolve, 200))]);

  // A held save is let go when its test ends, failing or not, and the saves waiting on it finish: none holds up the next.
  const holding: (() => void)[] = [];
  afterEach(async () => {
    for (const release of holding.splice(0)) release();
    await inConfigSaveTurn(async () => undefined);
  });

  /** A save of the block held once it has the config written down, until `release` or `fail`. */
  function heldSave() {
    let writing!: () => void;
    const written = new Promise<void>((resolve) => { writing = resolve; });
    let release!: () => void;
    let fail!: (err: Error) => void;
    const held = new Promise<void>((resolve, reject) => { release = resolve; fail = reject; });
    holding.push(() => release());
    const io = {
      open: async (path: string, flags: 'wx', mode?: number) => { writing(); await held; return open(path, flags, mode); },
      writeFile,
      rename,
      unlink,
    };
    const saving = saveMarketplaceBlock(config, (b) => ({ ...(b as object), buying: true }), (c) => saveConfigAtomically(c, io));
    return { saving, written, release: () => release(), fail: (err: Error) => fail(err) };
  }

  it("takes turns with the node's other saves of the config, so neither writes an older copy over the other's change", async () => {
    const block = heldSave();
    await block.written;
    // Another route changes another setting meanwhile. Given the time to save, it waits for the block's save, which has
    // written nothing yet.
    const ttl = ttlForAWeek();
    await doneOrAWhile(ttl);
    await expect(readFile(join(home, 'config.json'), 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
    block.release();
    await block.saving;
    expect(await ttl).toMatchObject({ status: 200 });
    expect(await saved()).toMatchObject({ sharedMemoryTtlMs: WEEK_MS, marketplace: { enabled: false, buying: true } });
  });

  it('leaves no other save of the config to keep the block of a save that fails', async () => {
    const block = heldSave();
    await block.written;
    const ttl = ttlForAWeek();
    await doneOrAWhile(ttl);
    block.fail(Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }));
    await expect(block.saving).rejects.toThrow('no space left on device');
    expect(await ttl).toMatchObject({ status: 200 });
    const after = await saved();
    expect(after.sharedMemoryTtlMs).toBe(WEEK_MS);
    expect(after.marketplace).toEqual({ enabled: false });
  });

  it('replaces the config with a file written whole, so a write that fails partway leaves the saved config as it was', async () => {
    await saveMarketplaceBlock(config, (b) => ({ ...(b as object), buying: true }));
    const before = await readFile(join(home, 'config.json'), 'utf8');
    const full = Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    const io = {
      open: async (path: string, flags: 'wx', mode?: number) => {
        const file = await open(path, flags, mode);
        const writeSome = async (data: string) => { await file.writeFile(data.slice(0, 12)); throw full; };
        return { writeFile: writeSome, sync: () => file.sync(), close: () => file.close() };
      },
      writeFile,
      rename,
      unlink,
    };
    await expect(saveConfigAtomically({ ...config, marketplace: { enabled: true } } as DkgConfig, io)).rejects.toBe(full);
    expect(await readFile(join(home, 'config.json'), 'utf8')).toBe(before);
    expect(JSON.parse(before).marketplace).toEqual({ enabled: false, buying: true });
    // The file it wrote in part is gone.
    expect(await readdir(home)).toEqual(['config.json']);
  });

  it('keeps a config that is a link pointing where it did, replacing the file it points to with the same permissions', async () => {
    const target = join(dir, 'config-kept-elsewhere.json');
    await writeFile(target, `${JSON.stringify(config)}\n`, { mode: 0o600 });
    await symlink(target, join(home, 'config.json'));
    const before = await stat(target);
    expect(await api('PUT', '/api/marketplace/settings', { tracUsd: 0.4 })).toMatchObject({ status: 200 });
    expect((await lstat(join(home, 'config.json'))).isSymbolicLink()).toBe(true);
    const after = await stat(target);
    expect(after.ino).not.toBe(before.ino);
    expect(after.mode & 0o777).toBe(0o600);
    expect((await saved()).marketplace).toEqual({ enabled: false, fx: { tracUsd: 0.4, source: 'operator', asOf: expect.any(Number) } });
  });

  it('makes config.json with the permissions of the config file the node reads, or the owner alone when there is none', async () => {
    const json = join(home, 'config.json');
    const yaml = join(home, 'config.yaml');
    const modeOf = async (path: string) => (await stat(path)).mode & 0o777;
    expect(await api('PUT', '/api/marketplace/settings', { tracUsd: 0.4 })).toMatchObject({ status: 200 });
    expect(await modeOf(json)).toBe(0o600);
    // A node set up from config.yaml, readable by its owner alone or by its group too. The permissions are given once
    // the file has its owner and group, so the process's umask takes none of them away.
    for (const [mode, tracUsd] of [[0o600, 0.5], [0o640, 0.6]] as const) {
      await rm(json);
      await writeFile(yaml, 'nodeRole: core\n');
      await chmod(yaml, mode);
      expect(await api('PUT', '/api/marketplace/settings', { tracUsd })).toMatchObject({ status: 200 });
      expect(await modeOf(json)).toBe(mode);
      expect((await saved()).marketplace).toMatchObject({ fx: { tracUsd } });
    }
  });

  it("lets its owner write a config.json it makes beside a read-only config.yaml, so the node's own saves after it can", async () => {
    const json = join(home, 'config.json');
    const yaml = join(home, 'config.yaml');
    await rm(json, { force: true });
    await writeFile(yaml, 'nodeRole: core\n');
    await chmod(yaml, 0o440);
    expect(await api('PUT', '/api/marketplace/settings', { tracUsd: 0.7 })).toMatchObject({ status: 200 });
    expect((await stat(json)).mode & 0o777).toBe(0o640);
    // The node's own save replaces config.json.
    await saveConfig({ ...(await loadConfig()), name: 'after' });
    expect(await saved()).toMatchObject({ name: 'after', marketplace: { fx: { tracUsd: 0.7 } } });
  });

  it('keeps the owner and group of the config file it replaces, or makes config.json from, with its permissions', async () => {
    const json = join(home, 'config.json');
    const yaml = join(home, 'config.yaml');
    const group = await anotherGroup(home);
    // config.json replaced, then config.json made on a node set up from config.yaml, each read by its owner and group.
    for (const [source, tracUsd] of [[json, 0.4], [yaml, 0.5]] as const) {
      await rm(json, { force: true });
      await writeFile(source, source === json ? `${JSON.stringify(config)}\n` : 'nodeRole: core\n');
      await chmod(source, 0o640);
      const { uid } = await stat(source);
      await chown(source, uid, group);
      expect(await api('PUT', '/api/marketplace/settings', { tracUsd })).toMatchObject({ status: 200 });
      const after = await stat(json);
      expect({ uid: after.uid, gid: after.gid, mode: after.mode & 0o777 }).toEqual({ uid, gid: group, mode: 0o640 });
      expect((await saved()).marketplace).toMatchObject({ fx: { tracUsd } });
    }
  });

  it("writes the new config readable by its owner alone until it has the old one's owner and group, and writes the old file in place when the node may not give it those", async () => {
    const json = join(home, 'config.json');
    await writeFile(json, `${JSON.stringify(config)}\n`);
    await chmod(json, 0o640);
    // The permissions of the file written beside the config each time it is given an owner and group.
    const held: number[] = [];
    const giving = {
      open, writeFile, rename, unlink,
      chown: async (path: string, uid: number, gid: number) => { held.push((await stat(path)).mode & 0o777); await chown(path, uid, gid); },
    };
    await saveConfigAtomically({ ...config, marketplace: { enabled: true } } as DkgConfig, giving);
    expect(held).toHaveLength(1);
    expect(held[0]! & 0o077).toBe(0);
    expect((await stat(json)).mode & 0o777).toBe(0o640);
    // An owner or group the node may not give a file: the config is written in place, so it stays theirs.
    const before = await stat(json);
    const refused = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    const refusing = { open, writeFile, rename, unlink, chown: async () => { throw refused; } };
    await saveConfigAtomically({ ...config, marketplace: { enabled: false, buying: true } } as DkgConfig, refusing);
    const after = await stat(json);
    expect({ ino: after.ino, mode: after.mode & 0o777 }).toEqual({ ino: before.ino, mode: 0o640 });
    expect((await saved()).marketplace).toEqual({ enabled: false, buying: true });
    expect(await readdir(home)).toEqual(['config.json']);
  });

  it('writes the config the node runs with, its new block in it, when there is no config file to start from', async () => {
    // A node whose config file was removed while it runs: the save writes its settings back, not the block alone.
    const settings = { nodeRole: 'core', name: 'running-node', networkConfig: 'testnet', listenPort: 9300, contextGraphs: ['running-graph'] };
    config = { ...config, ...settings } as DkgConfig;
    expect((await api('PUT', '/api/marketplace/settings', { tracUsd: 0.4 })).status).toBe(200);
    const marketplace = { enabled: false, fx: { tracUsd: 0.4, source: 'operator', asOf: expect.any(Number) } };
    expect(await saved()).toEqual({ ...settings, marketplace });
    // As the node reads it when it restarts: the Core node it was, not an Edge node with the defaults.
    expect(await loadConfig()).toMatchObject({ ...settings, marketplace });
  });

  it('keeps what a separate command saved in the config since the node read it, from config.json or config.yaml', async () => {
    // `dkg subscribe --save`, say, run in its own process: the running node's config has not seen it.
    await writeFile(join(home, 'config.json'), `${JSON.stringify({ nodeRole: 'core', contextGraphs: ['saved-by-a-command'], marketplace: { enabled: false } }, null, 2)}\n`);
    expect(await api('PUT', '/api/marketplace/settings', { tracUsd: 0.4 })).toMatchObject({ status: 200 });
    expect(await saved()).toEqual({
      nodeRole: 'core',
      contextGraphs: ['saved-by-a-command'],
      marketplace: { enabled: false, fx: { tracUsd: 0.4, source: 'operator', asOf: expect.any(Number) } },
    });
    expect(config.contextGraphs).toBeUndefined();
    await rm(join(home, 'config.json'));
    await writeFile(join(home, 'config.yaml'), 'nodeRole: core\ncontextGraphs: [saved-in-yaml]\n');
    expect(await api('PUT', '/api/marketplace/settings', { tracUsd: 0.5 })).toMatchObject({ status: 200 });
    expect(await saved()).toMatchObject({ contextGraphs: ['saved-in-yaml'], marketplace: { fx: { tracUsd: 0.5 } } });
  });

  it("keeps what was edited into the config file's marketplace block since the node read it, and runs the block it started with until it restarts", async () => {
    // Buying turned on by hand in config.json before the node restarts: the running node has not seen it.
    await writeFile(join(home, 'config.json'), `${JSON.stringify({ ...config, marketplace: { enabled: true, buyerWallet: SECOND } }, null, 2)}\n`);
    expect(await api('PUT', '/api/marketplace/settings', { tracUsd: 0.4 })).toMatchObject({
      status: 200,
      body: { buying: false, restartNeeded: true, pendingSettings: { buying: true, buyerWallet: SECOND, tracUsd: 0.4 } },
    });
    expect((await saved()).marketplace).toEqual({ enabled: true, buyerWallet: SECOND, fx: { tracUsd: 0.4, source: 'operator', asOf: expect.any(Number) } });
    expect((await api('GET', '/api/marketplace/status')).body).toMatchObject({ buying: false, restartNeeded: true, pendingSettings: { buying: true } });
  });

  it("holds the node's agents to the agents' settings it started with until it restarts, while a save of other settings keeps those edited in", async () => {
    await startedBuyer();
    const { key } = await gateway!.keys.make({ label: 'agent calls', budget: TRAC, services: null, rps: 1, expiresAt: null }, 1);
    config = { nodeRole: 'core', marketplace: { enabled: true, buyerWallet: SIGNER.address } } as unknown as DkgConfig;
    // Agents' buying, with a cap, and their calls, on the node's key, turned on by hand in config.json before the node
    // restarts: the running node has not seen them.
    const agents = { buying: true, maxSpendPerEpoch: String(20n * TRAC), callKey: key.keyId };
    await writeFile(join(home, 'config.json'), `${JSON.stringify({ ...config, marketplace: { ...config.marketplace, agents } }, null, 2)}\n`);
    expect(await api('PUT', '/api/marketplace/settings', { tracUsd: 0.4 })).toMatchObject({ status: 200, body: { restartNeeded: true } });
    expect((await saved()).marketplace).toMatchObject({ agents, fx: { tracUsd: 0.4 } });
    // Until it restarts, its agents may neither buy nor call through it.
    const purchase = { service: BOUGHT, valueTrac: '10' };
    const quote = await api('POST', '/api/marketplace/agent/purchases/preview', purchase, agentToken);
    expect(quote).toMatchObject({ status: 200, body: { refusal: { code: 'AgentBuyingOff' } } });
    expect(await api('POST', '/api/marketplace/agent/purchases', { ...purchase, quoteId: quote.body.quoteId }, agentToken))
      .toMatchObject({ status: 403, body: { code: 'AgentBuyingOff' } });
    expect(await api('POST', '/api/marketplace/agent/chat', { model: BOUGHT, messages: [{ role: 'user', content: 'synthetic question' }] }, agentToken))
      .toMatchObject({ status: 403, body: { code: 'AgentCallsOff' } });
    expect((await api('GET', '/api/marketplace/agent', undefined, agentToken)).body)
      .toMatchObject({ buying: { enabled: false, maxSpendPerEpoch: '0' }, calls: { enabled: false } });
    // Restarted, the node reads its config as saved: its agents buy within the cap edited in, and call on its key.
    config = await loadConfig();
    expect((await api('GET', '/api/marketplace/agent', undefined, agentToken)).body).toMatchObject({
      buying: { enabled: true, maxSpendPerEpoch: String(20n * TRAC) }, calls: { enabled: true, keyId: key.keyId },
    });
    const { epoch } = await chain!.getEpochTimes();
    const again = (await api('POST', '/api/marketplace/agent/purchases/preview', purchase, agentToken)).body;
    expect(again.refusal).toBeUndefined();
    expect(await api('POST', '/api/marketplace/agent/purchases', { ...purchase, quoteId: again.quoteId }, agentToken))
      .toMatchObject({ status: 200, body: { repeated: false, epoch: epoch + 1 } });
  });

  it('writes nothing over a config file it cannot read, and says so without quoting it', async () => {
    const broken = '{ "nodeRole": "core", "apiKey": "synthetic-x10" ';
    await writeFile(join(home, 'config.json'), broken);
    expect(await api('PUT', '/api/marketplace/settings', { tracUsd: 0.4 }))
      .toMatchObject({ status: 500, body: { code: 'Error', error: "The node's config.json cannot be read, so nothing is saved" } });
    expect(await readFile(join(home, 'config.json'), 'utf8')).toBe(broken);
    // Nor over one that reads but holds no config.
    await writeFile(join(home, 'config.json'), '[]\n');
    expect(await api('PUT', '/api/marketplace/settings', { tracUsd: 0.4 }))
      .toMatchObject({ status: 500, body: { error: "The node's config.json does not hold a config, so nothing is saved" } });
    expect(await readFile(join(home, 'config.json'), 'utf8')).toBe('[]\n');
    expect(config.marketplace).toEqual({ enabled: false });
  });
});

describe('dkg marketplace', () => {
  it('sends each settings command to its route', async () => {
    const calls: unknown[][] = [];
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({
      marketplace: async (...args: unknown[]) => { calls.push(args); return { ok: true }; },
    } as unknown as ApiClient);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const run = async (...argv: string[]) => {
      const program = new Command();
      program.exitOverride();
      registerMarketplaceCommand(program);
      await program.parseAsync(['node', 'dkg', 'marketplace', ...argv]);
    };
    await run('settings', '--buying', 'on', '--selling', 'off', '--buyer-wallet', SECOND, '--trac-usd', '0.4');
    await run('settings', '--trac-usd', 'none');
    await run('seller', 'service-settings', A, '--base-url', 'http://127.0.0.1:9090/v1', '--tools', 'off', '--capacity', 'none', '--timeout-ms', '20000');
    await run('seller', 'service-settings', A, '--capacity', '3');
    await run('seller', 'landing-settings', '--interval-minutes', '60', '--near-limit-share', '0.25', '--stop-serving-seconds', '240');
    expect(calls).toEqual([
      ['PUT', '/settings', { buying: true, selling: false, buyerWallet: SECOND, tracUsd: 0.4 }],
      ['PUT', '/settings', { tracUsd: null }],
      ['PUT', `/seller/offerings/${A}`, { baseUrl: 'http://127.0.0.1:9090/v1', tools: false, capacity: null, timeoutMs: 20_000 }],
      ['PUT', `/seller/offerings/${A}`, { capacity: 3 }],
      ['PUT', '/seller/landing/settings', { landingIntervalMinutes: 60, nearLimitShare: 0.25, stopServingSeconds: 240 }],
    ]);
  });

  it('refuses what is not a number before it sends it, as JSON would send it as null, which clears the setting; none clears it', async () => {
    config.marketplace = { enabled: false, seller: { enabled: true, services: [SERVICE] } } as DkgConfig['marketplace'];
    seller = await startedSeller();
    // The real client: what it sends is answered by the routes, as the daemon answers it.
    const sent: string[] = [];
    vi.spyOn(ApiClient, 'connect').mockResolvedValue(new ApiClient('http://127.0.0.1:9200'));
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent.push(String(init.body));
      const answer = await api(init.method ?? 'GET', new URL(url).pathname, init.body as string | undefined);
      return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'Content-Type': 'application/json' } });
    });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit);
    const run = async (...argv: string[]) => {
      const program = new Command();
      program.exitOverride();
      registerMarketplaceCommand(program);
      await program.parseAsync(['node', 'dkg', 'marketplace', ...argv]);
    };
    await run('settings', '--trac-usd', '0.4');
    await run('seller', 'service-settings', A, '--capacity', '3');
    const before = await saved();
    expect(before.marketplace).toMatchObject({ fx: { tracUsd: 0.4 }, seller: { services: [{ capacity: 3 }] } });

    for (const argv of [
      ['settings', '--trac-usd', 'oops'],
      ['seller', 'service-settings', A, '--capacity', '1e309'],
      ['seller', 'service-settings', A, '--timeout-ms', 'Infinity'],
      ['seller', 'landing-settings', '--interval-minutes', '60', '--near-limit-share', '', '--stop-serving-seconds', '240'],
    ]) await expect(run(...argv)).rejects.toThrow('exit 1');
    expect(errors.mock.calls).toEqual([
      ['--trac-usd must be a number or none'], ['--capacity must be a number or none'], ['--timeout-ms must be a number'], ['--near-limit-share must be a number'],
    ]);
    expect(sent).toHaveLength(2);
    expect(await saved()).toEqual(before);

    await run('settings', '--trac-usd', 'none');
    await run('seller', 'service-settings', A, '--capacity', 'none');
    expect(sent.slice(2)).toEqual(['{"tracUsd":null}', '{"capacity":null}']);
    const after = (await saved()).marketplace as { fx?: unknown; seller: { services: Array<{ capacity?: number }> } };
    expect(after.fx).toBeUndefined();
    expect(after.seller.services[0]!.capacity).toBeUndefined();
  });

  it('refuses a state that is not on or off before it connects', async () => {
    const connect = vi.spyOn(ApiClient, 'connect');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit);
    const program = new Command();
    program.exitOverride();
    registerMarketplaceCommand(program);
    await expect(program.parseAsync(['node', 'dkg', 'marketplace', 'settings', '--buying', 'yes'])).rejects.toThrow('exit 1');
    expect(errors).toHaveBeenCalledWith('--buying must be on or off');
    expect(connect).not.toHaveBeenCalled();
  });
});
