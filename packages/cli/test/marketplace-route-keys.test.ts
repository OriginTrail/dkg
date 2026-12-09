// SPDX-License-Identifier: Apache-2.0
/**
 * The gateway's access keys through /api/marketplace against MockChainAdapter:
 * a key made for one of the node's local agent integrations, by its id, and
 * one whose budget renews with the plan; GET /keys answering both, with what a
 * renewing key's calls of the running epoch cost, as a revocation answers it;
 * a revocation, the list and a renewal change that hold when the chain cannot
 * be read; PUT /keys/:keyId
 * changing the renewal; who may call them, and the refusals they map; and the
 * `dkg marketplace keys` commands.
 */
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { ethers } from 'ethers';
import { MockChainAdapter, marketplaceChainOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { AccessKeys, Buyer, BuyerStore, Gateway, Router, type KeptReceipt } from '@origintrail-official/dkg-marketplace';
import { ApiClient } from '../src/api-client.js';
import { registerMarketplaceCommand } from '../src/commands/marketplace.js';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const OTHER = ethers.getAddress(`0x${'0c'.repeat(20)}`);
const SUBSCRIPTION = `0x${'0a'.repeat(32)}`;
const admin = requestAuthentication({ kind: 'nodeOperator' });
const agent = requestAuthentication({ kind: 'agent', agentAddress: OTHER });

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
    req, res, url, path: url.pathname, config: {}, marketplace: buyer, marketplaceGateway: gateway, actor: { authentication },
  } as unknown as RequestContext);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
}

/** A call of `epoch` accepted with a receipt worth `value`, as the gateway records it. */
const accepted = (keyId: string, value: bigint, epoch: number): KeptReceipt => ({
  callId: `0x${'1'.padStart(64, '0')}`, epoch, subscriptionId: SUBSCRIPTION, budgetIndex: 0, seller: '1', keyId,
  request: { subscriptionId: SUBSCRIPTION, serviceId: SUBSCRIPTION, seller: '1', nonce: '1', pricePerUnit: '1', maxUnits: '1000', maxValueWei: '1000', issuedAt: 1, expiry: 2 },
  signature: '0x', receipt: { requestDigest: SUBSCRIPTION, resultCommitment: SUBSCRIPTION, units: String(value), valueWei: String(value), completedAt: 2 },
  receiptSignature: '0x', state: 'held',
});

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-route-keys-'));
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

describe('the access keys', () => {
  it("are made for an agent and to renew with the plan, and listed with the running epoch's spending", async () => {
    const made = await api('POST', '/api/marketplace/keys', { label: 'hermes key', budget: '1000', agentId: 'hermes', renewsWithPlan: true });
    expect(made).toMatchObject({ status: 200, body: { agent: { id: 'hermes', name: 'Hermes' }, renewsWithPlan: true, spent: '0', secret: expect.stringMatching(/^dkgmk_/) } });
    const plain = await api('POST', '/api/marketplace/keys', { label: 'script', budget: '1000' });
    expect(plain.body).toMatchObject({ agent: null, renewsWithPlan: false });
    const { epoch } = await chain.getEpochTimes();
    await gateway!.keys.ledger.recordAccepted(accepted(made.body.keyId, 300n, epoch - 1), 5);
    const listed = (await api('GET', '/api/marketplace/keys')).body.keys;
    // Last epoch's call counts against its lifetime total, not against this epoch's budget.
    expect(listed.find((k: any) => k.keyId === made.body.keyId)).toMatchObject({ spent: '0', agent: { id: 'hermes' }, renewsWithPlan: true });
    expect(listed.every((k: any) => !('secret' in k))).toBe(true);
    // Its revocation answers it the same way.
    expect(await api('POST', `/api/marketplace/keys/${made.body.keyId}/revoke`)).toMatchObject({ status: 200, body: { revoked: true, spent: '0', renewsWithPlan: true } });
  });

  it('revoke a key when the chain cannot be read, answering it with what all its calls cost', async () => {
    const { body: made } = await api('POST', '/api/marketplace/keys', { label: 'hermes key', budget: '1000', renewsWithPlan: true });
    const { epoch } = await chain.getEpochTimes();
    await gateway!.keys.ledger.recordAccepted(accepted(made.keyId, 300n, epoch - 1), 5);
    vi.spyOn(chain, 'getEpochTimes').mockRejectedValue(new Error('rpc unreachable'));
    expect(await api('POST', `/api/marketplace/keys/${made.keyId}/revoke`))
      .toMatchObject({ status: 200, body: { keyId: made.keyId, revoked: true, spent: '300', renewsWithPlan: true } });
    // On disk: a restarted node holds it revoked, and refuses its secret.
    const restarted = new AccessKeys(dir);
    expect(await restarted.list()).toMatchObject([{ keyId: made.keyId, revoked: true }]);
    expect(await restarted.check(made.secret, 6)).toMatchObject({ ok: false, code: 'revoked_key' });
  });

  it('are listed, and change whether they renew, when the chain cannot be read, answering what all their calls cost', async () => {
    const { body: made } = await api('POST', '/api/marketplace/keys', { label: 'hermes key', budget: '1000', renewsWithPlan: true });
    const { epoch } = await chain.getEpochTimes();
    await gateway!.keys.ledger.recordAccepted(accepted(made.keyId, 300n, epoch - 1), 5);
    vi.spyOn(chain, 'getEpochTimes').mockRejectedValue(new Error('rpc unreachable'));
    expect(await api('GET', '/api/marketplace/keys')).toMatchObject({ status: 200, body: { keys: [{ keyId: made.keyId, spent: '300', renewsWithPlan: true }] } });
    expect(await api('PUT', `/api/marketplace/keys/${made.keyId}`, { renewsWithPlan: false }))
      .toMatchObject({ status: 200, body: { keyId: made.keyId, spent: '300', renewsWithPlan: false } });
    // On disk: a restarted node holds the change.
    expect(await new AccessKeys(dir).list()).toMatchObject([{ keyId: made.keyId, renewsWithPlan: false }]);
  });

  it('change whether a key renews, and refuse what they cannot take', async () => {
    const { body: key } = await api('POST', '/api/marketplace/keys', { label: 'k', budget: '1000' });
    expect(await api('PUT', `/api/marketplace/keys/${key.keyId}`, { renewsWithPlan: true })).toMatchObject({ status: 200, body: { keyId: key.keyId, renewsWithPlan: true } });
    expect((await api('GET', '/api/marketplace/keys')).body.keys[0]).toMatchObject({ renewsWithPlan: true });
    expect(await api('PUT', `/api/marketplace/keys/${key.keyId}`, {})).toMatchObject({ status: 400, body: { error: 'renewsWithPlan must be true or false' } });
    expect(await api('PUT', '/api/marketplace/keys/dkgmk_none', { renewsWithPlan: false })).toMatchObject({ status: 404, body: { code: 'KeyNotFound', args: ['dkgmk_none'] } });
    expect(await api('POST', '/api/marketplace/keys', { label: 'k', budget: '1', agentId: 'nobody' }))
      .toMatchObject({ status: 400, body: { error: "agentId must name one of the node's local agent integrations" } });
    expect(await api('POST', '/api/marketplace/keys', { label: 'k', budget: '1', agentId: 7 })).toMatchObject({ status: 400 });
    expect(await api('POST', '/api/marketplace/keys', { label: 'k', budget: '1', renewsWithPlan: 'yes' })).toMatchObject({ status: 400, body: { error: 'renewsWithPlan must be true or false' } });
    expect(await api('POST', '/api/marketplace/keys', { label: '', budget: '1' })).toMatchObject({ status: 400, body: { error: 'label must be a short text' } });
    // Revoking is as before.
    expect(await api('POST', `/api/marketplace/keys/${key.keyId}/revoke`)).toMatchObject({ status: 200, body: { revoked: true, renewsWithPlan: true } });
  });

  it("are the node admin's alone, and off without the gateway", async () => {
    expect(await api('GET', '/api/marketplace/keys', undefined, agent)).toMatchObject({ status: 403, body: { code: 'NodeAdminRequired' } });
    expect(await api('PUT', '/api/marketplace/keys/dkgmk_a', { renewsWithPlan: true }, agent)).toMatchObject({ status: 403, body: { code: 'NodeAdminRequired' } });
    gateway = undefined;
    expect(await api('GET', '/api/marketplace/keys')).toMatchObject({ status: 503, body: { code: 'MarketplaceOff' } });
    expect(await api('PUT', '/api/marketplace/keys/dkgmk_a', { renewsWithPlan: true })).toMatchObject({ status: 503, body: { code: 'MarketplaceOff' } });
  });
});

describe('dkg marketplace keys', () => {
  it('makes a key for an agent that renews with the plan, and changes its renewal', async () => {
    const calls: unknown[][] = [];
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({
      marketplace: async (...args: unknown[]) => { calls.push(args); return { ok: true }; },
    } as unknown as ApiClient);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit);
    const run = async (...argv: string[]) => {
      const program = new Command();
      program.exitOverride();
      registerMarketplaceCommand(program);
      await program.parseAsync(['node', 'dkg', 'marketplace', 'keys', ...argv]);
    };
    await run('make', '--label', 'hermes key', '--budget', '1', '--agent', 'hermes', '--renews-with-plan');
    await run('renew', 'dkgmk_0011aabb', 'off');
    await run('renew', 'dkgmk_0011aabb', 'on');
    await expect(run('renew', 'dkgmk_0011aabb', 'sometimes')).rejects.toThrow('exit 1');
    expect(errors).toHaveBeenCalledWith('state must be on or off');
    expect(calls).toEqual([
      ['POST', '/keys', { label: 'hermes key', budget: String(10n ** 18n), rps: 5, agentId: 'hermes', renewsWithPlan: true }],
      ['PUT', '/keys/dkgmk_0011aabb', { renewsWithPlan: false }],
      ['PUT', '/keys/dkgmk_0011aabb', { renewsWithPlan: true }],
    ]);
  });
});
