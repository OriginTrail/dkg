// SPDX-License-Identifier: Apache-2.0
/**
 * GET /api/marketplace/seller/earnings (marketplace-earnings.ts) against
 * MockChainAdapter: the node admin's alone, 503 while selling is off, the
 * earnings as packages/marketplace builds them, the chain's refusals and
 * errors mapped as on the other marketplace routes, and
 * `dkg marketplace seller earnings`. The route on Hardhat, with a batch
 * landed, is in marketplace-earnings.evm.test.ts.
 */
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { ethers } from 'ethers';
import { ChainRpcTransportError, HubContractNotFoundError, MockChainAdapter, marketplaceChainOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { Seller, earningsView } from '@origintrail-official/dkg-marketplace';
import { ApiClient } from '../src/api-client.js';
import { registerMarketplaceCommand } from '../src/commands/marketplace.js';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const OTHER = ethers.getAddress(`0x${'0c'.repeat(20)}`);
const EARNINGS = '/api/marketplace/seller/earnings';

let dir: string;
let chain: MarketplaceChainAdapter;
let seller: Seller | undefined;

async function api(method: string, path: string, authentication = requestAuthentication({ kind: 'nodeOperator' })): Promise<{ status: number; body: any; claimed: boolean }> {
  const res: any = Object.assign(new EventEmitter(), { statusCode: 0, body: '', writableEnded: false });
  res.writeHead = (status: number) => { res.statusCode = status; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; res.writableEnded = true; };
  const req: any = Object.assign(new EventEmitter(), { method, url: path });
  const url = new URL(`http://127.0.0.1${path}`);
  await handleMarketplaceRoutes({ req, res, url, path: url.pathname, marketplaceSeller: seller, actor: { authentication } } as unknown as RequestContext);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined, claimed: res.writableEnded };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-route-earnings-'));
  const mock = new MockChainAdapter('mock:31337', SIGNER.address);
  mock.setMockACKSigner(SIGNER);
  await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  seller = new Seller({
    chain, dir, signer: SIGNER.address, peerId: 'seller-peer', stopServingSeconds: 180, tickSeconds: 300,
    services: [{
      model: 'urn:test:model:earnings', serviceId: `0x${'0b'.repeat(32)}`, pricePerUnit: 10n, capacity: null, provenance: 'upstream-claimed',
      connector: { kind: 'openai', complete: async () => ({ content: 'synthetic answer', promptTokens: 1, completionTokens: 1 }) },
    }],
  });
  await seller.load();
  await seller.tick();
});
afterEach(async () => {
  vi.restoreAllMocks();
  seller = undefined;
  await rm(dir, { recursive: true, force: true });
});

describe('GET /api/marketplace/seller/earnings', () => {
  it("answers the node admin with the seller's earnings, and refuses any other caller with 403", async () => {
    const answer = await api('GET', EARNINGS);
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual(JSON.parse(JSON.stringify(await earningsView(seller!))));
    expect(answer.body).toMatchObject({ epoch: (await chain.getEpochTimes()).epoch, operatorFeeBps: 1_000, ended: [] });
    const reads = vi.spyOn(chain, 'getEpochTimes');
    for (const caller of [requestAuthentication({ kind: 'agent', agentAddress: OTHER }), requestAuthentication({ kind: 'anonymous', mode: 'public', presentedToken: undefined })]) {
      expect(await api('GET', EARNINGS, caller)).toMatchObject({ status: 403, body: { code: 'NodeAdminRequired', retryable: false } });
    }
    expect(reads).not.toHaveBeenCalled();
  });

  it('leaves the other methods to the seller routes, and answers 503 while selling is off', async () => {
    expect((await api('POST', EARNINGS)).status).toBe(404);
    seller = undefined;
    expect(await api('GET', EARNINGS)).toMatchObject({ status: 503, body: { code: 'MarketplaceOff', retryable: true } });
  });

  it("answers the chain's refusal with 409, a chain outage as retryable, a missing contract as off, and anything else as 500", async () => {
    const totals = vi.spyOn(chain, 'getEpochTotals');
    // A contract's revert, as the chain answers it: its data, not yet decoded.
    const data = new ethers.Interface(['error NoNodeScore(uint72 identityId, uint256 epoch)']).encodeErrorResult('NoNodeScore', [7n, 9n]);
    totals.mockRejectedValueOnce(Object.assign(new Error(`execution reverted (unknown custom error) (data="${data}")`), { data }));
    expect(await api('GET', EARNINGS)).toMatchObject({ status: 409, body: { code: 'NoNodeScore', args: ['7', '9'], retryable: false } });
    totals.mockRejectedValueOnce(new ChainRpcTransportError('RPC_TIMEOUT', 'timed out after 30000ms'));
    expect(await api('GET', EARNINGS)).toMatchObject({ status: 504, body: { code: 'TIMEOUT', retryable: true } });
    totals.mockRejectedValueOnce(new HubContractNotFoundError('QueryInferenceStorage', '0x0000000000000000000000000000000000000001'));
    expect(await api('GET', EARNINGS)).toMatchObject({ status: 503, body: { code: 'MarketplaceOff', retryable: true } });
    totals.mockRejectedValueOnce(new Error('call failed at https://rpc.example/key'));
    const failed = await api('GET', EARNINGS);
    expect(failed).toMatchObject({ status: 500, body: { code: 'Error', retryable: false } });
    expect(failed.body.error).not.toContain('rpc.example');
    totals.mockRejectedValueOnce('not an error');
    expect(await api('GET', EARNINGS)).toMatchObject({ status: 500, body: { code: 'Error', error: 'not an error' } });
  });
});

describe('dkg marketplace seller earnings', () => {
  it('reads the route and prints the answer', async () => {
    const calls: unknown[][] = [];
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({
      marketplace: async (...args: unknown[]) => { calls.push(args); return { epoch: 9 }; },
    } as unknown as ApiClient);
    const print = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const program = new Command();
    program.exitOverride();
    registerMarketplaceCommand(program);
    await program.parseAsync(['node', 'dkg', 'marketplace', 'seller', 'earnings']);
    expect(calls).toEqual([['GET', '/seller/earnings', undefined]]);
    expect(print).toHaveBeenCalledWith(JSON.stringify({ epoch: 9 }, null, 2));
  });
});
