// SPDX-License-Identifier: Apache-2.0
/**
 * `GET /api/marketplace/statements` against MockChainAdapter and the buyer's
 * gateway: it is the node admin's alone, refused as off without the gateway,
 * and answers a statement per epoch the node funded, from the subscription on
 * chain and the gateway's reconciliation; `dkg marketplace statements` reads it.
 */
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { ethers } from 'ethers';
import { MockChainAdapter, marketplaceChainOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { AccessKeys, Buyer, BuyerStore, Gateway, Router } from '@origintrail-official/dkg-marketplace';
import { ApiClient } from '../src/api-client.js';
import { registerMarketplaceCommand } from '../src/commands/marketplace.js';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const TRAC = 10n ** 18n;
const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const OTHER = ethers.getAddress(`0x${'0c'.repeat(20)}`);
const A = `0x${'0a'.repeat(32)}`;
const admin = requestAuthentication({ kind: 'nodeOperator' });

let dir: string;
let chain: MarketplaceChainAdapter;
let buyer: Buyer;
let gateway: Gateway | undefined;

async function api(method: string, path: string, body?: unknown, authentication = admin): Promise<{ status: number; body: any }> {
  const res: any = Object.assign(new EventEmitter(), { statusCode: 0, body: '' });
  res.writeHead = (status: number) => { res.statusCode = status; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; };
  const req: any = Object.assign(new EventEmitter(), { method, url: path });
  if (body !== undefined) req.__dkgPrebufferedBody = Buffer.from(JSON.stringify(body));
  const url = new URL(`http://127.0.0.1${path}`);
  await handleMarketplaceRoutes({
    req, res, url, path: url.pathname, marketplace: buyer, marketplaceGateway: gateway, actor: { authentication },
  } as unknown as RequestContext);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-route-statements-'));
  chain = marketplaceChainOf(new MockChainAdapter('mock:31337', SIGNER.address))!;
  buyer = new Buyer({ chain, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  gateway = new Gateway({
    chain, buyerWallet: SIGNER.address, store: buyer.store, keys: new AccessKeys(dir),
    router: new Router({ chain, offers: async () => [], quote: async () => { throw new Error('no sellers'); } }),
    send: async () => { throw new Error('no sellers'); },
  });
  await gateway.load();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('GET /api/marketplace/statements', () => {
  it("is the node admin's alone, and off without the gateway", async () => {
    const agent = requestAuthentication({ kind: 'agent', agentAddress: OTHER });
    expect(await api('GET', '/api/marketplace/statements', undefined, agent)).toMatchObject({ status: 403, body: { code: 'NodeAdminRequired' } });
    gateway = undefined;
    expect(await api('GET', '/api/marketplace/statements')).toMatchObject({ status: 503, body: { code: 'MarketplaceOff', retryable: true } });
  });

  it('answers a statement per funded epoch, from the chain and the reconciliation', async () => {
    expect(await api('GET', '/api/marketplace/statements')).toEqual({ status: 200, body: { statements: [] } });
    const service = { serviceId: A, serviceClass: 'inference', value: String(10n * TRAC), maxPricePerUnit: '1000' };
    expect((await api('POST', '/api/marketplace/subscriptions', { epoch: 'current', source: { kind: 'wallet' }, services: [service] })).status).toBe(200);
    const { epoch } = await chain.getEpochTimes();
    expect(await api('GET', '/api/marketplace/statements')).toEqual({
      status: 200,
      body: {
        statements: [{
          epoch, final: false, source: { kind: 'wallet' },
          paid: String(10n * TRAC), paidTrac: '10.0', value: String(10n * TRAC), valueTrac: '10.0',
          counted: '0', countedTrac: '0.0', held: '0', heldTrac: '0.0', unused: '0', unusedTrac: '0.0', calls: 0, lines: [],
        }],
      },
    });
  });
});

describe('dkg marketplace statements', () => {
  it('reads the statements route', async () => {
    const calls: unknown[][] = [];
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({
      marketplace: async (...args: unknown[]) => { calls.push(args); return { statements: [] }; },
    } as unknown as ApiClient);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const program = new Command();
    program.exitOverride();
    registerMarketplaceCommand(program);
    await program.parseAsync(['node', 'dkg', 'marketplace', 'statements']);
    expect(calls).toEqual([['GET', '/statements', undefined]]);
  });
});
