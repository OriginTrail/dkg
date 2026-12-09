// SPDX-License-Identifier: Apache-2.0
/**
 * `POST /api/marketplace/plan/changes` and `GET /api/marketplace/plan/schedule`
 * against MockChainAdapter: a change needs the node-admin token and saves a
 * plan from an epoch after the running one, paying nothing now; it adds to
 * the running epoch only what it names, once per key, and only with one,
 * refusing an addition without a key as a bad request; its refusals map to
 * their statuses, a plan it cannot write after an addition as retryable, and
 * an addition whose answer it cannot record too, naming its transaction; the
 * schedule reads with any valid token; `PUT /plan` saves a plan in force at
 * once, as before, whatever `fromEpoch` its body carries; and `dkg marketplace
 * plan set` saves through the change from the next epoch, and refuses
 * `--add-now` without `--key` before reading a file or sending anything.
 */
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { ethers } from 'ethers';
import { MockChainAdapter, marketplaceChainOf, subscriptionIdOf, type EpochTimes, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { Buyer, BuyerStore, Journal } from '@origintrail-official/dkg-marketplace';
import { ApiClient } from '../src/api-client.js';
import { registerMarketplaceCommand } from '../src/commands/marketplace.js';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const TRAC = 10n ** 18n;
const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const OTHER = ethers.getAddress(`0x${'0c'.repeat(20)}`);
const A = `0x${'0a'.repeat(32)}`;
const B = `0x${'0b'.repeat(32)}`;
const KEY = '7d1f0c64-2b9e-4f5a-9c3d-1e2f3a4b5c6d';
const service = (serviceId: string, trac: bigint) => ({ serviceId, serviceClass: 'inference', value: String(trac * TRAC), maxPricePerUnit: '1000' });
const plan = { services: [service(A, 10n)], source: { kind: 'wallet' }, renew: true, renewUntilEpoch: 30 };
const admin = requestAuthentication({ kind: 'nodeOperator' });
const agent = requestAuthentication({ kind: 'agent', agentAddress: OTHER });

let dir: string;
let chain: MarketplaceChainAdapter;
let buyer: Buyer | undefined;
let times: EpochTimes;

async function api(method: string, path: string, body?: unknown, authentication = admin): Promise<{ status: number; body: any }> {
  const res: any = Object.assign(new EventEmitter(), { statusCode: 0, body: '' });
  res.writeHead = (status: number) => { res.statusCode = status; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; };
  const req: any = Object.assign(new EventEmitter(), { method, url: path });
  if (body !== undefined) req.__dkgPrebufferedBody = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const url = new URL(`http://127.0.0.1${path}`);
  await handleMarketplaceRoutes({ req, res, url, path: url.pathname, marketplace: buyer, actor: { authentication } } as unknown as RequestContext);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
}

const change = (body: unknown, authentication = admin) => api('POST', '/api/marketplace/plan/changes', body, authentication);
const funded = (epoch: number) => chain.subscriptionExists(subscriptionIdOf(SIGNER.address, epoch));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'marketplace-route-plan-changes-'));
  chain = marketplaceChainOf(new MockChainAdapter('mock:31337', SIGNER.address))!;
  buyer = new Buyer({ chain, store: new BuyerStore(dir), config: { enabled: true, buyerWallet: SIGNER.address, prefundLeadSeconds: 7_200, tickSeconds: 300 } });
  times = await chain.getEpochTimes();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('POST /api/marketplace/plan/changes', () => {
  it('needs the node-admin token', async () => {
    expect(await change({ plan, fromEpoch: 'next' }, agent)).toMatchObject({ status: 403, body: { code: 'NodeAdminRequired' } });
    expect(await readFile(join(dir, 'plan.json'), 'utf8').catch(() => null)).toBeNull();
  });

  it('saves a plan from the next epoch, paying nothing for the running one, and GET /plan and the schedule show it', async () => {
    const saved = await change({ plan, fromEpoch: 'next' });
    expect(saved).toMatchObject({
      status: 200,
      body: {
        fromEpoch: times.epoch + 1,
        plan: { fromEpoch: times.epoch + 1, renew: true, renewUntilEpoch: 30, next: { epoch: times.epoch + 1, at: times.endsAt - 7_200 } },
        schedule: { epoch: times.epoch, fromEpoch: times.epoch + 1, renew: true, renewUntilEpoch: 30 },
      },
    });
    expect(saved.body).not.toHaveProperty('addedNow');
    await buyer!.tick();
    expect(await funded(times.epoch)).toBe(false);
    expect((await api('GET', '/api/marketplace/plan', undefined, agent)).body).toMatchObject({ fromEpoch: times.epoch + 1 });
    const schedule = await api('GET', '/api/marketplace/plan/schedule', undefined, agent);
    expect(schedule).toMatchObject({ status: 200, body: saved.body.schedule });
    expect(schedule.body.steps.map((s: { fromEpoch: number; state: string }) => [s.fromEpoch, s.state])).toEqual([[times.epoch + 1, 'scheduled'], [31, 'none']]);
  });

  it('adds to the running epoch only what it names, once per key, and only with a key', async () => {
    expect((await api('POST', '/api/marketplace/subscriptions', { epoch: 'current', source: { kind: 'wallet' }, services: [service(A, 10n)] })).status).toBe(200);
    const topUps = vi.spyOn(chain, 'topUpFromWallet');
    const request = { plan: { ...plan, services: [service(A, 10n), service(B, 5n)] }, fromEpoch: 'next', addNow: { epoch: times.epoch, services: [service(B, 5n)] }, idempotencyKey: KEY };
    const first = await change(request);
    expect(first).toMatchObject({ status: 200, body: { addedNow: { epoch: times.epoch, cost: String(5n * TRAC), costTrac: '5.0' } } });
    expect(await change(request)).toMatchObject({ status: 200, body: { addedNow: first.body.addedNow } });
    expect(topUps).toHaveBeenCalledTimes(1);
    // Without a key it is refused before anything is sent: a retry of it could not tell it from a second addition.
    expect(await change({ plan: request.plan, fromEpoch: request.fromEpoch, addNow: request.addNow })).toEqual({
      status: 400, body: { error: 'IdempotencyKeyRequired()', code: 'IdempotencyKeyRequired', retryable: false },
    });
    expect(topUps).toHaveBeenCalledTimes(1);
  });

  it('maps its refusals: the running epoch as a conflict, a bad body as 400, a plan it cannot write as retryable', async () => {
    expect(await change({ plan, fromEpoch: times.epoch })).toEqual({
      status: 409, body: { error: `PlanStartsInRunningEpoch(${times.epoch})`, code: 'PlanStartsInRunningEpoch', args: [String(times.epoch)], retryable: false },
    });
    expect(await change({ plan, fromEpoch: 'next', addNow: { epoch: times.epoch + 1, services: [service(B, 1n)] }, idempotencyKey: KEY }))
      .toMatchObject({ status: 409, body: { code: 'EpochStarted', args: [String(times.epoch + 1)], retryable: false } });
    expect(await change({ plan, fromEpoch: 'someday' })).toMatchObject({ status: 400, body: { code: 'InvalidRequest', error: 'fromEpoch must be next or an epoch number' } });
    expect(await change('not json')).toMatchObject({ status: 400, body: { code: 'InvalidRequest' } });
    expect((await change({ plan, fromEpoch: 'next', addNow: { epoch: 'current', services: [service(B, 1n)] }, idempotencyKey: KEY })).body).toMatchObject({ code: 'SubscriptionNotFound' });
    vi.spyOn(buyer!.store, 'writePlan').mockRejectedValueOnce(new Error('ENOSPC: no space left on device'));
    expect(await change({ plan, fromEpoch: 'next' })).toEqual({ status: 503, body: { error: 'PlanNotSaved()', code: 'PlanNotSaved', retryable: true } });
  });

  it('answers an addition it sent but could not record as retryable, naming its transaction, and a retry with its key saves the plan, paying nothing twice', async () => {
    expect((await api('POST', '/api/marketplace/subscriptions', { epoch: 'current', source: { kind: 'wallet' }, services: [service(A, 10n)] })).status).toBe(200);
    const topUps = vi.spyOn(chain, 'topUpFromWallet');
    // The top-ups' journal cannot take an answer, as a full disk would.
    const append = Journal.prototype.append;
    const journal = vi.spyOn(Journal.prototype, 'append').mockImplementation(function (this: Journal<unknown>, entry: unknown) {
      if ((entry as { type?: string }).type === 'done') return Promise.reject(new Error('ENOSPC: no space left on device'));
      return append.call(this, entry);
    });
    const request = { plan: { ...plan, services: [service(A, 10n), service(B, 5n)] }, fromEpoch: 'next', addNow: { epoch: times.epoch, services: [service(B, 5n)] }, idempotencyKey: KEY };
    const failed = await change(request);
    expect(failed).toMatchObject({ status: 503, body: { code: 'PlanNotSaved', args: [String(times.epoch), expect.stringMatching(/^0x[0-9a-f]+$/)], retryable: true } });
    expect(failed.body.error).toBe(`PlanNotSaved(${failed.body.args.join(', ')})`);
    expect(await readFile(join(dir, 'plan.json'), 'utf8').catch(() => null)).toBeNull();
    journal.mockRestore();
    expect(await change(request)).toMatchObject({ status: 200, body: { fromEpoch: times.epoch + 1, addedNow: { epoch: times.epoch, txHash: null, cost: String(5n * TRAC) } } });
    expect(topUps).toHaveBeenCalledTimes(1);
  });

  it('is refused while the marketplace is off, as every buyer route is', async () => {
    buyer = undefined;
    expect(await change({ plan, fromEpoch: 'next' })).toMatchObject({ status: 503, body: { code: 'MarketplaceOff' } });
    expect(await api('GET', '/api/marketplace/plan/schedule')).toMatchObject({ status: 503, body: { code: 'MarketplaceOff' } });
  });
});

describe('GET /api/marketplace/plan/schedule', () => {
  it('answers an empty schedule without a plan', async () => {
    expect(await api('GET', '/api/marketplace/plan/schedule', undefined, agent)).toEqual({
      status: 200, body: { epoch: times.epoch, fromEpoch: null, renew: false, renewUntilEpoch: null, steps: [], sourceHolds: null },
    });
  });
});

describe('PUT /api/marketplace/plan', () => {
  it('saves a plan in force at once, as before, whatever fromEpoch its body carries', async () => {
    const put = await api('PUT', '/api/marketplace/plan', { ...plan, fromEpoch: times.epoch + 5 });
    expect(put.status).toBe(200);
    expect(put.body).not.toHaveProperty('fromEpoch');
    expect(JSON.parse(await readFile(join(dir, 'plan.json'), 'utf8'))).not.toHaveProperty('fromEpoch');
    await buyer!.tick();
    expect(await funded(times.epoch)).toBe(true);
  });
});

describe('dkg marketplace plan', () => {
  it('saves a plan from the next epoch, adds now only when asked, and reads the schedule', async () => {
    const calls: unknown[][] = [];
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({
      marketplace: async (...args: unknown[]) => { calls.push(args); return { ok: true }; },
    } as unknown as ApiClient);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const run = async (...argv: string[]) => {
      const program = new Command();
      program.exitOverride();
      registerMarketplaceCommand(program);
      await program.parseAsync(['node', 'dkg', 'marketplace', 'plan', ...argv]);
    };
    const planFile = join(dir, 'plan-file.json');
    const addFile = join(dir, 'add-now.json');
    await writeFile(planFile, JSON.stringify(plan));
    await writeFile(addFile, JSON.stringify({ services: [service(B, 1n)] }));
    await run('set', planFile);
    await run('set', planFile, '--from', '12', '--add-now', addFile, '--key', KEY);
    // An empty key, as an empty shell variable gives it, is sent for the node to refuse, not dropped.
    await run('set', planFile, '--add-now', addFile, '--key', '');
    // No key at all: refused before either file is read (these do not exist) or anything is sent.
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => { throw new Error('exit:1'); }) as typeof process.exit);
    await expect(run('set', join(dir, 'missing-plan.json'), '--add-now', join(dir, 'missing-add-now.json'))).rejects.toThrow('exit:1');
    expect(exit).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledWith(expect.stringMatching(/^--add-now needs --key/));
    exit.mockRestore();
    await run('schedule');
    expect(calls).toEqual([
      ['POST', '/plan/changes', { plan, fromEpoch: 'next' }],
      ['POST', '/plan/changes', { plan, fromEpoch: '12', addNow: { epoch: 'current', services: [service(B, 1n)] }, idempotencyKey: KEY }],
      ['POST', '/plan/changes', { plan, fromEpoch: 'next', addNow: { epoch: 'current', services: [service(B, 1n)] }, idempotencyKey: '' }],
      ['GET', '/plan/schedule', undefined],
    ]);
  });
});
