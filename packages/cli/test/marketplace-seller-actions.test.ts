// SPDX-License-Identifier: Apache-2.0
/**
 * The seller's actions on an offering under /api/marketplace against
 * MockChainAdapter: pause, resume, withdraw, publish and check need selling
 * on, the node-admin token and a service the node sells; each answers the
 * offering as it stands after it, or what the check found, and one kept
 * though the offering cannot be read after it what it set, marked so; a
 * backend's words of its last failure are read with the node-admin token
 * alone; and the `dkg marketplace seller` commands for each.
 */
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { ethers } from 'ethers';
import { MockChainAdapter, marketplaceChainOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { Seller, UpstreamError, serviceIdOf } from '@origintrail-official/dkg-marketplace';
import { ApiClient } from '../src/api-client.js';
import { registerMarketplaceCommand } from '../src/commands/marketplace.js';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const AGENT = ethers.getAddress(`0x${'0c'.repeat(20)}`);
const MODEL = 'urn:test:model:actions';
const A = serviceIdOf(MODEL);
const nodeAdmin = requestAuthentication({ kind: 'nodeOperator' });
const agentToken = requestAuthentication({ kind: 'agent', agentAddress: AGENT });

let dir: string;
let chain: MarketplaceChainAdapter;
let seller: Seller | undefined;
/** Every seller a test made: each is stopped before its folder is removed, so none of its writes lands during the removal. */
const made: Seller[] = [];
let answers: boolean;
/** Whether the backend refuses a call, in words that quote what the call carried, as some backends do. */
let refuses: boolean;

async function api(method: string, path: string, authentication = nodeAdmin): Promise<{ status: number; body: any }> {
  const res: any = Object.assign(new EventEmitter(), { statusCode: 0, body: '', writableEnded: false });
  res.writeHead = (status: number) => { res.statusCode = status; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; res.writableEnded = true; };
  const req: any = Object.assign(new EventEmitter(), { method, url: path });
  const url = new URL(`http://127.0.0.1${path}`);
  await handleMarketplaceRoutes({
    req, res, url, path: url.pathname, config: { nodeRole: 'core' }, actor: { authentication },
    agent: { marketplaceChain: () => chain, getSubscribedContextGraphs: () => new Map(), peerId: 'node-peer' },
    opWallets: { wallets: [{ address: SIGNER.address }] },
    marketplaceSeller: seller,
  } as unknown as RequestContext);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-seller-actions-'));
  const mock = new MockChainAdapter('mock:31337', SIGNER.address);
  mock.setMockACKSigner(SIGNER);
  await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  answers = true;
  refuses = false;
  seller = new Seller({
    chain, dir, signer: SIGNER.address, peerId: 'node-peer', stopServingSeconds: 180, tickSeconds: 300,
    // Offers that never publish: what the operator sets of an offering is the offer job's to keep.
    offers: { contextGraphId: 'test-marketplace', publish: async () => { throw new Error('not admitted yet'); }, recover: async () => {} },
    services: [{
      model: MODEL, serviceId: A, pricePerUnit: 10n, capacity: null, provenance: 'weights-pinned',
      connector: {
        kind: 'llamacpp', host: '127.0.0.1:8080',
        complete: async (call) => {
          if (refuses) throw new UpstreamError(`the backend answered 400: invalid argument: ${call.messages.flatMap((m) => (m.role === 'user' ? [m.content] : [])).join(' ')}`, 400);
          return { content: 'synthetic answer', promptTokens: 1, completionTokens: 1 };
        },
        probe: async () => { if (!answers) throw new UpstreamError('the backend did not answer: connection refused'); },
      },
    }],
  });
  made.push(seller);
  await seller.load();
  await seller.tick();
});
afterEach(async () => {
  await Promise.all(made.splice(0).map((each) => each.stop()));
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("the seller's actions on an offering", () => {
  it('need selling on, the node-admin token and a service the node sells', async () => {
    expect(await api('POST', `/api/marketplace/seller/offerings/${A}/pause`, agentToken)).toMatchObject({ status: 403, body: { code: 'NodeAdminRequired' } });
    expect(await api('POST', `/api/marketplace/seller/offerings/0x${'99'.repeat(32)}/pause`)).toMatchObject({ status: 404, body: { code: 'ServiceNotFound' } });
    seller = undefined;
    expect(await api('POST', `/api/marketplace/seller/offerings/${A}/resume`)).toMatchObject({ status: 503, body: { code: 'MarketplaceOff' } });
  });

  it('pause, withdraw and resume an offering, each answering it as it stands after', async () => {
    expect(await api('POST', `/api/marketplace/seller/offerings/${A}/pause`)).toMatchObject({ status: 200, body: { serviceId: A, paused: true } });
    expect((await api('GET', '/api/marketplace/seller/offerings')).body.services[0].paused).toBe(true);
    expect(await api('POST', `/api/marketplace/seller/offerings/${A}/withdraw`)).toMatchObject({ status: 200, body: { paused: true } });
    expect(seller!.offers!.states.of(A)).toEqual({ paused: true, withdrawn: true });
    expect(await api('POST', `/api/marketplace/seller/offerings/${A}/publish`)).toMatchObject({ status: 200, body: { serviceId: A } });
    expect(await api('POST', `/api/marketplace/seller/offerings/${A}/resume`)).toMatchObject({ status: 200, body: { paused: false } });
  });

  it('answer an action kept though the offering cannot be read after it with what it set, marked so, not an error', async () => {
    const epochTimes = chain.getEpochTimes.bind(chain);
    let down = false;
    vi.spyOn(chain, 'getEpochTimes').mockImplementation(async () => {
      if (down) throw new Error('the chain did not answer');
      return epochTimes();
    });
    down = true;
    try {
      expect(await api('POST', `/api/marketplace/seller/offerings/${A}/pause`)).toEqual({
        status: 200, body: { serviceId: A, action: 'pause', paused: true, withdrawn: false, detailUnavailable: true },
      });
    } finally {
      down = false;
    }
    expect(seller!.offers!.states.of(A)).toEqual({ paused: true });
    expect((await api('GET', '/api/marketplace/seller/offerings')).body.services[0]).toMatchObject({ serviceId: A, paused: true });
  });

  it("check the offering's backend now, and answer what the check found", async () => {
    expect(await api('POST', `/api/marketplace/seller/offerings/${A}/check`)).toMatchObject({ status: 200, body: { serviceId: A, state: 'up', lastAnsweredAt: expect.any(Number) } });
    answers = false;
    expect((await api('POST', `/api/marketplace/seller/offerings/${A}/check`)).body).toMatchObject({ state: 'down', problem: 'the backend did not answer: connection refused' });
    expect((await api('GET', '/api/marketplace/seller/offerings')).body.services[0].backend).toMatchObject({ state: 'down', problem: 'the backend did not answer: connection refused' });
    const read = await api('GET', '/api/marketplace/seller/offerings', agentToken);
    expect(read.body.services[0].backend).toEqual({ state: 'down', host: '127.0.0.1:8080', checkedAt: expect.any(Number), lastAnsweredAt: expect.any(Number) });
    expect(JSON.stringify(read.body)).not.toContain('connection refused');
  });

  it("show the backend's words of a buyer's failed call to the node-admin token alone, as they may quote what the buyer sent", async () => {
    refuses = true;
    await expect(seller!.backends.get(A)!.complete({ messages: [{ role: 'user', content: 'buyer-marker-7' }], maxTokens: 1 })).rejects.toThrow('buyer-marker-7');
    const read = await api('GET', '/api/marketplace/seller/offerings', agentToken);
    expect(read).toMatchObject({ status: 200, body: { services: [{ serviceId: A, backend: { state: 'down' } }] } });
    expect(read.body.services[0].backend).not.toHaveProperty('problem');
    expect(JSON.stringify(read.body)).not.toContain('buyer-marker-7');
    expect((await api('GET', '/api/marketplace/seller/offerings')).body.services[0].backend).toMatchObject({ state: 'down', problem: 'the backend answered 400: invalid argument: buyer-marker-7' });
  });

  it('refuse an action on a node that publishes no offers', async () => {
    seller = new Seller({
      chain, dir, signer: SIGNER.address, peerId: 'node-peer', stopServingSeconds: 180, tickSeconds: 300,
      services: [{ model: MODEL, serviceId: A, pricePerUnit: 10n, capacity: null, provenance: 'weights-pinned', connector: { kind: 'llamacpp', complete: async () => ({ content: 'x', promptTokens: 1, completionTokens: 1 }) } }],
    });
    made.push(seller);
    await seller.load();
    expect(await api('POST', `/api/marketplace/seller/offerings/${A}/pause`)).toMatchObject({ status: 409, body: { code: 'NotPublishing', args: [A] } });
  });

  it('leave other methods and paths to the other routes', async () => {
    expect(await api('GET', `/api/marketplace/seller/offerings/${A}/pause`)).toMatchObject({ status: 404 });
    expect(await api('POST', `/api/marketplace/seller/offerings/${A}/stop`)).toMatchObject({ status: 404 });
  });
});

describe('dkg marketplace seller', () => {
  it('sends each action to its route', async () => {
    const calls: unknown[][] = [];
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({
      marketplace: async (...args: unknown[]) => { calls.push(args); return { ok: true }; },
    } as unknown as ApiClient);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    for (const action of ['pause', 'resume', 'withdraw', 'publish', 'check']) {
      const program = new Command();
      program.exitOverride();
      registerMarketplaceCommand(program);
      await program.parseAsync(['node', 'dkg', 'marketplace', 'seller', action, A]);
    }
    expect(calls).toEqual(['pause', 'resume', 'withdraw', 'publish', 'check'].map((action) => ['POST', `/seller/offerings/${A}/${action}`, undefined]));
  });
});
