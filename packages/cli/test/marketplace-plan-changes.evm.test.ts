// SPDX-License-Identifier: Apache-2.0
/**
 * Plan changes on the evm-module's Hardhat chain, through the daemon's
 * /api/marketplace routes, the buyer and its job, the EVM adapter and the
 * contracts, with nothing mocked between them:
 *   - a plan saved from the next epoch sends nothing for the running one, and
 *     the job funds the plan's first epoch at the prefund lead, by time travel;
 *   - an addition to the running epoch is paid exactly once for its key, and
 *     the job adds nothing to that epoch after it.
 * One snapshot per test; the file's snapshot is reverted at its end, so its
 * time travel does not reach other files.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Wallet, ethers } from 'ethers';
import { EVMChainAdapter, marketplaceChainOf, subscriptionIdOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { Buyer, BuyerStore } from '@origintrail-official/dkg-marketplace';
import { createProvider, getSharedContext, revertSnapshot, takeSnapshot } from '../../chain/test/evm-test-context.js';
import { HARDHAT_KEYS, makeAdapterConfig, mintTokens } from '../../chain/test/hardhat-harness.js';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const TRAC = 10n ** 18n;
const LEAD = 600;
const A = ethers.id('urn:dkg:model:a');
const B = ethers.id('urn:dkg:model:b');
const NODE = new Wallet(HARDHAT_KEYS.PUBLISHER2).address;
const KEY = '5b0f6f9e-8a1c-4d2b-9e3f-7a6b5c4d3e2f';
const service = (serviceId: string, trac: bigint) => ({ serviceId, serviceClass: 'inference', value: String(trac * TRAC), maxPricePerUnit: '1000000000000' });

let fileSnapshot: string;
let testSnapshot: string;
let dir: string;
let chain: MarketplaceChainAdapter;
let buyer: Buyer;

/** One request through the daemon's marketplace routes, as the node admin. */
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res: any = { statusCode: 0, body: '' };
  res.writeHead = (status: number) => { res.statusCode = status; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; };
  const req: any = { method, url: path };
  if (body !== undefined) req.__dkgPrebufferedBody = Buffer.from(JSON.stringify(body));
  const url = new URL(`http://127.0.0.1${path}`);
  await handleMarketplaceRoutes({
    req, res, url, path: url.pathname, marketplace: buyer, actor: { authentication: requestAuthentication({ kind: 'nodeOperator' }) },
  } as unknown as RequestContext);
  return { status: res.statusCode, body: JSON.parse(res.body) };
}

async function travelTo(timestamp: number): Promise<void> {
  const provider = createProvider();
  const latest = (await provider.getBlock('latest'))!.timestamp;
  await provider.send('evm_increaseTime', [timestamp - latest]);
  await provider.send('evm_mine', []);
}

const sent = () => createProvider().getTransactionCount(NODE);
const trac = async () => (await chain.getWalletBalances(NODE)).trac;

describe('plan changes on Hardhat', () => {
  beforeAll(async () => {
    fileSnapshot = await takeSnapshot();
    await mintTokens(createProvider(), getSharedContext().hubAddress, HARDHAT_KEYS.DEPLOYER, NODE, 500_000n * TRAC);
  }, 120_000);
  afterAll(async () => { await revertSnapshot(fileSnapshot); });
  beforeEach(async () => {
    testSnapshot = await takeSnapshot();
    dir = await mkdtemp(join(tmpdir(), 'marketplace-plan-changes-evm-'));
    const { rpcUrl, hubAddress } = getSharedContext();
    chain = marketplaceChainOf(new EVMChainAdapter(makeAdapterConfig(rpcUrl, hubAddress, HARDHAT_KEYS.PUBLISHER2, [HARDHAT_KEYS.EXTRA2])))!;
    buyer = new Buyer({
      chain,
      store: new BuyerStore(dir),
      config: { enabled: true, buyerWallet: NODE, prefundLeadSeconds: LEAD, tickSeconds: 300 },
      nodeWallets: [NODE, new Wallet(HARDHAT_KEYS.EXTRA2).address],
    });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await revertSnapshot(testSnapshot);
    await rm(dir, { recursive: true, force: true });
  });

  it('saves a plan from the next epoch that pays nothing for the running one, and funds its first epoch at the lead', async () => {
    const times = await chain.getEpochTimes();
    const plan = { services: [service(A, 50n)], source: { kind: 'wallet' }, renew: true, renewUntilEpoch: times.epoch + 2 };
    const saved = await api('POST', '/api/marketplace/plan/changes', { plan, fromEpoch: 'next' });
    expect(saved).toMatchObject({ status: 200, body: { fromEpoch: times.epoch + 1, plan: { next: { epoch: times.epoch + 1, at: times.endsAt - LEAD } } } });
    const [nonce, balance] = [await sent(), await trac()];
    await buyer.tick();
    expect(await chain.subscriptionExists(subscriptionIdOf(NODE, times.epoch))).toBe(false);
    expect([await sent(), await trac()]).toEqual([nonce, balance]);

    // Within the lead, the job funds the plan's first epoch; the running one still has nothing.
    await travelTo(times.endsAt - 300);
    await buyer.tick();
    expect(await chain.subscriptionExists(subscriptionIdOf(NODE, times.epoch))).toBe(false);
    expect(await chain.getSubscription(subscriptionIdOf(NODE, times.epoch + 1))).toMatchObject({ epoch: times.epoch + 1, value: 50n * TRAC });
    expect(await trac()).toBe(balance - 50n * TRAC);
    const { steps } = (await api('GET', '/api/marketplace/plan/schedule')).body;
    expect(steps.map((s: any) => [s.fromEpoch, s.toEpoch, s.state])).toEqual([
      [times.epoch + 1, times.epoch + 1, 'paid'], [times.epoch + 2, times.epoch + 2, 'scheduled'], [times.epoch + 3, null, 'none'],
    ]);
  });

  it('adds to the running epoch exactly once for its key, and the job adds nothing to it after', async () => {
    const times = await chain.getEpochTimes();
    expect((await api('POST', '/api/marketplace/subscriptions', { epoch: 'current', source: { kind: 'wallet' }, services: [service(A, 100n)] })).status).toBe(200);
    const balance = await trac();
    const request = {
      plan: { services: [service(A, 100n), service(B, 20n)], source: { kind: 'wallet' }, renew: true, renewUntilEpoch: times.epoch + 2 },
      fromEpoch: 'next',
      addNow: { epoch: times.epoch, services: [service(B, 20n)] },
      idempotencyKey: KEY,
    };
    const first = await api('POST', '/api/marketplace/plan/changes', request);
    expect(first).toMatchObject({ status: 200, body: { addedNow: { epoch: times.epoch, cost: String(20n * TRAC), txHash: expect.stringMatching(/^0x[0-9a-f]{64}$/) } } });
    const nonce = await sent();
    expect(await api('POST', '/api/marketplace/plan/changes', request)).toMatchObject({ status: 200, body: { addedNow: first.body.addedNow } });
    await buyer.tick();
    expect(await sent()).toBe(nonce);
    expect(await trac()).toBe(balance - 20n * TRAC);
    const budgets = await chain.getBudgets(subscriptionIdOf(NODE, times.epoch));
    expect(budgets.map((b) => [b.serviceId.toLowerCase(), b.value]).sort()).toEqual([[A.toLowerCase(), 100n * TRAC], [B.toLowerCase(), 20n * TRAC]].sort());
  });
});
