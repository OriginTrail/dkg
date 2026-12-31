// SPDX-License-Identifier: Apache-2.0

/**
 * Four small routes of the status group: the folder this machine offers for a
 * new workspace, the connected integrations, the integrations of the public
 * registry, and the addresses of the node's wallets.
 *
 * In-process route calls; the registry is a local server.
 */

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isPublicPath } from '../src/auth.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { handleStatusRoutes } from '../src/daemon/routes/status.js';
import { baseIntegrationEntry } from './_helpers/integration-entry-fixtures.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

describe('small status routes', () => {
  const cleanups: Array<() => Promise<void> | void> = [];
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    while (cleanups.length > 0) await cleanups.pop()!();
  });

  async function listen(handler: RequestListener): Promise<string> {
    const server: Server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  /** Answers GET requests as the daemon does, once a request has passed authentication. */
  async function statusRoutes(context: Partial<Record<keyof RequestContext, unknown>> = {}) {
    const base = await listen(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      await handleStatusRoutes({
        req, res, url, path: url.pathname, network: null,
        config: { name: 'small-status-routes', nodeRole: 'edge' },
        opWallets: { wallets: [] },
        authentication: requestAuthentication({ kind: 'nodeOperator' }),
        ...context,
      } as unknown as RequestContext);
    });
    return async (path: string) => {
      const response = await fetch(`${base}${path}`);
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
  }

  it('asks for a token for each of them', () => {
    const paths = ['/api/host/info', '/api/integrations', '/api/integrations/registry', '/api/wallet', '/api/wallets'];
    expect(paths.filter((path) => isPublicPath('GET', path))).toEqual([]);
  });

  describe('GET /api/host/info', () => {
    it.each([
      ['code before dev', ['dev', 'code'], 'code'],
      ['projects when it is the only one', ['projects'], 'projects'],
      ['the home folder when there is none', [], ''],
    ])('offers %s for a new workspace', async (_what, folders, expected) => {
      const home = mkdtempSync(join(tmpdir(), 'dkg-host-info-'));
      cleanups.push(() => rmSync(home, { recursive: true, force: true }));
      for (const folder of folders) mkdirSync(join(home, folder));
      vi.stubEnv('HOME', home);
      vi.stubEnv('USERPROFILE', home);
      const get = await statusRoutes();

      expect(await get('/api/host/info')).toEqual({
        status: 200,
        body: {
          homedir: home,
          hostname: hostname(),
          username: userInfo().username,
          platform: process.platform,
          defaultWorkspaceParent: expected ? `${home}/${expected}` : home,
        },
      });
    });
  });

  it('GET /api/integrations tells which integrations are connected, with the skills and context graphs', async () => {
    const skills = [{ name: 'summarize' }];
    const contextGraphs = [{ id: 'devnet-test' }];
    const get = await statusRoutes({
      agent: { findSkills: async () => skills, listContextGraphs: async () => contextGraphs },
      config: { name: 'small-status-routes', nodeRole: 'edge', localAgentIntegrations: { openclaw: { id: 'openclaw', enabled: true } } },
    });

    const { status, body } = await get('/api/integrations');

    expect(status).toBe(200);
    expect(body).toMatchObject({ skills, contextGraphs });
    const enabled = Object.fromEntries(body.adapters.map((adapter: { id: string; enabled: boolean }) => [adapter.id, adapter.enabled]));
    expect(enabled).toMatchObject({ openclaw: true, hermes: false });
    // The short list names the same integrations as the full one, in the same order.
    expect(body.localAgentIntegrations).toMatchObject(body.adapters);
    expect(Object.keys(body.adapters[0]).sort()).toEqual(['capabilities', 'description', 'enabled', 'id', 'name', 'status']);
  });

  // The daemon keeps the list for the whole process, so this is one test with its steps in order.
  it('GET /api/integrations/registry lists the entries by trust, and asks the registry again after five minutes', async () => {
    const entry = (slug: string, trustTier: string) => ({ ...baseIntegrationEntry, slug, name: slug, trustTier });
    const entries: Record<string, unknown> = {
      first: entry('first', 'community'), second: entry('second', 'verified'), third: entry('third', 'featured'),
      broken: { slug: 'broken' },
    };
    let reachable = false;
    let lists = 0;
    const registry = await listen((req, res) => {
      if (req.url === '/index') lists += 1;
      const slug = /^\/entries\/(.+)\.json$/.exec(req.url ?? '')?.[1];
      const names = [...Object.keys(entries), 'TEMPLATE'].map((name) => ({ name: `${name}.json`, type: 'file' }));
      const body = req.url === '/index' ? [...names, { name: 'docs.json', type: 'dir' }] : slug && entries[slug];
      res.writeHead(!reachable ? 503 : body ? 200 : 404, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body ?? {}));
    });
    vi.stubEnv('DKG_REGISTRY_INDEX_URL', `${registry}/index`);
    vi.stubEnv('DKG_REGISTRY_RAW_BASE', `${registry}/entries`);
    const get = await statusRoutes();
    const slugs = async (query = '') => (await get(`/api/integrations/registry${query}`)).body.entries.map((item: { slug: string }) => item.slug);

    expect(await get('/api/integrations/registry')).toEqual({
      status: 502, body: { error: expect.stringContaining('registry fetch failed: Failed to list registry entries: 503') },
    });

    reachable = true;
    const { status, body } = await get('/api/integrations/registry');
    expect(status).toBe(200);
    expect(body).toMatchObject({ tier: 'community', failures: [{ slug: 'broken', error: expect.stringContaining('does not match the expected shape') }] });
    expect(body.entries[1]).toEqual({
      slug: 'second', name: 'second', trustTier: 'verified', description: baseIntegrationEntry.description,
      memoryLayers: ['WM'], installKind: 'cli', repo: baseIntegrationEntry.repo,
      maintainer: baseIntegrationEntry.maintainer.github, targetAgents: [],
    });

    // From here on it answers from what it has, also while the registry can't be reached.
    reachable = false;
    expect(await slugs()).toEqual(['first', 'second', 'third']);
    expect(await slugs('?tier=verified')).toEqual(['second', 'third']);
    expect(await slugs('?tier=FEATURED')).toEqual(['third']);
    expect(await slugs('?tier=unknown')).toEqual(['first', 'second', 'third']);
    expect(lists).toBe(2);

    reachable = true;
    delete entries.broken;
    entries.fourth = entry('fourth', 'verified');
    vi.useFakeTimers({ toFake: ['Date'], now: body.fetchedAt + 5 * 60_000 });
    expect(await slugs('?tier=verified')).toEqual(['fourth', 'second', 'third']);
    expect(lists).toBe(3);
  });

  it.each(['/api/wallet', '/api/wallets'])('GET %s names the addresses of the wallets and the chain, and nothing else', async (path) => {
    const wallets = [`0x${'01'.repeat(20)}`, `0x${'02'.repeat(20)}`];
    const get = await statusRoutes({
      opWallets: { wallets: wallets.map((address) => ({ address, privateKey: 'stays on the node' })) },
      config: {
        name: 'small-status-routes', nodeRole: 'edge',
        chain: { type: 'evm', rpcUrl: 'http://127.0.0.1:9', hubAddress: `0x${'ab'.repeat(20)}`, chainId: 'evm:31337' },
      },
    });

    expect(await get(path)).toEqual({ status: 200, body: { wallets, chainId: 'evm:31337' } });
  });
});
