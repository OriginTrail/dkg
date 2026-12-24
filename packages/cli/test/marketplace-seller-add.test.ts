// SPDX-License-Identifier: Apache-2.0
/**
 * Adding a service under /api/marketplace against MockChainAdapter: a test
 * call and a service to add take the node-admin token and answer while
 * selling is off; a model alone, the running epoch or later, a Core node;
 * a pasted key goes to a new file for each addition, which only the node's
 * user reads, never into an answer or the config; the first service starts
 * selling once the node restarts, which the answer says, and the services
 * read lists it as waiting for that; a save that fails, or a chain without
 * the marketplace contracts, keeps no key, and a model added again leaves the
 * key a running service reads as it was; and the `dkg marketplace seller`
 * commands for each, with the key from the shell's environment.
 */
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { ethers } from 'ethers';
import { HubContractNotFoundError, MockChainAdapter, marketplaceChainOf, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { serviceIdOf } from '@origintrail-official/dkg-marketplace';
import { ApiClient } from '../src/api-client.js';
import { registerMarketplaceCommand } from '../src/commands/marketplace.js';
import { loadConfig, type DkgConfig } from '../src/config.js';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const SIGNER = new ethers.Wallet(`0x${'22'.repeat(32)}`);
const AGENT = ethers.getAddress(`0x${'0c'.repeat(20)}`);
const MODEL = 'urn:test:model:added';
const A = serviceIdOf(MODEL);
const KEY = ['synthetic', 'pasted', 'value', '42'].join('-');
const nodeAdmin = requestAuthentication({ kind: 'nodeOperator' });
const agentToken = requestAuthentication({ kind: 'agent', agentAddress: AGENT });
const SETUP = { kind: 'model', config: { model: MODEL, pricePerUnit: '10', backend: { kind: 'openai', baseUrl: 'https://gpu-1.example/v1', model: 'backend-model' } } };

let home: string;
let homeBefore: string | undefined;
let chain: MarketplaceChainAdapter | null;
let config: DkgConfig;
let epoch: number;

async function api(method: string, path: string, body?: unknown, authentication = nodeAdmin): Promise<{ status: number; body: any }> {
  const res: any = Object.assign(new EventEmitter(), { statusCode: 0, body: '', writableEnded: false });
  res.writeHead = (status: number) => { res.statusCode = status; };
  res.setHeader = () => undefined;
  res.end = (text: string) => { res.body = text; res.writableEnded = true; };
  const req: any = Object.assign(new EventEmitter(), { method, url: path });
  if (body !== undefined) req.__dkgPrebufferedBody = Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  const url = new URL(`http://127.0.0.1${path}`);
  await handleMarketplaceRoutes({
    req, res, url, path: url.pathname, config, network: null, actor: { authentication },
    agent: { marketplaceChain: () => chain, getSubscribedContextGraphs: () => new Map(), peerId: 'node-peer' },
    opWallets: { wallets: [{ address: SIGNER.address }] },
  } as unknown as RequestContext);
  return { status: res.statusCode, body: res.body ? JSON.parse(res.body) : undefined };
}

/** The key file the saved config names for the service added. */
async function savedKeyFile(): Promise<string> {
  const saved = JSON.parse(await readFile(join(home, 'config.json'), 'utf8')) as { marketplace?: { seller?: { services?: Array<{ model: string; backend: { apiKeyFile?: string } }> } } };
  const file = saved.marketplace?.seller?.services?.find((s) => s.model === MODEL)?.backend.apiKeyFile;
  if (file === undefined) throw new Error('the saved config names no key file for the service');
  return file;
}

/** The files in the folder pasted keys go to: none when it is missing. */
async function keyFiles(): Promise<string[]> {
  try {
    return (await readdir(join(home, 'marketplace', 'backend-keys'))).sort();
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return [];
    throw err;
  }
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'marketplace-seller-add-home-'));
  homeBefore = process.env.DKG_HOME;
  process.env.DKG_HOME = home;
  const mock = new MockChainAdapter('mock:31337', SIGNER.address);
  await mock.ensureProfile();
  chain = marketplaceChainOf(mock)!;
  epoch = (await chain.getEpochTimes()).epoch;
  config = { nodeRole: 'core', marketplace: { enabled: false } } as unknown as DkgConfig;
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  if (homeBefore === undefined) delete process.env.DKG_HOME;
  else process.env.DKG_HOME = homeBefore;
  await rm(home, { recursive: true, force: true });
});

describe('a test call', () => {
  it('needs the node-admin token, answers while selling is off, and saves nothing', async () => {
    expect(await api('POST', '/api/marketplace/seller/offerings/test', { setup: SETUP }, agentToken)).toMatchObject({ status: 403, body: { code: 'NodeAdminRequired' } });
    const fetch = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'synthetic answer' } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }), { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    const answer = await api('POST', '/api/marketplace/seller/offerings/test', { setup: { ...SETUP, backendKey: KEY }, inputs: 'synthetic question' });
    expect(answer).toMatchObject({ status: 200, body: { ok: true, sample: 'synthetic answer', size: { tokens: 2 } } });
    expect(JSON.stringify(answer.body)).not.toContain(KEY);
    expect(await api('POST', '/api/marketplace/seller/offerings/test', { setup: { kind: 'catalog-query' } })).toMatchObject({ status: 400, body: { code: 'InvalidRequest' } });
    expect(await api('POST', '/api/marketplace/seller/offerings/test', 'not json')).toMatchObject({ status: 400, body: { error: 'the body must be a JSON object' } });
    await expect(stat(join(home, 'config.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(home, 'marketplace'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('adding a service', () => {
  it.each(['implicit', 'explicit'])('saves a new service from the current epoch (%s)', async mode => {
    const request = mode === 'implicit' ? { setup: SETUP } : { setup: SETUP, fromEpoch: epoch };
    expect(await api('POST', '/api/marketplace/seller/offerings', request))
      .toMatchObject({ status: 200, body: { waitsForRestart: true, restartNeeded: true } });
    const saved = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
    expect(saved.marketplace.seller.services[0].listFromEpoch).toBe(epoch);
    expect(await api('POST', '/api/marketplace/seller/offerings', request)).toMatchObject({ status: 400 });
  });

  it('saves it with its key in a file only the node reads, starts selling once the node restarts, and lists it as waiting till then', async () => {
    const answer = await api('POST', '/api/marketplace/seller/offerings', { setup: { ...SETUP, backendKey: KEY }, fromEpoch: epoch + 1 });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ serviceId: A, kind: 'model', listing: null, waitsForRestart: true, restartNeeded: true, backend: { host: 'gpu-1.example' } });
    expect(JSON.stringify(answer.body)).not.toContain(KEY);
    // A new file for this addition, in the folder for pasted keys, named for the service.
    const keyFile = await savedKeyFile();
    expect(dirname(keyFile)).toBe(join(home, 'marketplace', 'backend-keys'));
    expect(basename(keyFile)).toMatch(new RegExp(`^${A}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.key$`));
    expect(await readFile(keyFile, 'utf8')).toBe(`${KEY}\n`);
    expect((await stat(keyFile)).mode & 0o777).toBe(0o600);
    const saved = JSON.parse(await readFile(join(home, 'config.json'), 'utf8')) as DkgConfig;
    expect(saved.marketplace).toEqual({
      enabled: false,
      seller: { enabled: true, services: [{ ...SETUP.config, listFromEpoch: epoch + 1, backend: { ...SETUP.config.backend, apiKeyFile: keyFile } }] },
    });
    expect(JSON.stringify(saved)).not.toContain(KEY);
    // Selling is off until the node restarts: the services read lists the service as waiting, and the status says so.
    expect(await api('GET', '/api/marketplace/seller/offerings', undefined, agentToken)).toMatchObject({ status: 200, body: { epoch, services: [{ serviceId: A, waitsForRestart: true }] } });
    expect((await api('GET', '/api/marketplace/status')).body).toMatchObject({ selling: false, restartNeeded: true, pendingSettings: { selling: true } });
    // The same model again is refused as the node's settings check refuses it.
    expect(await api('POST', '/api/marketplace/seller/offerings', { setup: SETUP, fromEpoch: epoch + 1 })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/listed twice/) } });
  });

  it('refuses a pasted key that no header can carry, quoting it nowhere, and keeps none', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const backendKey = 'synthetic\nkey-0123';
    for (const [path, body] of [
      ['/api/marketplace/seller/offerings/test', { setup: { ...SETUP, backendKey } }],
      ['/api/marketplace/seller/offerings', { setup: { ...SETUP, backendKey }, fromEpoch: epoch + 1 }],
    ] as const) {
      const answer = await api('POST', path, body);
      expect(answer).toMatchObject({ status: 400, body: { code: 'InvalidRequest' } });
      expect(JSON.stringify(answer.body)).not.toContain('key-0123');
    }
    expect(fetch).not.toHaveBeenCalled();
    await expect(stat(join(home, 'config.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(stat(join(home, 'marketplace'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('refuses a caller without the node-admin token, an Edge node, a past epoch, a node without a chain, and other kinds', async () => {
    expect(await api('POST', '/api/marketplace/seller/offerings', { setup: SETUP, fromEpoch: epoch + 1 }, agentToken)).toMatchObject({ status: 403 });
    expect(await api('POST', '/api/marketplace/seller/offerings', { setup: SETUP, fromEpoch: epoch - 1 })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/running epoch/) } });
    expect(await api('POST', '/api/marketplace/seller/offerings', { setup: { kind: 'graph-operation', config: {} }, fromEpoch: epoch + 1 })).toMatchObject({ status: 400 });
    expect(await api('POST', '/api/marketplace/seller/offerings', { setup: { ...SETUP, config: { ...SETUP.config, pricePerUnit: '0' } }, fromEpoch: epoch + 1 })).toMatchObject({ status: 400, body: { error: expect.stringMatching(/pricePerUnit/) } });
    // A provenance an offer cannot carry, with a key pasted: refused before anything is kept.
    for (const provenance of ['upstream-clamed', 'self-reported', 7]) {
      expect(await api('POST', '/api/marketplace/seller/offerings', { setup: { ...SETUP, config: { ...SETUP.config, provenance }, backendKey: KEY }, fromEpoch: epoch + 1 }))
        .toMatchObject({ status: 400, body: { code: 'InvalidRequest', error: expect.stringMatching(/provenance must be weights-pinned or upstream-claimed/) } });
    }
    expect(await keyFiles()).toEqual([]);
    config = { nodeRole: 'edge', marketplace: { enabled: false } } as unknown as DkgConfig;
    expect(await api('POST', '/api/marketplace/seller/offerings', { setup: SETUP, fromEpoch: epoch + 1 })).toMatchObject({ status: 409, body: { code: 'NotCoreNode' } });
    config = { nodeRole: 'core', marketplace: { enabled: false } } as unknown as DkgConfig;
    chain = null;
    expect(await api('POST', '/api/marketplace/seller/offerings', { setup: SETUP, fromEpoch: epoch + 1 })).toMatchObject({ status: 503, body: { code: 'MarketplaceOff' } });
    await expect(stat(join(home, 'config.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps nothing on a chain that reads its epoch but has no marketplace contracts', async () => {
    const saved = `${JSON.stringify(config)}\n`;
    await writeFile(join(home, 'config.json'), saved);
    const contracts = vi.spyOn(chain!, 'getMarketplaceContracts')
      .mockRejectedValue(new HubContractNotFoundError('ServiceSubscriptions', '0x0000000000000000000000000000000000000001'));
    expect(await api('POST', '/api/marketplace/seller/offerings', { setup: { ...SETUP, backendKey: KEY }, fromEpoch: epoch + 1 }))
      .toMatchObject({ status: 503, body: { code: 'MarketplaceOff', error: 'The chain has no marketplace contracts' } });
    expect(contracts).toHaveBeenCalled();
    expect(await readFile(join(home, 'config.json'), 'utf8')).toBe(saved);
    await expect(stat(join(home, 'marketplace'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(config.marketplace).toEqual({ enabled: false });
  });

  it('keeps no key when the config is not saved, whether it cannot be read or cannot be written', async () => {
    const add = () => api('POST', '/api/marketplace/seller/offerings', { setup: { ...SETUP, backendKey: KEY }, fromEpoch: epoch + 1 });
    // The config's file cannot be read: its place is a folder. Nothing is written, the key included.
    await rm(home, { recursive: true, force: true });
    await mkdir(join(home, 'config.json'), { recursive: true });
    const unread = await add();
    expect(unread.status).toBe(500);
    expect(JSON.stringify(unread.body)).not.toContain(KEY);
    expect(await keyFiles()).toEqual([]);
    // It reads, but no file can be made beside it: the key, kept first in a folder of its own, goes again.
    await rm(join(home, 'config.json'), { recursive: true });
    await writeFile(join(home, 'config.json'), `${JSON.stringify(config)}\n`);
    await mkdir(join(home, 'marketplace', 'backend-keys'), { recursive: true });
    await chmod(home, 0o500);
    try {
      const unwritten = await add();
      expect(unwritten.status).toBe(500);
      expect(JSON.stringify(unwritten.body)).not.toContain(KEY);
    } finally {
      await chmod(home, 0o700);
    }
    expect(await keyFiles()).toEqual([]);
    expect(config.marketplace).toEqual({ enabled: false });
  });

  it('leaves the key a running service reads as it was when its model is added again after leaving the saved config, whether the save fails or not', async () => {
    const otherKey = ['synthetic', 'pasted', 'value', '43'].join('-');
    const add = (backendKey: string) => api('POST', '/api/marketplace/seller/offerings', { setup: { ...SETUP, backendKey }, fromEpoch: epoch + 1 });
    expect((await add(KEY)).status).toBe(200);
    const running = await savedKeyFile();
    // The node serves the service, reading its key from that file at each call; its entry then leaves config.json by hand, with no restart.
    await writeFile(join(home, 'config.json'), `${JSON.stringify({ nodeRole: 'core', marketplace: { enabled: false } })}\n`);
    // The same model added again with another key, and the config cannot be written: no file of this addition is kept.
    await chmod(home, 0o500);
    try {
      expect((await add(otherKey)).status).toBe(500);
    } finally {
      await chmod(home, 0o700);
    }
    expect(await readFile(running, 'utf8')).toBe(`${KEY}\n`);
    expect(await keyFiles()).toEqual([basename(running)]);
    // Added again and saved: the new entry names a file of its own.
    expect((await add(otherKey)).status).toBe(200);
    const added = await savedKeyFile();
    expect(added).not.toBe(running);
    expect(await readFile(added, 'utf8')).toBe(`${otherKey}\n`);
    expect((await stat(added)).mode & 0o777).toBe(0o600);
    expect(await readFile(running, 'utf8')).toBe(`${KEY}\n`);
  });

  it('replaces a config already saved with a file written whole, as the settings routes do, keeping what a separate command saved in it', async () => {
    // `dkg subscribe --save`, say, run in its own process: the running node's config has not seen it.
    await writeFile(join(home, 'config.json'), `${JSON.stringify({ ...config, contextGraphs: ['saved-by-a-command'] })}\n`);
    const before = await stat(join(home, 'config.json'));
    expect(await api('POST', '/api/marketplace/seller/offerings', { setup: SETUP, fromEpoch: epoch + 1 })).toMatchObject({ status: 200 });
    expect((await stat(join(home, 'config.json'))).ino).not.toBe(before.ino);
    const saved = JSON.parse(await readFile(join(home, 'config.json'), 'utf8')) as DkgConfig;
    expect(saved.marketplace).toMatchObject({ seller: { enabled: true, services: [{ model: SETUP.config.model, listFromEpoch: epoch + 1 }] } });
    expect(saved.contextGraphs).toEqual(['saved-by-a-command']);
    expect(config.contextGraphs).toBeUndefined();
  });

  it("adds the service to the marketplace block the config file holds, keeping what was edited into it since the node read it", async () => {
    // Buying turned on by hand in config.json before the node restarts: the running node has not seen it.
    await writeFile(join(home, 'config.json'), `${JSON.stringify({ ...config, marketplace: { enabled: true, buyerWallet: SIGNER.address } })}\n`);
    expect(await api('POST', '/api/marketplace/seller/offerings', { setup: SETUP, fromEpoch: epoch + 1 })).toMatchObject({ status: 200, body: { restartNeeded: true } });
    const saved = JSON.parse(await readFile(join(home, 'config.json'), 'utf8')) as DkgConfig;
    expect(saved.marketplace).toEqual({
      enabled: true,
      buyerWallet: SIGNER.address,
      seller: { enabled: true, services: [{ ...SETUP.config, listFromEpoch: epoch + 1 }] },
    });
    expect((await api('GET', '/api/marketplace/status')).body).toMatchObject({ buying: false, selling: false, restartNeeded: true, pendingSettings: { buying: true, selling: true } });
  });

  it('adds the service to the config the node runs with when there is no config file to start from, keeping its settings', async () => {
    // A node whose config file was removed while it runs: the save writes its settings back, not the block alone.
    const settings = { nodeRole: 'core', name: 'running-node', networkConfig: 'testnet', listenPort: 9300, contextGraphs: ['running-graph'] };
    config = { ...config, ...settings } as DkgConfig;
    expect(await api('POST', '/api/marketplace/seller/offerings', { setup: SETUP, fromEpoch: epoch + 1 })).toMatchObject({ status: 200 });
    const marketplace = { enabled: false, seller: { enabled: true, services: [{ ...SETUP.config, listFromEpoch: epoch + 1 }] } };
    expect(JSON.parse(await readFile(join(home, 'config.json'), 'utf8'))).toEqual({ ...settings, marketplace });
    // As the node reads it when it restarts: the Core node it was, not an Edge node with the defaults.
    expect(await loadConfig()).toMatchObject({ ...settings, marketplace });
  });
});

describe('dkg marketplace seller', () => {
  it('sends a test call and a service to add from a file, with the key from the shell', async () => {
    const calls: unknown[][] = [];
    vi.spyOn(ApiClient, 'connect').mockResolvedValue({
      marketplace: async (...args: unknown[]) => { calls.push(args); return { ok: true }; },
    } as unknown as ApiClient);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const file = join(home, 'service.json');
    await writeFile(file, JSON.stringify({ setup: SETUP, fromEpoch: 9 }));
    process.env.TEST_SELLER_ADD_KEY = KEY;
    const run = async (...argv: string[]) => {
      const program = new Command();
      program.exitOverride();
      registerMarketplaceCommand(program);
      await program.parseAsync(['node', 'dkg', 'marketplace', 'seller', ...argv]);
    };
    await run('test-service', file);
    await run('add-service', file, '--backend-key-env', 'TEST_SELLER_ADD_KEY');
    delete process.env.TEST_SELLER_ADD_KEY;
    expect(calls).toEqual([
      ['POST', '/seller/offerings/test', { setup: SETUP, fromEpoch: 9 }],
      ['POST', '/seller/offerings', { setup: { ...SETUP, backendKey: KEY }, fromEpoch: 9 }],
    ]);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(process, 'exit').mockImplementation(((code: number) => { throw new Error(`exit ${code}`); }) as typeof process.exit);
    await expect(run('add-service', file, '--backend-key-env', 'TEST_SELLER_ADD_KEY')).rejects.toThrow('exit 1');
    expect(errors).toHaveBeenCalledWith('TEST_SELLER_ADD_KEY is not set');
  });
});
