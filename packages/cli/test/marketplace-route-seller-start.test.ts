// SPDX-License-Identifier: Apache-2.0
/**
 * The daemon's seller at boot (`startMarketplaceSeller`): a backend time limit
 * that is not a whole number of milliseconds, or longer than buyers wait for an
 * answer, leaves selling off; seller files it cannot read leave selling off,
 * logged, and the boot goes on; a saved query in its settings is sold, pinned
 * from the catalog, and an approved operation through the node's Graph
 * Computer; and each `serve` reaches the seller with the peer that sent it.
 */
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { MockChainAdapter, marketplaceChainOf } from '@origintrail-official/dkg-chain';
import { buildQueryCatalogWrite, encodeQueryCatalogBindings } from '@origintrail-official/dkg-core';
import { MAX_BACKEND_TIMEOUT_MS, Seller, catalogQueryServiceIdOf, decodeMessage, encodeMessage } from '@origintrail-official/dkg-marketplace';
import { startMarketplace } from '../src/daemon/marketplace-buyer.js';
import { startMarketplaceSeller } from '../src/daemon/marketplace-seller.js';

const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const service = (backend: Record<string, unknown> = {}) => ({
  model: 'urn:test:model:seller-start', pricePerUnit: '10',
  backend: { kind: 'openai', baseUrl: 'http://127.0.0.1:9/v1', model: 'synthetic', ...backend },
});

type Large = { handler(payload: Uint8Array, peerId: string): Promise<Uint8Array>; grants(peerId: string, abort: (reason: Error) => void): { maxBytes: number } };
type Handlers = { quote(payload: Uint8Array, peerId: string): Promise<Uint8Array>; serve(payload: Uint8Array, peerId: string): Promise<Uint8Array> };

let dir: string;
let agent: Record<string, unknown>;
let handlers: Handlers | undefined;
let large: Large | undefined;
let log: ReturnType<typeof vi.fn>;

const start = (services: unknown[] = [service()]) => startMarketplaceSeller({
  config: { marketplace: { seller: { enabled: true, services } } },
  agent: agent as unknown as DKGAgent,
  signer: SIGNER.address,
  wallets: [SIGNER.address],
  dataDir: dir,
  log,
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-route-seller-start-'));
  const chain = marketplaceChainOf(new MockChainAdapter('mock:31337', SIGNER.address))!;
  handlers = undefined;
  agent = {
    peerId: 'node-peer',
    marketplaceChain: () => chain,
    registerMarketplaceHandlers: (registered: Handlers, _limits: unknown, forLarge?: Large) => {
      handlers = registered;
      large = forLarge;
      return () => undefined;
    },
  };
  log = vi.fn();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("the daemon's seller at boot", () => {
  it('leaves selling off, logged, for a backend time limit that is not a whole number of milliseconds, or past what buyers wait', async () => {
    expect(MAX_BACKEND_TIMEOUT_MS).toBe(110_000);
    for (const timeoutMs of [0, -1, 1.5, '60000', MAX_BACKEND_TIMEOUT_MS + 1]) expect(await start([service({ timeoutMs })])).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(5);
    expect(log).toHaveBeenLastCalledWith(expect.stringMatching(/backend\.timeoutMs must be a whole number of milliseconds, from 1 to 110000: selling stays off$/));
    expect(handlers).toBeUndefined();
    // The longest it takes sells.
    const runtime = await start([service({ timeoutMs: MAX_BACKEND_TIMEOUT_MS })]);
    expect(runtime).toBeDefined();
    await runtime!.stop();
  });

  it('leaves selling off, logged, when its files cannot be read, and the boot goes on', async () => {
    // The prices file is a directory: the seller cannot read it.
    await mkdir(join(dir, 'marketplace', 'seller-prices.json'), { recursive: true });
    expect(await start()).toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[marketplace\] the seller's files under .+ could not be read \(.*EISDIR.*\): selling stays off$/));
    expect(handlers).toBeUndefined();
    // Through the boot's start-up: buying starts, selling stays off, and nothing is thrown.
    const parts = await startMarketplace({
      config: { marketplace: { enabled: true, tickSeconds: 3_600, seller: { enabled: true, services: [service()] } } },
      agent: agent as unknown as DKGAgent, wallets: [SIGNER.address], dataDir: dir, dashDb: { insertNotification: vi.fn() }, log,
    });
    expect(parts.marketplace).toBeDefined();
    expect(parts.marketplaceSeller).toBeUndefined();
    await parts.marketplaceGateway!.stop();
    await parts.marketplace!.stop();
  });

  it('sells a saved query from its settings, pinned from the catalog, and leaves selling off for a call service it cannot use', async () => {
    const { savedQuery } = buildQueryCatalogWrite({
      contextGraphId: 'cg-sold', name: 'Devices', sparql: 'SELECT ?d WHERE { ?d <urn:example:line> {{line}} }', subGraph: '__context_graph',
      catalogSlug: 'devices', catalogName: 'Devices', rank: 1, catalogRank: 0, parameters: [{ name: 'line', type: 'iri' }],
    });
    Object.assign(agent, {
      getContextGraphOnChainAccess: async () => ({ accessPolicy: 0 }),
      getDefaultAgentAddress: () => SIGNER.address,
      query: async (_sparql: string, options: { view?: string }) => ({
        bindings: options.view === 'verifiable-memory' ? encodeQueryCatalogBindings([savedQuery]) : [],
      }),
      store: { query: async () => ({ type: 'bindings', bindings: [] }) },
    });
    const call = { kind: 'catalog-query', contextGraphId: 'cg-sold', query: savedQuery.queryIri, pricePerUnit: '50' };
    const startCalls = (calls: unknown[]) => startMarketplaceSeller({
      config: { marketplace: { seller: { enabled: true, calls } } }, agent: agent as unknown as DKGAgent, signer: SIGNER.address,
      wallets: [SIGNER.address], dataDir: dir, log,
    });
    const runtime = await startCalls([call]);
    const serviceId = catalogQueryServiceIdOf(savedQuery.queryIri);
    expect(runtime!.seller.calls.definitionOf(serviceId)).toMatchObject({ queryIri: savedQuery.queryIri, sparql: savedQuery.sparql });
    expect(log).toHaveBeenCalledWith(`[marketplace] selling 0 service(s) and 1 call service(s); receipts signed by ${SIGNER.address}`);
    await runtime!.stop();
    expect(await startCalls([{ ...call, kind: 'program' }])).toBeUndefined();
    expect(log).toHaveBeenLastCalledWith('[marketplace] marketplace.seller.calls[0].kind must be catalog-query or graph-operation: selling stays off');
  });

  it("sells an approved operation through the node's Graph Computer, and none while it is off", async () => {
    Object.assign(agent, { getLocalAgentMode: () => 'custodial' });
    const operation = { kind: 'graph-operation', contextGraphId: 'cg-sold', operationIri: 'urn:example:operation:hottest', invokeAs: SIGNER.address, pricePerUnit: '70' };
    const off = await startMarketplaceSeller({
      config: { marketplace: { seller: { enabled: true, calls: [operation] } } }, agent: agent as unknown as DKGAgent, signer: SIGNER.address,
      wallets: [SIGNER.address], dataDir: dir, log,
    });
    expect(off!.seller.calls.listed()).toEqual([]);
    expect(log).toHaveBeenCalledWith('[marketplace] urn:example:operation:hottest cannot be sold: the Graph Computer is off');
    expect(log).toHaveBeenCalledWith(`[marketplace] selling 0 service(s) and 1 call service(s); receipts signed by ${SIGNER.address}`);
    await off!.stop();
    // Through the boot's start-up, the Graph Computer as it is when read: here, with no approval of the operation.
    const parts = await startMarketplace({
      config: { marketplace: { seller: { enabled: true, calls: [operation] } } }, agent: agent as unknown as DKGAgent, wallets: [SIGNER.address],
      dataDir: dir, dashDb: { insertNotification: vi.fn() }, log, graphComputer: { runtime: () => ({}) as never, config: () => ({ programBindings: [] }) },
    });
    expect(log).toHaveBeenCalledWith('[marketplace] urn:example:operation:hottest cannot be sold: urn:example:operation:hottest is not approved');
    await parts.marketplaceSeller!.stop();
  });

  it('takes large calls on their own protocol once a service names its context, and leaves selling off for one it cannot be', async () => {
    const plain = await start();
    expect(large).toBeUndefined();
    await plain!.stop();

    const runtime = await start([{ ...service(), contextTokens: 200_000 }]);
    expect(large).toBeDefined();
    const serve = vi.spyOn(Seller.prototype, 'serve').mockResolvedValue({ ok: false, code: 'Unavailable', retry: true });
    await large!.handler(encodeMessage({ any: 'call' }), 'buyer-peer');
    expect(serve).toHaveBeenCalledWith({ any: 'call' }, 'buyer-peer', true);
    // A peer that asked for no place may send next to nothing.
    expect(large!.grants('buyer-peer', () => undefined).maxBytes).toBe(64 * 1024);
    const quote = vi.spyOn(Seller.prototype, 'quote').mockResolvedValue({ seller: '1', epoch: 1, offers: [] } as never);
    await handlers!.quote(encodeMessage({ services: [] }), 'buyer-peer');
    expect(quote).toHaveBeenCalledWith({ services: [] }, 'buyer-peer');
    await runtime!.stop();

    expect(await start([{ ...service(), contextTokens: 2_000_000 }])).toBeUndefined();
    expect(log).toHaveBeenLastCalledWith("[marketplace] marketplace.seller.services[0].contextTokens must be the model's context in tokens, from 1 to 1048576: a model with a longer context can't take large calls yet: selling stays off");
  });

  it('passes each serve the peer that sent it, and answers a payload that is not JSON itself', async () => {
    const runtime = await start();
    expect(runtime).toBeDefined();
    const refused = { ok: false, code: 'NotServing', retry: true } as const;
    const serve = vi.spyOn(Seller.prototype, 'serve').mockResolvedValue(refused);
    const raw = { request: { nonce: '0' }, signature: '0x00', body: { messages: [] } };
    expect(decodeMessage(await handlers!.serve(encodeMessage(raw), 'buyer-peer'))).toEqual(refused);
    expect(serve).toHaveBeenCalledWith(raw, 'buyer-peer', false);
    expect(decodeMessage(await handlers!.serve(new TextEncoder().encode('not json'), 'buyer-peer'))).toMatchObject({ ok: false, code: 'BadRequest' });
    expect(serve).toHaveBeenCalledTimes(1);
    await runtime!.stop();
  });
});
