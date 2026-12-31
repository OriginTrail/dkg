// SPDX-License-Identifier: Apache-2.0
/**
 * Adding a service (service-setup.ts): the setups it takes, a model alone for
 * now; one test call to the backend, with a key pasted for it alone; the
 * settings entry a service makes, listed from an epoch on, naming the file its
 * key is kept in; the first service starting selling; a service saved but not
 * served yet; the backend's key from a file; and a service listed from an
 * epoch on, whose offer the offer job first publishes in that epoch, from the
 * settings through to the job.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter, marketplaceChainOf, type EpochTimes, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import {
  MAX_BACKEND_TIMEOUT_MS,
  PlanError,
  Seller,
  TERM_EPOCHS,
  TEST_CALL_PROMPT,
  connectorOf,
  parseAddService,
  parseServiceSetup,
  parseTestCall,
  resolveSellerConfig,
  serviceEntryOf,
  serviceIdOf,
  testServiceCall,
  waitingServiceView,
  waitingServicesOf,
  withAddedService,
  type MarketplaceConfig,
  type OfferAssets,
  type ServiceSetup,
} from '../src/index.js';

const SELLER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const MODEL = 'urn:test:model:added';
const KEY = ['synthetic', 'pasted', 'value', '42'].join('-');
const setup = (over: Partial<ServiceSetup['config']> = {}, backendKey?: string): ServiceSetup => ({
  kind: 'model',
  config: { model: MODEL, pricePerUnit: '10', backend: { kind: 'openai', baseUrl: 'https://gpu-1.example/v1', model: 'backend-model' }, ...over },
  ...(backendKey ? { backendKey } : {}),
});

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'marketplace-add-service-')); });
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

describe('the setups', () => {
  it('take a model service, and refuse any other kind for now', () => {
    expect(parseServiceSetup({ ...setup({ capacity: 2, provenance: 'weights-pinned', tools: false }), backendKey: `  ${KEY}  ` })).toEqual({
      ...setup({ capacity: 2, provenance: 'weights-pinned', tools: false }), backendKey: KEY,
    });
    expect(parseServiceSetup(setup({ backend: { kind: 'llamacpp', baseUrl: 'http://127.0.0.1:8080/v1', model: 'm', timeoutMs: 5_000 } })).config.backend.timeoutMs).toBe(5_000);
    for (const raw of [
      null, { kind: 'catalog-query', config: {} }, { kind: 'model' }, { kind: 'model', config: { model: MODEL } },
      { kind: 'model', config: { model: ' ', pricePerUnit: '1', backend: {} } },
      { kind: 'model', config: { model: MODEL, pricePerUnit: 10, backend: {} } },
      { kind: 'model', config: { model: MODEL, pricePerUnit: '10', backend: { kind: 'vllm' } } },
      { kind: 'model', config: { model: MODEL, pricePerUnit: '10', backend: { kind: 'openai', baseUrl: 1, model: 'm' } } },
      { ...setup(), backendKey: ' ' }, { ...setup(), backendKey: 'k'.repeat(4_097) },
    ]) {
      expect(() => parseServiceSetup(raw)).toThrow(PlanError);
    }
    // A key no header can carry, refused without quoting it.
    for (const backendKey of ['synthetic\nkey-0123', 'synthetic\u0000key-0123', 'synthetic key-0123', 'synth\u00e9tic-key-0123']) {
      expect(() => parseServiceSetup({ ...setup(), backendKey })).toThrow(/^setup\.backendKey must be the backend's key, in visible ASCII as a header carries it$/);
    }
  });

  it('refuse a provenance an offer cannot carry, as the settings check does, and take both it can', () => {
    for (const provenance of ['upstream-clamed', 'self-reported', 7]) {
      expect(() => parseServiceSetup(setup({ provenance: provenance as never }))).toThrow(/^setup\.config\.provenance must be weights-pinned or upstream-claimed$/);
    }
    expect(parseServiceSetup(setup({ provenance: 'upstream-claimed' })).config.provenance).toBe('upstream-claimed');
    const block = (provenance: unknown): MarketplaceConfig => ({ seller: { enabled: true, services: [{ ...serviceEntryOf(setup(), 9), provenance } as never] } });
    for (const provenance of ['upstream-clamed', 'self-reported', 7]) {
      expect(() => resolveSellerConfig(block(provenance))).toThrow('marketplace.seller.services[0].provenance must be weights-pinned or upstream-claimed');
    }
    for (const provenance of ['weights-pinned', 'upstream-claimed']) expect(resolveSellerConfig(block(provenance))!.services[0]!.provenance).toBe(provenance);
  });

  it("take a test call's question, and default new listings to the running epoch", () => {
    expect(parseTestCall({ setup: setup() })).toEqual({ setup: setup(), prompt: TEST_CALL_PROMPT });
    expect(parseTestCall({ setup: setup(), inputs: 'What is a knowledge graph?' }).prompt).toBe('What is a knowledge graph?');
    for (const body of [null, { setup: setup(), inputs: '' }, { setup: setup(), inputs: 'x'.repeat(2_001) }, { setup: setup(), inputs: 7 }]) {
      expect(() => parseTestCall(body)).toThrow(PlanError);
    }
    expect(parseAddService({ setup: setup(), fromEpoch: 8 }, 7)).toEqual({ setup: setup(), fromEpoch: 8 });
    expect(parseAddService({ setup: setup() }, 7).fromEpoch).toBe(7);
    expect(parseAddService({ setup: setup(), fromEpoch: 7 }, 7).fromEpoch).toBe(7);
    for (const body of [null, { setup: setup(), fromEpoch: null }, { setup: setup(), fromEpoch: 7.5 }, { setup: setup(), fromEpoch: 6 }, { setup: setup(), fromEpoch: '8' }]) {
      expect(() => parseAddService(body, 7)).toThrow(PlanError);
    }
  });
});

describe('a test call', () => {
  it('asks the backend once, with the key pasted for it, and answers what came back, cut short', async () => {
    const fetch = vi.fn(async (_url: string | URL, _init?: RequestInit) => new Response(JSON.stringify({
      choices: [{ message: { content: 'A'.repeat(600) } }], usage: { prompt_tokens: 9, completion_tokens: 40 },
    }), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const result = await testServiceCall(setup({}, KEY), 'What is a knowledge graph?');
    expect(result).toMatchObject({ ok: true, size: { tokens: 40 } });
    expect(result.sample).toHaveLength(400);
    expect(result.sample.endsWith('…')).toBe(true);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://gpu-1.example/v1/chat/completions');
    expect(init!.headers).toMatchObject({ authorization: `Bearer ${KEY}` });
    expect(JSON.parse(init!.body as string)).toMatchObject({ model: 'backend-model', messages: [{ role: 'user', content: 'What is a knowledge graph?' }], max_tokens: 64 });

    fetch.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] } }], usage: { prompt_tokens: 1, completion_tokens: 2 } }), { status: 200 }));
    expect((await testServiceCall(setup(), TEST_CALL_PROMPT)).sample).toContain('"name":"f"');
  });

  it("answers a backend that fails in its own words, never the key, and a setup the node could not serve", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { message: `bad key ${KEY}` } }), { status: 401 })));
    expect(await testServiceCall(setup({}, KEY), TEST_CALL_PROMPT)).toEqual(expect.objectContaining({ ok: false, sample: '', size: {}, problem: 'the backend answered 401: bad key [redacted]' }));
    // llama.cpp is served on loopback alone: nothing is called.
    expect(await testServiceCall(setup({ backend: { kind: 'llamacpp', baseUrl: 'http://gpu-2.example/v1', model: 'm' } }), TEST_CALL_PROMPT))
      .toMatchObject({ ok: false, latencyMs: 0, problem: expect.stringMatching(/loopback/) });
    await expect(testServiceCall(setup({ backend: { kind: 'openai', baseUrl: 'https://gpu-1.example/v1', model: 'm', timeoutMs: MAX_BACKEND_TIMEOUT_MS + 1 } }), TEST_CALL_PROMPT))
      .rejects.toBeInstanceOf(PlanError);
    vi.stubGlobal('fetch', vi.fn(async () => { throw 'down'; }));
    expect((await testServiceCall(setup(), TEST_CALL_PROMPT)).problem).toBe('the backend did not answer: down');
  });

  it("takes a backend address's user, password, path and query out of what it answers, a space in them too", async () => {
    // fetch refuses an address with a user and password before it sends anything, in words that quote the address as written.
    for (const baseUrl of ['https://usr-x1:pwd-x2@gpu-1.example/v1', 'https://usr x1:pwd x2@gpu-1.example/v1', 'https://usr-x1:pwd-x2@gpu-1.example/path-x3?key=query-x4']) {
      const result = await testServiceCall(setup({ backend: { kind: 'openai', baseUrl, model: 'm' } }), TEST_CALL_PROMPT);
      expect(result).toEqual(expect.objectContaining({ ok: false, sample: '', size: {}, problem: expect.stringMatching(/credentials: https:\/\/\[redacted\]@gpu-1\.example$/) }));
      expect(JSON.stringify(result)).not.toMatch(/usr|pwd|x3|x4/);
    }
  });
});

describe('the settings a service makes', () => {
  it('lists it from its epoch, names the file its key is kept in, and starts selling with the first service', () => {
    const entry = serviceEntryOf(setup({ capacity: 2 }, KEY), 9, '/keys/service.key');
    expect(entry).toEqual({ model: MODEL, pricePerUnit: '10', capacity: 2, listFromEpoch: 9, backend: { kind: 'openai', baseUrl: 'https://gpu-1.example/v1', model: 'backend-model', apiKeyFile: '/keys/service.key' } });
    expect(JSON.stringify(entry)).not.toContain(KEY);
    expect(withAddedService(undefined, entry)).toEqual({ seller: { enabled: true, services: [entry] } });
    const second = serviceEntryOf(setup({ model: `${MODEL}:second` }), 9);
    expect(withAddedService({ enabled: true, seller: { enabled: false, services: [entry] } }, second)).toEqual({ enabled: true, seller: { enabled: false, services: [entry, second] } });
    expect(withAddedService({ seller: { calls: [{}] } as never }, second).seller).not.toHaveProperty('enabled');
  });

  it('answers a service saved but not served yet as it will be, and lists those the running settings lack', () => {
    const entry = serviceEntryOf(setup({ capacity: 2, backend: { kind: 'llamacpp', baseUrl: 'http://127.0.0.1:8080/v1', model: 'm', timeoutMs: 30_000 } }), 9);
    expect(waitingServiceView(entry, 1_000)).toEqual({
      serviceId: serviceIdOf(MODEL), kind: 'model', name: 'added', target: MODEL, unit: 'token', listing: null, paused: false,
      backend: { state: 'up', host: '127.0.0.1:8080', checkedAt: 1_000, lastAnsweredAt: null },
      tools: false, provenance: 'weights-pinned', capacity: 2, timeoutMs: 30_000,
      price: '10', priceTrac: ethers.formatEther(10n), nextPrice: '10', nextPriceTrac: ethers.formatEther(10n), standing: true,
      others: null, demand: { calls: 0, buyers: 0 }, offer: null, waitsForRestart: true,
    });
    const openai = waitingServiceView(serviceEntryOf(setup({ model: 'urn:test:' }), 9), 1);
    expect(openai).toMatchObject({ name: 'urn:test:', tools: true, provenance: 'upstream-claimed', capacity: null, timeoutMs: 60_000 });
    expect(waitingServiceView({ ...entry, backend: { ...entry.backend, baseUrl: 'not a url' } }, 1).backend.host).toBe('');
    const running = { seller: { services: [entry] } };
    const second = serviceEntryOf(setup({ model: `${MODEL}:second` }), 9);
    expect(waitingServicesOf(running, { seller: { services: [entry, second, { nope: true }] } }, 1).map((s) => s.target)).toEqual([`${MODEL}:second`]);
    expect(waitingServicesOf(undefined, 'not a block', 1)).toEqual([]);
  });
});

describe("the backend's key", () => {
  it('comes from the file the settings name, read at each call, and is refused without one', async () => {
    const file = join(dir, 'backend.key');
    await writeFile(file, `${KEY}\n`, { mode: 0o600 });
    const fetch = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const backend = connectorOf({ kind: 'openai', baseUrl: 'https://gpu-1.example/v1', model: 'm', apiKeyFile: file });
    await backend.complete({ messages: [{ role: 'user', content: 'synthetic question' }], maxTokens: 4 });
    expect((fetch.mock.calls[0] as unknown as [string, RequestInit])[1].headers).toMatchObject({ authorization: `Bearer ${KEY}` });
    // The check of the backend sends the same key as its calls.
    await backend.probe!();
    expect((fetch.mock.calls[1] as unknown as [string, RequestInit])[1].headers).toEqual({ authorization: `Bearer ${KEY}` });
    await writeFile(file, '\n');
    await expect(backend.complete({ messages: [], maxTokens: 1 })).rejects.toThrow("the backend's key file cannot be read");
    await rm(file);
    await expect(backend.complete({ messages: [], maxTokens: 1 })).rejects.toThrow("the backend's key file cannot be read");
  });

  it('is named by the settings in one way only', () => {
    const block = (backend: Record<string, unknown>, more: Record<string, unknown> = {}): MarketplaceConfig => ({
      seller: { enabled: true, services: [{ model: MODEL, pricePerUnit: '10', ...more, backend: { kind: 'openai' as const, baseUrl: 'https://gpu-1.example/v1', model: 'm', ...backend } }] },
    });
    expect(resolveSellerConfig(block({ apiKeyFile: '/keys/a.key' }))!.services[0]!.backend.apiKeyFile).toBe('/keys/a.key');
    expect(() => resolveSellerConfig(block({ apiKeyFile: '/keys/a.key', apiKeyEnv: 'A_KEY' }))).toThrow(/apiKeyFile/);
    expect(() => resolveSellerConfig(block({ apiKeyFile: '' }))).toThrow(/apiKeyFile/);
    expect(resolveSellerConfig(block({}, { listFromEpoch: 9 }))!.services[0]!.listFromEpoch).toBe(9);
    expect(() => resolveSellerConfig(block({}, { listFromEpoch: 0 }))).toThrow(/listFromEpoch/);
  });
});

describe('a service listed from an epoch on', () => {
  it('has its offer first published in that epoch, from the settings through the seller to its offer job', async () => {
    const mock = new MockChainAdapter('mock:31337', SELLER.address);
    mock.setMockACKSigner(SELLER);
    await mock.ensureProfile();
    const chain: MarketplaceChainAdapter = marketplaceChainOf(mock)!;
    const real = chain.getEpochTimes.bind(chain);
    vi.spyOn(chain, 'getEpochTimes').mockImplementation(async (): Promise<EpochTimes> => ({ ...(await real()), now: (await real()).startsAt + 3_600 }));
    const { epoch } = await chain.getEpochTimes();
    const published: string[] = [];
    let kaId = 0n;
    const assets: OfferAssets = {
      contextGraphId: 'test-marketplace',
      async publish(name) {
        published.push(name);
        kaId += 1n;
        const now = (await chain.getEpochTimes()).epoch;
        mock.__registerKC({ kaId, contextGraphId: 1n, merkleRootHex: ethers.ZeroHash, chunks: [], byteSize: 1_024n, startEpoch: BigInt(now), endEpoch: BigInt(now + TERM_EPOCHS), tokenAmount: 1n });
        return { kaId };
      },
      async recover() {},
    };
    // As the daemon makes the seller's services from the settings: each resolved one, with its connector.
    const resolved = resolveSellerConfig({
      seller: {
        enabled: true,
        services: [
          { model: MODEL, pricePerUnit: '10', listFromEpoch: epoch + 1, provenance: 'upstream-claimed', backend: { kind: 'openai', baseUrl: 'https://gpu-1.example/v1', model: 'm' } },
          { model: `${MODEL}:now`, pricePerUnit: '10', provenance: 'weights-pinned', backend: { kind: 'openai', baseUrl: 'https://gpu-1.example/v1', model: 'm' } },
        ],
      },
    })!;
    const sellerOf = () => new Seller({
      chain, dir, signer: SELLER.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300, offers: assets,
      services: resolved.services.map((s) => ({ ...s, connector: connectorOf(s.backend) })),
    });
    const seller = sellerOf();
    await seller.load();
    await seller.tick();
    await seller.offers!.run();
    expect(published).toEqual([`offer-${serviceIdOf(`${MODEL}:now`)}`]);
    expect(seller.offers!.listingOf(serviceIdOf(MODEL), epoch)).toEqual({ listed: false });
    mock.__advanceEpoch();
    await seller.tick();
    await seller.offers!.run();
    expect(published).toEqual([`offer-${serviceIdOf(`${MODEL}:now`)}`, `offer-${serviceIdOf(MODEL)}`]);
    // Its offer and the other, one of each provenance, are read back as the seller loads them again.
    const again = sellerOf();
    await again.load();
    for (const model of [MODEL, `${MODEL}:now`]) expect(again.offers!.listingOf(serviceIdOf(model), epoch + 1)).toMatchObject({ listed: true });
  });
});
