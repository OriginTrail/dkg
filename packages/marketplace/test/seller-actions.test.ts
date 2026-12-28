// SPDX-License-Identifier: Apache-2.0
/**
 * The seller's actions on its offerings (seller-actions.ts, seller-state.ts)
 * against MockChainAdapter's marketplace: a paused or withdrawn offering
 * refuses new calls with a code buyers know and quotes as unavailable; a
 * paused offer keeps being extended, a withdrawn one is published withdrawn
 * once and stays so across a restart, and a resumed one is listed again, each
 * by the action's own run of the offer job, unless its asset expired; actions
 * at the same time each keep the other's; publishing now drops one offering's
 * retry wait, even while a run under way fails it, and a run under way
 * publishes what an action set of an offering it has yet to reach; a check
 * asks the backend's model list, spending no tokens, and keeps what it found,
 * with no key and no URL's user and password in it; the services read shows a
 * backend's words of its last failure, which may quote a buyer's call, to the
 * node-admin token alone; and the states file is kept and read back as the
 * prices file is.
 */
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  MockChainAdapter,
  SERVICE_CLASS_INFERENCE,
  marketplaceChainOf,
  signServiceRequest,
  type EpochTimes,
  type MarketplaceChainAdapter,
  type MarketplaceDomain,
  type ServiceRequest,
} from '@origintrail-official/dkg-chain';
import {
  OfferingStates,
  PROBE_TIMEOUT_MS,
  Seller,
  TERM_EPOCHS,
  UpstreamError,
  checkBackendView,
  connectorOf,
  offeringActionView,
  requestToWire,
  sellerServicesView,
  serviceIdOf,
  type Connector,
  type OfferAssets,
  type OfferingDetail,
} from '../src/index.js';
import { ServiceBackend } from '../src/seller-backend.js';

const SELLER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const SESSION = new ethers.Wallet(`0x${'33'.repeat(32)}`);
const BUYER = ethers.getAddress(`0x${'b1'.repeat(20)}`);
const MODEL = 'urn:test:model:actions';
const A = serviceIdOf(MODEL);
const OTHER = serviceIdOf(`${MODEL}:other`);
const PRICE = 10n;
const BODY = { messages: [{ role: 'user' as const, content: 'synthetic question' }], max_tokens: 50 };

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let domain: MarketplaceDomain;
let probe: (() => Promise<void>) | undefined;
let published: Array<{ name: string; withdrawn: boolean }>;
/** The offers whose publish fails, by asset name. */
let failing: Set<string>;
/** Whether the chain's epoch read fails, as a chain that does not answer fails it. */
let chainDown: boolean;

const connector = (): Connector => ({
  kind: 'openai',
  host: 'gpu-1.example',
  complete: async () => ({ content: 'synthetic answer', promptTokens: 12, completionTokens: 8 }),
  ...(probe ? { probe } : {}),
});

/** Offers' assets in memory, each a new asset on the mock chain, stored for the term from its first publish. */
function memoryAssets(): OfferAssets {
  const ids = new Map<string, bigint>();
  return {
    contextGraphId: 'test-marketplace',
    async publish(name, quads) {
      if (failing.has(name)) throw Object.assign(new Error('no funds'), { code: 'NO_FUNDED_PUBLISHER_WALLET' });
      let kaId = ids.get(name);
      if (kaId === undefined) {
        ids.set(name, kaId = BigInt(ids.size + 1));
        const { epoch } = await chain.getEpochTimes();
        mock.__registerKC({ kaId, contextGraphId: 1n, merkleRootHex: ethers.ZeroHash, chunks: [], byteSize: 1_024n, startEpoch: BigInt(epoch), endEpoch: BigInt(epoch + TERM_EPOCHS), tokenAmount: 1n });
      }
      published.push({ name, withdrawn: quads.some((q) => q.predicate.endsWith('withdrawn') && q.object === '"true"') });
      return { kaId };
    },
    async recover() {},
  };
}

/** The sellers a test made: an action runs their offer job beside the test, which each stops before its folder goes. */
const made: Seller[] = [];

async function sellerWith(options: { offers?: OfferAssets; connector?: Connector } = {}): Promise<Seller> {
  const seller = new Seller({
    chain, dir, signer: SELLER.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300,
    services: [
      { model: MODEL, serviceId: A, pricePerUnit: PRICE, capacity: null, provenance: 'upstream-claimed', connector: options.connector ?? connector() },
      { model: `${MODEL}:other`, serviceId: OTHER, pricePerUnit: PRICE, capacity: null, provenance: 'upstream-claimed', connector: connector() },
    ],
    ...(options.offers ? { offers: options.offers } : {}),
  });
  made.push(seller);
  await seller.load();
  await seller.tick();
  return seller;
}

let subscriptionId: string;

/** A subscription of this epoch funding both services. */
async function subscribe(): Promise<void> {
  const { epoch } = await chain.getEpochTimes();
  await chain.approveServiceSubscriptionsWallet(10n ** 24n, { from: BUYER });
  subscriptionId = (await chain.fundFromWallet({
    epoch, sessionKey: SESSION.address, planDigest: ethers.ZeroHash,
    budgets: [A, OTHER].sort().map((serviceId) => ({ serviceId, serviceClass: SERVICE_CLASS_INFERENCE, value: 10n ** 6n, maxPricePerUnit: 100n })),
  }, { from: BUYER })).subscriptionId;
}

async function serveOne(seller: Seller, serviceId: string, nonce: number): Promise<string> {
  const { now } = await chain.getEpochTimes();
  const request: ServiceRequest = {
    subscriptionId, serviceId, seller: seller.gate.identityId, nonce: BigInt(nonce), pricePerUnit: PRICE,
    maxUnits: 1_000n, maxValueWei: 10_000n, issuedAt: now, expiry: now + 600,
  };
  const answer = await seller.serve({ request: requestToWire(request), signature: signServiceRequest(SESSION.privateKey, domain, request), body: BODY }, 'buyer-peer');
  return answer.ok ? 'ok' : `${answer.code}${answer.message ? `: ${answer.message}` : ''}`;
}

/** The services as a caller with the node-admin token reads them: with a backend's words of its last failure. */
const adminView = (seller: Seller) => sellerServicesView(seller, undefined, { nodeAdmin: true });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-actions-'));
  mock = new MockChainAdapter('mock:31337', SELLER.address);
  mock.setMockACKSigner(SELLER);
  await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  const real = chain.getEpochTimes.bind(chain);
  vi.spyOn(chain, 'getEpochTimes').mockImplementation(async (): Promise<EpochTimes> => {
    if (chainDown) throw new Error('the chain did not answer');
    const t = await real();
    return { ...t, now: t.startsAt + 3_600 };
  });
  domain = (await chain.getMarketplaceContracts()).requestDomain;
  probe = undefined;
  published = [];
  failing = new Set();
  chainDown = false;
  await subscribe();
});
afterEach(async () => {
  await Promise.all(made.splice(0).map((seller) => seller.stop()));
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

describe('pausing and resuming', () => {
  it('refuses new calls with a code buyers know, quotes as unavailable, and serves again once resumed', async () => {
    const assets = memoryAssets();
    const seller = await sellerWith({ offers: assets });
    expect(await serveOne(seller, A, 0)).toBe('ok');
    const paused = await offeringActionView(seller, A.toUpperCase().replace('0X', '0x'), 'pause');
    expect(paused).toMatchObject({ serviceId: A, paused: true });
    expect(await serveOne(seller, A, 1)).toBe('UnknownService: the seller has paused or withdrawn this service');
    const quote = await seller.quote({ services: [A, OTHER] });
    expect(quote.offers.map((o) => [o.serviceId, o.available])).toEqual([[A, false], [OTHER, true]]);
    // Kept on disk: a restart keeps it paused.
    expect(JSON.parse(await readFile(join(dir, 'seller-offering-states.json'), 'utf8'))).toEqual({ [A]: { paused: true } });
    const restarted = await sellerWith({ offers: assets });
    expect(restarted.offers!.states.of(A)).toEqual({ paused: true });
    expect((await offeringActionView(restarted, A, 'resume')).paused).toBe(false);
    expect(await serveOne(restarted, A, 2)).toBe('ok');
    expect(JSON.parse(await readFile(join(dir, 'seller-offering-states.json'), 'utf8'))).toEqual({});
  });

  it('keeps a paused offer listed, and extended as it nears its end', async () => {
    const seller = await sellerWith({ offers: memoryAssets() });
    await seller.offers!.run();
    await offeringActionView(seller, A, 'pause');
    await seller.offers!.run();
    expect(published.filter((p) => p.name === `offer-${A}`)).toEqual([{ name: `offer-${A}`, withdrawn: false }]);
    for (let i = 0; i < TERM_EPOCHS - 1; i++) mock.__advanceEpoch();
    const before = (await chain.getKnowledgeAssetUpdateContext(1n)).endEpoch;
    await seller.tick();
    await seller.offers!.run();
    expect((await chain.getKnowledgeAssetUpdateContext(1n)).endEpoch).toBeGreaterThan(before);
    expect(seller.offers!.listingOf(A, (await chain.getEpochTimes()).epoch)).toMatchObject({ listed: true, withdrawn: false });
  });
});

describe('withdrawing', () => {
  it("publishes the offer once more, withdrawn, keeps it so across a restart though the settings name it, and lists it again once resumed", async () => {
    const assets = memoryAssets();
    const seller = await sellerWith({ offers: assets });
    await seller.offers!.run();
    const withdrawn = await offeringActionView(seller, A, 'withdraw');
    expect(withdrawn.paused).toBe(true);
    // Published by the action's own run of the offer job, not a later tick's.
    const { epoch } = await chain.getEpochTimes();
    await vi.waitFor(() => {
      expect(published.filter((p) => p.name === `offer-${A}`).map((p) => p.withdrawn)).toEqual([false, true]);
      expect(seller.offers!.listingOf(A, epoch)).toMatchObject({ listed: false, withdrawn: true });
    }, { timeout: 10_000 });
    expect(await serveOne(seller, A, 0)).toMatch(/^UnknownService/);

    const restarted = await sellerWith({ offers: assets });
    expect(restarted.offers!.states.of(A)).toEqual({ withdrawn: true });
    await restarted.offers!.run();
    // Nothing more for it: the restart lists nothing again.
    expect(published.filter((p) => p.name === `offer-${A}`).map((p) => p.withdrawn)).toEqual([false, true]);
    // A pause on top of a withdrawal keeps both.
    await offeringActionView(restarted, A, 'pause');
    expect(restarted.offers!.states.of(A)).toEqual({ withdrawn: true, paused: true });
    await offeringActionView(restarted, A, 'resume');
    await vi.waitFor(() => {
      expect(published.filter((p) => p.name === `offer-${A}`).map((p) => p.withdrawn)).toEqual([false, true, false]);
      expect(restarted.offers!.listingOf(A, epoch)).toMatchObject({ listed: true, withdrawn: false });
    }, { timeout: 10_000 });
  });

  it('refuses to resume a withdrawn offer whose asset expired, and leaves it withdrawn', async () => {
    const seller = await sellerWith({ offers: memoryAssets() });
    await seller.offers!.run();
    await offeringActionView(seller, A, 'withdraw');
    const { epoch } = await chain.getEpochTimes();
    await vi.waitFor(() => expect(seller.offers!.listingOf(A, epoch)).toMatchObject({ listed: false, withdrawn: true }), { timeout: 10_000 });
    // Withdrawn, it is extended no more: past its last epoch, the asset is gone.
    const kaId = BigInt(seller.offers!.publishedOf(A)!.kaId);
    const end = (await chain.getKnowledgeAssetUpdateContext(kaId)).endEpoch;
    while ((await chain.getEpochTimes()).epoch <= Number(end)) mock.__advanceEpoch();
    await expect(offeringActionView(seller, A, 'resume')).rejects.toMatchObject({ code: 'OfferExpired', args: [A, String(end)] });
    expect(seller.offers!.states.of(A)).toEqual({ withdrawn: true });
    expect(await serveOne(seller, A, 0)).toMatch(/^UnknownService/);
    // A pause is no withdrawal: its offer is kept stored, and it resumes.
    await offeringActionView(seller, OTHER, 'pause');
    expect((await offeringActionView(seller, OTHER, 'resume')).paused).toBe(false);
  });

  it('keeps both of two actions taken at the same time', async () => {
    const seller = await sellerWith({ offers: memoryAssets() });
    await seller.offers!.run();
    await Promise.all([offeringActionView(seller, A, 'withdraw'), offeringActionView(seller, A, 'pause')]);
    expect(seller.offers!.states.of(A)).toEqual({ withdrawn: true, paused: true });
    await Promise.all([offeringActionView(seller, OTHER, 'pause'), offeringActionView(seller, OTHER, 'withdraw')]);
    expect(seller.offers!.states.of(OTHER)).toEqual({ paused: true, withdrawn: true });
    expect(JSON.parse(await readFile(join(dir, 'seller-offering-states.json'), 'utf8'))).toEqual({ [A]: { withdrawn: true, paused: true }, [OTHER]: { paused: true, withdrawn: true } });
    // Read back as a restart reads them; the offer job keeps A's offer withdrawn.
    const again = new OfferingStates(dir);
    await again.load();
    expect([again.withdrawn(A), again.serves(A), again.withdrawn(OTHER), again.serves(OTHER)]).toEqual([true, false, true, false]);
    await seller.offers!.run();
    const { epoch } = await chain.getEpochTimes();
    await vi.waitFor(() => expect(seller.offers!.listingOf(A, epoch)).toMatchObject({ listed: false, withdrawn: true }), { timeout: 10_000 });
  });
});

describe('an action the offering cannot be read after', () => {
  it('is kept, and answered by what it set, marked so, when the chain fails after it is saved; one the chain fails before saves nothing', async () => {
    const assets = memoryAssets();
    const seller = await sellerWith({ offers: assets });
    await seller.offers!.run();
    chainDown = true;
    try {
      // Kept, though the offering cannot be read after it: answered by what the action set, marked so a page reads it again.
      expect(await offeringActionView(seller, A, 'pause')).toEqual({ serviceId: A, action: 'pause', paused: true, withdrawn: false, detailUnavailable: true });
      expect(await offeringActionView(seller, OTHER, 'withdraw')).toEqual({ serviceId: OTHER, action: 'withdraw', paused: true, withdrawn: true, detailUnavailable: true });
      expect(JSON.parse(await readFile(join(dir, 'seller-offering-states.json'), 'utf8'))).toEqual({ [A]: { paused: true }, [OTHER]: { withdrawn: true } });
      // Resuming a withdrawn offer reads the chain before it keeps anything: refused, and nothing changed.
      await expect(offeringActionView(seller, OTHER, 'resume')).rejects.toThrow('the chain did not answer');
      expect(seller.offers!.states.of(OTHER)).toEqual({ withdrawn: true });
    } finally {
      chainDown = false;
    }
    // A restart keeps both, and the offering reads in full once the chain answers.
    const restarted = await sellerWith({ offers: assets });
    expect([restarted.offers!.states.of(A), restarted.offers!.states.of(OTHER)]).toEqual([{ paused: true }, { withdrawn: true }]);
    expect((await adminView(restarted)).services.find((s) => s.serviceId === A)).toMatchObject({ serviceId: A, paused: true });
  });
});

describe('publishing now', () => {
  it('tries an offering again at once when a run under way fails it after it was asked for, the others keeping their wait', async () => {
    const assets = memoryAssets();
    const tries = new Map<string, number>();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    // A's first publish is held until released, then fails.
    const holding: OfferAssets = {
      ...assets,
      async publish(name, quads) {
        const n = (tries.get(name) ?? 0) + 1;
        tries.set(name, n);
        if (name === `offer-${A}` && n === 1) {
          await held;
          throw Object.assign(new Error('no funds'), { code: 'NO_FUNDED_PUBLISHER_WALLET' });
        }
        return assets.publish(name, quads);
      },
    };
    failing = new Set([`offer-${OTHER}`]);
    const seller = await sellerWith({ offers: holding });
    // The tick's run is publishing A's offer when it is asked for now.
    await vi.waitFor(() => expect(tries.get(`offer-${A}`)).toBe(1), { timeout: 10_000 });
    seller.offers!.publishNow(A);
    release();
    const { epoch } = await chain.getEpochTimes();
    await vi.waitFor(() => expect(seller.offers!.listingOf(A, epoch)).toMatchObject({ listed: true }), { timeout: 10_000 });
    expect(tries.get(`offer-${A}`)).toBe(2);
    // OTHER failed in the tick's run too, and keeps its wait.
    expect(tries.get(`offer-${OTHER}`)).toBe(1);
    expect(seller.offers!.listingOf(OTHER, epoch)).toMatchObject({ listed: false, problem: 'no-trac', retryAt: expect.any(Number) });
  });

  it("publishes a withdrawal from the run under way when it comes before the run reaches that offering, though its offer listed again would fail", async () => {
    const assets = memoryAssets();
    // Once the race is on, every publish is kept as tried: A's waits until released, and OTHER's offer listed again fails.
    let race = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const tried: Array<{ name: string; withdrawn: boolean }> = [];
    const racing: OfferAssets = {
      ...assets,
      async publish(name, quads) {
        if (!race) return assets.publish(name, quads);
        const withdrawn = quads.some((q) => q.predicate.endsWith('withdrawn') && q.object === '"true"');
        tried.push({ name, withdrawn });
        if (name === `offer-${A}`) await held;
        if (name === `offer-${OTHER}` && !withdrawn) throw Object.assign(new Error('no funds'), { code: 'NO_FUNDED_PUBLISHER_WALLET' });
        return assets.publish(name, quads);
      },
    };
    const seller = await sellerWith({ offers: racing });
    await seller.offers!.run();
    // Both listed; near the end of their term, the next run extends each and publishes it again, A first.
    for (let i = 0; i < TERM_EPOCHS - 1; i++) mock.__advanceEpoch();
    const { epoch } = await chain.getEpochTimes();
    race = true;
    try {
      seller.offers!.poke();
      // The run is publishing A's offer when OTHER is withdrawn, so OTHER's turn in it is still to come.
      await vi.waitFor(() => expect(tried.map((t) => t.name)).toEqual([`offer-${A}`]), { timeout: 10_000 });
      await offeringActionView(seller, OTHER, 'withdraw');
    } finally {
      release();
    }
    // The run under way publishes OTHER's withdrawal, with no wait and no tick, and never tries its offer listed again.
    await vi.waitFor(() => expect(seller.offers!.listingOf(OTHER, epoch)).toMatchObject({ listed: false, withdrawn: true }), { timeout: 10_000 });
    expect(tried.filter((t) => t.name === `offer-${OTHER}`)).toEqual([{ name: `offer-${OTHER}`, withdrawn: true }]);
    expect(seller.offers!.listingOf(A, epoch)).toMatchObject({ listed: true, withdrawn: false });
  });

  it("drops one offering's retry wait and runs the job, and needs the job and a service the seller sells", async () => {
    failing = new Set([`offer-${A}`, `offer-${OTHER}`]);
    const seller = await sellerWith({ offers: memoryAssets() });
    await seller.offers!.run();
    const { epoch } = await chain.getEpochTimes();
    expect(seller.offers!.listingOf(A, epoch)).toMatchObject({ listed: false, problem: 'no-trac', retryAt: expect.any(Number) });
    // One offering's wait goes; the other's stays.
    seller.offers!.publishNow(A);
    expect(seller.offers!.listingOf(A, epoch).retryAt).toBe(0);
    expect(seller.offers!.listingOf(OTHER, epoch).retryAt).toBeGreaterThan(0);
    await seller.offers!.run();
    failing = new Set();
    await offeringActionView(seller, A, 'publish');
    // Listed by the action's own run of the offer job, not a later tick's.
    await vi.waitFor(() => expect(seller.offers!.listingOf(A, epoch)).toMatchObject({ listed: true }), { timeout: 10_000 });
    expect(seller.offers!.listingOf(OTHER, epoch)).toMatchObject({ listed: false, problem: 'no-trac' });
    // A node without a Marketplace graph publishes no offers to act on.
    const bare = await sellerWith();
    for (const action of ['publish', 'pause', 'withdraw', 'resume'] as const) {
      await expect(offeringActionView(bare, A, action)).rejects.toMatchObject({ code: 'NotPublishing', args: [A] });
    }
    expect(await serveOne(bare, A, 0)).toBe('ok');
    expect((await bare.quote({ services: [A] })).offers[0]!.available).toBe(true);
    await expect(offeringActionView(bare, `0x${'99'.repeat(32)}`, 'pause')).rejects.toMatchObject({ code: 'ServiceNotFound' });
    await expect(checkBackendView(bare, `0x${'99'.repeat(32)}`)).rejects.toMatchObject({ code: 'ServiceNotFound' });
  });
});

describe('checking a backend', () => {
  it('keeps what the check found as its state, with the backend\'s words when it fails', async () => {
    let answers = true;
    probe = async () => { if (!answers) throw new UpstreamError('the backend answered 401: invalid key', 401); };
    const seller = await sellerWith({ offers: memoryAssets() });
    const before = Math.floor(Date.now() / 1_000);
    expect(await checkBackendView(seller, A)).toEqual({ serviceId: A, state: 'up', checkedAt: expect.any(Number), lastAnsweredAt: expect.any(Number) });
    answers = false;
    const down = await checkBackendView(seller, A);
    expect(down).toMatchObject({ state: 'down', problem: 'the backend answered 401: invalid key' });
    expect(down.lastAnsweredAt).toBeGreaterThanOrEqual(before);
    expect((await adminView(seller)).services[0]!.backend).toMatchObject({ state: 'down', problem: 'the backend answered 401: invalid key' });
    // The actions take the node-admin token, so their answer carries the backend's words too.
    expect(((await offeringActionView(seller, A, 'publish')) as OfferingDetail).backend).toMatchObject({ state: 'down', problem: 'the backend answered 401: invalid key' });
    answers = true;
    expect(await checkBackendView(seller, A)).not.toHaveProperty('problem');
  });

  it('leaves the state of a backend it cannot check without a call', async () => {
    const seller = await sellerWith();
    expect(await checkBackendView(seller, A)).toEqual({ serviceId: A, state: 'up', checkedAt: expect.any(Number), lastAnsweredAt: null });
  });

  it("keeps why a buyer's call failed, until one answers", async () => {
    let fail = true;
    const backend = new ServiceBackend({
      kind: 'openai',
      complete: async () => { if (fail) throw new UpstreamError('the backend answered 503', 503); return { content: 'ok', promptTokens: 1, completionTokens: 1 }; },
    }, { model: MODEL, takesTools: false, timeoutMs: 1_000 });
    await expect(backend.complete({ messages: [], maxTokens: 1 })).rejects.toThrow('503');
    expect(backend.problem).toBe('the backend answered 503');
    fail = false;
    await backend.complete({ messages: [], maxTokens: 1 });
    expect(backend.problem).toBeUndefined();
    expect(backend.state).toBe('up');
  });

  it("shows the backend's words of a buyer's failed call to the node-admin token alone, as they may quote what the buyer sent", async () => {
    const echoes: Connector = {
      ...connector(),
      complete: async (call) => {
        throw new UpstreamError(`the backend answered 400: invalid argument: ${call.messages.flatMap((m) => (m.role === 'user' ? [m.content] : [])).join(' ')}`, 400);
      },
    };
    const seller = await sellerWith({ connector: echoes });
    expect(await serveOne(seller, A, 0)).not.toBe('ok');
    for (const read of [await sellerServicesView(seller), await sellerServicesView(seller, undefined, { nodeAdmin: false })]) {
      expect(read.services[0]!.backend).toEqual({ state: 'down', host: 'gpu-1.example', checkedAt: expect.any(Number), lastAnsweredAt: null });
      expect(JSON.stringify(read)).not.toContain('synthetic question');
    }
    expect((await adminView(seller)).services[0]!.backend).toMatchObject({ state: 'down', problem: 'the backend answered 400: invalid argument: synthetic question' });
  });

  it("asks the backend's model list, with the key it calls with, and fails in the backend's words", async () => {
    process.env.TEST_SELLER_ACTIONS_KEY = 'synthetic-backend-key-0123';
    const fetch = vi.fn(async (_url: string | URL, _init?: RequestInit) => new Response('{"data":[]}', { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const backend = connectorOf({ kind: 'openai', baseUrl: 'https://gpu-1.example/v1/', model: 'model', apiKeyEnv: 'TEST_SELLER_ACTIONS_KEY', timeoutMs: 30_000 });
    await backend.probe!();
    expect(fetch).toHaveBeenCalledWith('https://gpu-1.example/v1/models', expect.objectContaining({ headers: { authorization: 'Bearer synthetic-backend-key-0123' } }));
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: 'invalid key synthetic-backend-key-0123' } }), { status: 401 }));
    await expect(backend.probe!()).rejects.toMatchObject({ status: 401, message: 'the backend answered 401: invalid key [redacted]' });
    fetch.mockResolvedValueOnce(new Response('not json', { status: 500 }));
    await expect(backend.probe!()).rejects.toMatchObject({ status: 500, message: 'the backend answered 500' });
    fetch.mockRejectedValueOnce(new TypeError('fetch failed'));
    await expect(backend.probe!()).rejects.toMatchObject({ message: 'the backend did not answer: fetch failed' });
    fetch.mockRejectedValueOnce('down');
    await expect(backend.probe!()).rejects.toMatchObject({ message: 'the backend did not answer: down' });
    delete process.env.TEST_SELLER_ACTIONS_KEY;
    await expect(backend.probe!()).rejects.toMatchObject({ message: 'TEST_SELLER_ACTIONS_KEY is not set' });
    // A transport error that quotes the key gives it no further.
    process.env.TEST_SELLER_ACTIONS_KEY = '  synthetic-backend-key-0123\n';
    fetch.mockRejectedValueOnce(new TypeError('the header value synthetic-backend-key-0123 was refused'));
    await expect(backend.probe!()).rejects.toMatchObject({ message: 'the backend did not answer: the header value [redacted] was refused' });
    // Sent trimmed, as a header value is.
    await backend.probe!();
    expect(fetch).toHaveBeenLastCalledWith('https://gpu-1.example/v1/models', expect.objectContaining({ headers: { authorization: 'Bearer synthetic-backend-key-0123' } }));
    delete process.env.TEST_SELLER_ACTIONS_KEY;
    // Without a key, no authorization; a short wait at most.
    const local = connectorOf({ kind: 'llamacpp', baseUrl: 'http://127.0.0.1:8080/v1', model: 'model' });
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await local.probe!();
    expect(fetch).toHaveBeenLastCalledWith('http://127.0.0.1:8080/v1/models', expect.objectContaining({ headers: {} }));
    expect(timeout).toHaveBeenLastCalledWith(PROBE_TIMEOUT_MS);
  });
});

describe("a backend URL's user and password, path and query", () => {
  it('are taken out of what a check or a call found', async () => {
    // fetch refuses a URL with a user and password before it sends anything, in words that quote the URL.
    const url = 'https://usr-x1:pwd-x2@gpu-1.example/v1';
    const seller = await sellerWith({ connector: connectorOf({ kind: 'openai', baseUrl: url, model: 'model' }) });
    const check = await checkBackendView(seller, A);
    expect(check).toMatchObject({ state: 'down', problem: expect.stringMatching(/credentials: https:\/\/\[redacted\]@gpu-1\.example$/) });
    const backend = new ServiceBackend(connectorOf({ kind: 'openai', baseUrl: url, model: 'model' }), { model: MODEL, takesTools: false, timeoutMs: 1_000 });
    await expect(backend.complete({ messages: [], maxTokens: 1 })).rejects.toThrow(/credentials: https:\/\/\[redacted\]@gpu-1\.example$/);
    const shown = [JSON.stringify(check), backend.problem, JSON.stringify(await adminView(seller))].join(' ');
    expect(shown).not.toMatch(/usr-x1|pwd-x2/);
  });

  it('are taken out as written, with a space, a tab or an escape that is not valid in them, which fetch quotes as written', async () => {
    const urls = [
      'https://usr x1:pwd x2@gpu-1.example/v1', 'https://usr-x1:pwd\tx2@gpu-1.example/v1', 'https://usr:p@ss wd@gpu-1.example/v1', 'https://usr:pwd%zz@gpu-1.example/v1',
      'https://usr-x1:pwd-x2@gpu-1.example/path-x3?key=query-x4', 'https://usr:pwd@gpu-1.example/pa th-x5?key=que ry-x6',
    ];
    for (const url of urls) {
      const seller = await sellerWith({ connector: connectorOf({ kind: 'openai', baseUrl: url, model: 'model' }) });
      const check = await checkBackendView(seller, A);
      expect(check).toMatchObject({ state: 'down', problem: expect.stringMatching(/credentials: https:\/\/\[redacted\]@gpu-1\.example$/) });
      const backend = new ServiceBackend(connectorOf({ kind: 'openai', baseUrl: url, model: 'model' }), { model: MODEL, takesTools: false, timeoutMs: 1_000 });
      await expect(backend.complete({ messages: [], maxTokens: 1 })).rejects.toThrow(/credentials: https:\/\/\[redacted\]@gpu-1\.example$/);
      const shown = [JSON.stringify(check), backend.problem, JSON.stringify(await adminView(seller))].join(' ');
      expect(shown).not.toMatch(/usr|pwd|ss wd|x3|x4|x5|x6/);
    }
  });

  it('are cut from a URL that the transport or the backend quotes in its own form, on a check and on a call', async () => {
    const url = 'https://gpu-1.example/path-x3?key=query-x4';
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('connect failed to https://gpu-1.example:443/path-x3?key=query-x4'); }));
    const seller = await sellerWith({ connector: connectorOf({ kind: 'openai', baseUrl: url, model: 'model' }) });
    const check = await checkBackendView(seller, A);
    expect(check).toMatchObject({ state: 'down', problem: 'the backend did not answer: connect failed to https://gpu-1.example:443' });
    const backend = new ServiceBackend(connectorOf({ kind: 'openai', baseUrl: url, model: 'model' }), { model: MODEL, takesTools: false, timeoutMs: 1_000 });
    await expect(backend.complete({ messages: [], maxTokens: 1 })).rejects.toThrow('the backend did not answer: connect failed to https://gpu-1.example:443');
    // A backend's refusal that quotes the URL it was sent.
    const refusal = JSON.stringify({ error: { message: `no route for ${url}/chat/completions` } });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(refusal, { status: 404, headers: { 'content-type': 'application/json' } })));
    const refused = await checkBackendView(seller, A);
    expect(refused).toMatchObject({ state: 'down', problem: 'the backend answered 404: no route for https://gpu-1.example' });
    await expect(backend.complete({ messages: [], maxTokens: 1 })).rejects.toThrow('the backend answered 404: no route for https://gpu-1.example');
    const shown = [JSON.stringify(check), JSON.stringify(refused), backend.problem, JSON.stringify(await adminView(seller))].join(' ');
    expect(shown).not.toMatch(/path-x3|query-x4/);
  });
});

describe('a backend key that no header can carry', () => {
  it('is never sent, and never shown in what a check or a call found', async () => {
    process.env.TEST_SELLER_ACTIONS_KEY = 'synthetic\nkey-0123';
    // fetch refuses such a header in words that quote it.
    const fetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      new Headers(init?.headers);
      return new Response('{"data":[]}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetch);
    const backend = connectorOf({ kind: 'openai', baseUrl: 'https://gpu-1.example/v1', model: 'model', apiKeyEnv: 'TEST_SELLER_ACTIONS_KEY' });
    const seller = await sellerWith({ connector: backend });
    const refused = 'TEST_SELLER_ACTIONS_KEY holds a key that cannot be sent as a header';
    expect(await checkBackendView(seller, A)).toMatchObject({ state: 'down', problem: refused });
    await expect(backend.complete({ messages: [{ role: 'user', content: 'synthetic question' }], maxTokens: 1 })).rejects.toMatchObject({ message: refused });
    expect(fetch).not.toHaveBeenCalled();
    const read = JSON.stringify(await adminView(seller));
    expect(read).toContain(refused);
    expect(read).not.toMatch(/synthetic\\n|key-0123/);
    delete process.env.TEST_SELLER_ACTIONS_KEY;
  });

  it('from the key file, or given for one call, is never sent either', async () => {
    const fetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      new Headers(init?.headers);
      return new Response('{"data":[]}', { status: 200 });
    });
    vi.stubGlobal('fetch', fetch);
    const keyFile = join(dir, 'backend.key');
    await writeFile(keyFile, 'synthetic\rkey-4567\n');
    const fromFile = connectorOf({ kind: 'openai', baseUrl: 'https://gpu-1.example/v1', model: 'model', apiKeyFile: keyFile });
    const seller = await sellerWith({ connector: fromFile });
    expect(await checkBackendView(seller, A)).toMatchObject({ state: 'down', problem: "the backend's key file holds a key that cannot be sent as a header" });
    expect(JSON.stringify(await sellerServicesView(seller))).not.toContain('key-4567');
    const given = connectorOf({ kind: 'openai', baseUrl: 'https://gpu-1.example/v1', model: 'model' }, { apiKey: 'synthetic\u0000key-4567' });
    await expect(given.complete({ messages: [{ role: 'user', content: 'synthetic question' }], maxTokens: 1 })).rejects.toMatchObject({ message: "the backend's key cannot be sent as a header" });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('the offering states file', () => {
  it('reads back what was kept, moves aside one that is not states, and fails a load it cannot read', async () => {
    const logs: string[] = [];
    const states = new OfferingStates(dir, (m) => logs.push(m));
    await states.load();
    expect(states.serves(A)).toBe(true);
    await states.set(A, { paused: true });
    await states.set(OTHER, { withdrawn: true });
    const again = new OfferingStates(dir);
    await again.load();
    expect([again.serves(A), again.withdrawn(A), again.serves(OTHER), again.withdrawn(OTHER)]).toEqual([false, false, false, true]);
    for (const text of ['', '[]', '{"x":1}', `{"${A}":{"paused":false}}`, `{"${A}":{"muted":true}}`]) {
      await writeFile(states.file, text);
      const bad = new OfferingStates(dir, (m) => logs.push(m));
      await bad.load();
      expect(bad.serves(A)).toBe(true);
    }
    expect(logs).toHaveLength(5);
    expect((await readdir(dir)).filter((f) => f.includes('.bad-'))).toHaveLength(5);
    await rm(states.file, { force: true });
    await mkdir(states.file);
    await expect(new OfferingStates(dir).load()).rejects.toMatchObject({ code: 'EISDIR' });
  });
});
