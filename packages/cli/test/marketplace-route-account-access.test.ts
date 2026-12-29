// SPDX-License-Identifier: Apache-2.0
/**
 * Access to Conviction Accounts through /api/marketplace against
 * MockChainAdapter: GET /accounts with each grant's use this epoch and the
 * consents the node signed; GET /accounts/of/:owner for any valid token;
 * POST /accounts/:accountId/wallet-grant for the node admin, with the requests
 * and refusals it maps; and the `dkg marketplace` commands for both.
 */
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { ethers } from 'ethers';
import { MockChainAdapter, marketplaceChainOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { Buyer, BuyerStore } from '@origintrail-official/dkg-marketplace';
import { ApiClient } from '../src/api-client.js';
import { registerMarketplaceCommand } from '../src/commands/marketplace.js';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const TRAC = 10n ** 18n;
const DAY = 86_400;
const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const OTHER = ethers.getAddress(`0x${'0c'.repeat(20)}`);
const admin = requestAuthentication({ kind: 'nodeOperator' });
const agent = requestAuthentication({ kind: 'agent', agentAddress: OTHER });

let dir: string;
let mock: MockChainAdapter;
let chain: MarketplaceChainAdapter;
let buyer: Buyer;
let accountId: bigint;

async function api(method: string, path: string, body?: unknown, authentication = admin): Promise<{ status: number; body: any }> {
  const res: any = Object.assign(new EventEmitter(), { statusCode: 0, body: '' });
  res.writeHead = (status: number) => { res.statusCode = status; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; };
  const req: any = Object.assign(new EventEmitter(), { method, url: path });
  if (body !== undefined) req.__dkgPrebufferedBody = Buffer.from(JSON.stringify(body));
  const url = new URL(`http://127.0.0.1${path}`);
  await handleMarketplaceRoutes({ req, res, url, path: url.pathname, marketplace: buyer, actor: { authentication } } as unknown as RequestContext);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-route-account-access-'));
  mock = new MockChainAdapter('mock:31337', SIGNER.address);
  mock.setMockACKSigner(SIGNER);
  chain = marketplaceChainOf(mock)!;
  buyer = new Buyer({ chain, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  ({ accountId } = await mock.createPublishingConvictionAccount(120_000n * TRAC));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('GET /api/marketplace/accounts', () => {
  it('gives each grant its use this epoch, and the consents the node signed through either route', async () => {
    const { now } = await chain.getEpochTimes();
    expect((await api('POST', `/api/marketplace/accounts/${accountId}/buyer-consent`, { maxCostPerEpoch: String(5n * TRAC), expiresAt: now + 30 * DAY })).status).toBe(200);
    expect((await api('POST', `/api/marketplace/accounts/${accountId}/service-spending`, { enabled: true })).status).toBe(200);
    expect((await api('POST', `/api/marketplace/accounts/${accountId}/buyers`, { maxCostPerEpoch: String(5n * TRAC), expiresAt: now + 30 * DAY })).status).toBe(200);
    const { body } = await api('GET', '/api/marketplace/accounts');
    expect(body.accounts[0].buyerWallets).toEqual([expect.objectContaining({ buyer: SIGNER.address, usedThisEpoch: '0', usedThisEpochTrac: '0.0' })]);
    expect(body.accounts[0].grant).toMatchObject({ buyer: SIGNER.address, usedThisEpoch: '0' });
    // The node added the grant itself, at the nonce its consent was signed at.
    expect(body.consents).toMatchObject([{ accountId: String(accountId), state: 'added', maxCostPerEpochTrac: '5.0' }]);
    // An agent's token reads the same account without the wallets.
    const forAgent = await api('GET', '/api/marketplace/accounts', undefined, agent);
    expect(forAgent.body).toEqual({
      ...body, accounts: [{ ...body.accounts[0], grant: { ...body.accounts[0].grant, buyer: null }, buyerWallets: [], publisherWallets: [] }],
      consents: [], addressesRedacted: true,
    });
  });
});

describe('GET /api/marketplace/accounts/of/:owner', () => {
  it('reads the accounts any wallet owns, for any valid token, and refuses what is not an address', async () => {
    const answer = await api('GET', `/api/marketplace/accounts/of/${SIGNER.address.toLowerCase()}`, undefined, agent);
    expect(answer).toMatchObject({ status: 200, body: { owner: SIGNER.address, accounts: [{ accountId: String(accountId), serviceSpending: false, grantNonce: '0', grant: null }] } });
    expect(await api('GET', `/api/marketplace/accounts/of/${OTHER}`, undefined, agent)).toEqual({ status: 200, body: { owner: OTHER, accounts: [] } });
    expect(await api('GET', '/api/marketplace/accounts/of/nobody', undefined, agent)).toMatchObject({ status: 400, body: { code: 'InvalidRequest', error: 'owner must be an EVM address' } });
  });
});

describe('POST /api/marketplace/accounts/:accountId/wallet-grant', () => {
  it("prepares what the owner's wallet sends, for the node admin only", async () => {
    const { endsAt } = await chain.getEpochTimes();
    const request = { owner: SIGNER.address, maxCostPerEpoch: String(7n * TRAC), expiresAt: endsAt + DAY };
    expect(await api('POST', `/api/marketplace/accounts/${accountId}/wallet-grant`, request, agent)).toMatchObject({ status: 403, body: { code: 'NodeAdminRequired' } });
    const prepared = await api('POST', `/api/marketplace/accounts/${accountId}/wallet-grant`, request);
    expect(prepared).toMatchObject({ status: 200, body: { accountId: String(accountId), owner: SIGNER.address, chainId: 31337 } });
    expect(prepared.body.transactions.map((t: { purpose: string }) => t.purpose)).toEqual(['service-spending', 'add-buyer']);
    expect((await api('GET', '/api/marketplace/accounts')).body.consents).toMatchObject([{ state: 'waiting', consent: prepared.body.consent }]);
  });

  it('refuses a request it cannot read, and an owner that does not hold the account', async () => {
    const { now, endsAt } = await chain.getEpochTimes();
    const good = { owner: SIGNER.address, maxCostPerEpoch: String(TRAC), expiresAt: endsAt + DAY };
    const post = (id: string, body: unknown) => api('POST', `/api/marketplace/accounts/${id}/wallet-grant`, body);
    expect(await post('x1', good)).toMatchObject({ status: 400, body: { error: 'the account id must be a positive integer' } });
    expect(await post(String(accountId), { ...good, expiresAt: 'soon' })).toMatchObject({ status: 400, body: { error: 'expiresAt must be a time in chain seconds' } });
    expect(await post(String(accountId), { ...good, maxCostPerEpoch: '0' })).toMatchObject({ status: 400, body: { code: 'InvalidRequest' } });
    expect(await post(String(accountId), { ...good, owner: 'me' })).toMatchObject({ status: 400, body: { error: 'owner must be an EVM address' } });
    expect(await post(String(accountId), { ...good, owner: OTHER })).toMatchObject({ status: 403, body: { code: 'NotAccountOwner', args: [String(accountId), SIGNER.address] } });
    expect(await post(String(accountId), { ...good, expiresAt: now - 1 })).toMatchObject({ status: 400, body: { code: 'InvalidBuyerTerms', args: ['expiresAt'] } });
    // Ended by the next epoch's start, when a plan first pays from the account.
    expect(await post(String(accountId), { ...good, expiresAt: endsAt })).toMatchObject({ status: 400, body: { code: 'InvalidBuyerTerms', args: ['expiresAt'] } });
  });
});

describe('dkg marketplace', () => {
  it("reads a wallet's accounts and prepares its grant", async () => {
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
    await run('owner-accounts', OTHER);
    await run('wallet-grant', '7', '--owner', OTHER, '--max-cost', '2.5', '--expires-at', '1900000000');
    expect(calls).toEqual([
      ['GET', `/accounts/of/${OTHER}`, undefined],
      ['POST', '/accounts/7/wallet-grant', { owner: OTHER, maxCostPerEpoch: String(25n * 10n ** 17n), expiresAt: 1_900_000_000 }],
    ]);
  });
});
