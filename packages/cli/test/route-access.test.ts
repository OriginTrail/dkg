// SPDX-License-Identifier: Apache-2.0
//
// The table of who may call which daemon route (src/daemon/route-access.ts):
// it knows every route in the sources, and the daemon follows it.

import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { isPublicPath, type AllowedHttpAuthentication } from '../src/auth.js';
import { dispatchDaemonRequest } from '../src/daemon/dispatch-daemon-request.js';
import type { HandleRequestInput } from '../src/daemon/handle-request.js';
import { ROUTE_ACCESS, admitRoute, arePluginRoutes, hasRouteFor, routeAccessRow, type PluginRouteAccess } from '../src/daemon/route-access.js';
import { isMarketplaceGatewayRoute } from '../src/daemon/routes/marketplace-gateway-paths.js';
import { routeSourceFiles, routesOf, type FoundRoute } from './_helpers/daemon-routes.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const ADDRESS = `0x${'a1'.repeat(20)}`;
const AGENT = requestAuthentication({ kind: 'agent', agentAddress: ADDRESS });
const OPERATORS = [
  ['the node operator', requestAuthentication({ kind: 'nodeOperator' })],
  ['a configured operator address', requestAuthentication({ kind: 'operatorAgent', agentAddress: ADDRESS })],
  ['a caller while authentication is off', requestAuthentication({ kind: 'anonymous', mode: 'disabled' })],
] as const;
const METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'];

const ROUTES = ROUTE_ACCESS.flatMap((row) => row.methods.split(' ').map((method) => ({
  method, row, sample: row.path.replace(/:\w+/g, 'x').replace(/\*$/, 'x'),
})));

function fakeRes() {
  const answer = {
    statusCode: 0, body: undefined as Record<string, unknown> | undefined, writableEnded: false, headersSent: false,
    writeHead(status: number) { answer.statusCode = status; answer.headersSent = true; return answer; },
    setHeader() { return answer; },
    once() { return answer; },
    end(text?: string) { answer.body = text ? JSON.parse(text) : undefined; answer.writableEnded = true; return answer; },
  };
  return answer;
}

function admitted(authentication: AllowedHttpAuthentication, method: string, path: string) {
  const res = fakeRes();
  const passed = admitRoute(authentication, method, path, res as never);
  return { passed, status: res.statusCode, body: res.body };
}

describe('the route table and the routes of the daemon', () => {
  /** Conditions the sources hold on parts of a path that make no route of their own. */
  const NO_ROUTE = new Set([
    // One pattern for two routes: POST needs its `/limits`, DELETE comes without.
    'POST /api/marketplace/accounts/x/buyers/x',
    'DELETE /api/marketplace/accounts/x/buyers/x/limits',
    // The start of every marketplace path.
    'undefined /api/marketplace',
  ]);

  function hasRow({ method, path, family }: FoundRoute): boolean {
    if (family) return ROUTE_ACCESS.some((row) => row.path.startsWith(path));
    const layers = path.includes('/?/') ? ['wm', 'swm', 'vm'] : [''];
    return layers.some((layer) => (method ? [method] : METHODS).some((m) => routeAccessRow(m, path.replace('?', layer))));
  }

  const found = routeSourceFiles().flatMap((file) => routesOf(file));

  it('has a row for every route in the sources', () => {
    expect(found.length).toBeGreaterThan(250);
    const missing = found.filter((route) => !hasRow(route) && !NO_ROUTE.has(`${route.method} ${route.path}`));
    expect(missing.map(({ method, path, where }) => `${method ?? 'any method'} ${path} (${where}) has no row in src/daemon/route-access.ts`)).toEqual([]);
  });

  it.each([
    ["if (req.method === 'POST' && path === '/api/new-route') {}", 'POST', '/api/new-route'],
    ["if (path !== '/api/new-route' || req.method !== 'PUT') return;", 'PUT', '/api/new-route'],
    ["if (req.method === 'GET' && path.startsWith('/api/new/')) {}", 'GET', '/api/new/x'],
    ["const m = path.match(/^\\/api\\/new\\/([^/]+)\\/part$/); if (req.method === 'DELETE' && m) {}", 'DELETE', '/api/new/x/part'],
    ["const PREFIX = '/api/new'; if (req.method === 'GET' && path === `${PREFIX}/part`) {}", 'GET', '/api/new/part'],
    ["const ROUTES = { one: { method: 'POST', path: '/api/new-route' } };", 'POST', '/api/new-route'],
  ])('notices a route without a row: %s', (source, method, path) => {
    const [route, ...others] = routesOf('new-route.ts', source);
    expect(others).toEqual([]);
    expect(route).toMatchObject({ method, path });
    expect(hasRow(route!)).toBe(false);
  });

  it('has no row for a route that is gone', () => {
    const paths = found.map((route) => route.path);
    const text = routeSourceFiles().map((file) => readFileSync(file, 'utf8')).join('\n');
    const gone = ROUTES.filter(({ method, row }) => !found.some((route) => (route.method ?? method) === method
      && (route.family ? row.path.startsWith(route.path) : routeAccessRow(method, route.path) === row)))
      // Compared piece by piece: /:name[/:layer], .../:jobId/retire and the read graph actions.
      .filter(({ row }) => !/^\/api\/knowledge-assets\/:name(\/\w+)?$/.test(row.path))
      .filter(({ row }) => !(row.path.endsWith('/retire') && text.includes("path.endsWith('/retire')")))
      .filter(({ row }) => !(row.path.startsWith('/api/store/read-graphs/') && paths.includes('/api/store/read-graphs')));
    expect(gone.map(({ method, row }) => `${method} ${row.path}`)).toEqual([]);
  });

  it('decides each method and path once, and no row hides an operator row', () => {
    const keys = ROUTES.map(({ method, row }) => `${method} ${row.path}`);
    expect(keys.filter((key, i) => keys.indexOf(key) !== i)).toEqual([]);
    for (const { method, row, sample } of ROUTES) expect([method, sample, routeAccessRow(method, sample)]).toEqual([method, sample, row]);
  });

  it('calls public what the token check calls public, and access keys what the gateway checks', () => {
    for (const { method, row, sample } of ROUTES) {
      expect([method, row.path, isPublicPath(method, sample)]).toEqual([method, row.path, row.access === 'public']);
      expect([method, row.path, isMarketplaceGatewayRoute(method, sample)]).toEqual([method, row.path, row.access === 'accessKey']);
    }
  });
});

describe('operator rows', () => {
  const operatorRoutes = ROUTES.filter(({ row }) => row.access === 'operator');

  it('refuse an agent, with what the token cannot do', () => {
    for (const { method, row, sample } of operatorRoutes) {
      const { passed, status, body } = admitted(AGENT, method, sample);
      expect([method, sample, passed, status]).toEqual([method, sample, false, 403]);
      expect(row.action).toBeTruthy();
      expect(body!.error).toBe(`${method} ${row.path} requires a node-level admin token; agent-scoped tokens cannot ${row.action}.`);
      expect(body!.code).toBe(row.code);
    }
  });

  it.each(OPERATORS)('let %s pass', (_who, authentication) => {
    for (const { method, sample } of operatorRoutes) expect([method, sample, admitted(authentication, method, sample).passed]).toEqual([method, sample, true]);
  });

  it('are the only rows that keep an agent out', () => {
    for (const { method, row, sample } of ROUTES) {
      if (row.access !== 'operator') expect([method, sample, admitted(AGENT, method, sample).passed]).toEqual([method, sample, true]);
      expect(hasRouteFor(AGENT, method, sample)).toBe(true);
    }
  });

  it.each([
    ['GET', '/api/operations'], ['GET', '/api/operations/op-1'], ['GET', '/api/failed-operations'], ['GET', '/api/error-hotspots'],
    ['GET', '/api/query-history'], ['GET', '/api/saved-queries'], ['DELETE', '/api/saved-queries/1'],
    ['GET', '/api/operational-wallets'], ['GET', '/api/integrations'], ['POST', '/api/context-graph/recover-shared-memory'],
    ['GET', '/api/slo'], ['GET', '/api/diagnostics/backpressure'], ['GET', '/api/replication/events'],
    ['GET', '/api/context-graph/subscriptions'], ['DELETE', '/api/context-graph/subscriptions'],
    ['POST', '/api/context-graph/snapshot-sync'], ['GET', '/api/knowledge-assets/swm/share-jobs/x/retire'],
    ['POST', '/api/shutdown'], ['POST', '/api/publisher/cancel'], ['GET', '/api/marketplace/keys'],
  ])('include %s %s', (method, path) => {
    expect(routeAccessRow(method, path)?.access).toBe('operator');
  });
});

describe('a route without a row', () => {
  // The daemon answers GET here with 405, and the table lists POST alone.
  const PATH = '/api/entities/search';

  async function dispatch(authentication: AllowedHttpAuthentication, method: string, path: string, plugin?: { handle: () => void; routes?: readonly PluginRouteAccess[] }) {
    const res = fakeRes();
    const dashDb = { getOperations: vi.fn() };
    await dispatchDaemonRequest({
      req: Object.assign(Readable.from([]), { method, url: path, headers: { host: '127.0.0.1' }, socket: {} }),
      res, authentication, dashDb,
      agent: { resolveAgentAddress: () => ADDRESS },
      memoryManager: { forAgent: () => undefined }, publisherState: {},
      routePlugins: plugin ? [{ name: 'test', routes: plugin.routes, handle: (ctx: { res: typeof res }) => { plugin.handle(); ctx.res.writeHead(200); ctx.res.end('{"plugin":true}'); } }] : [],
    } as unknown as HandleRequestInput, { url: new URL(`http://127.0.0.1${path}`), staticDir: '/nonexistent' });
    return { status: res.statusCode, body: res.body };
  }

  it('is not there for an agent', async () => {
    expect(hasRouteFor(AGENT, 'GET', PATH)).toBe(false);
    expect(await dispatch(AGENT, 'GET', PATH)).toEqual({ status: 404, body: { error: 'Not found' } });
  });

  it.each(OPERATORS)('is served to %s', async (_who, authentication) => {
    expect(await dispatch(authentication, 'GET', PATH)).toEqual({ status: 405, body: { code: 'METHOD_NOT_ALLOWED' } });
  });

  describe('of a route plugin', () => {
    const routes = [
      { methods: 'GET', path: '/my-fork/items', access: 'token' },
      { methods: 'GET PUT', path: '/my-fork/items/:id', access: 'owner' },
    ] as const;
    const NOT_THERE = { status: 404, body: { error: 'Not found' } };
    const SERVED = { status: 200, body: { plugin: true } };

    it.each([
      ['no routes', undefined],
      ['an empty list', []],
      ['another rule than the ones there are', [{ methods: 'GET', path: '/my-fork/items', access: 'public' }]],
      ['a path that is none', [{ methods: 'GET', path: 'my-fork/items', access: 'token' }]],
      ['one row that cannot be read', [{ methods: 'GET', path: '/my-fork/items', access: 'token' }, null]],
    ])('is not there for an agent when the plugin declares %s', async (_what, declared) => {
      const handle = vi.fn();
      const plugin = { handle, routes: declared as never };
      expect(await dispatch(AGENT, 'GET', '/my-fork/items', plugin)).toEqual(NOT_THERE);
      expect(handle).not.toHaveBeenCalled();
      expect(arePluginRoutes(declared)).toBe(false);
      for (const [, operator] of OPERATORS) expect(await dispatch(operator, 'GET', '/my-fork/items', plugin)).toEqual(SERVED);
    });

    it('is served to an agent where the plugin declares it, and there alone', async () => {
      const plugin = { handle: vi.fn(), routes };
      for (const [method, path] of [['GET', '/my-fork/items'], ['GET', '/my-fork/items/1'], ['PUT', '/my-fork/items/1']] as const) {
        expect(await dispatch(AGENT, method, path, plugin)).toEqual(SERVED);
      }
      expect(plugin.handle).toHaveBeenCalledTimes(3);
      for (const [method, path] of [['POST', '/my-fork/items'], ['DELETE', '/my-fork/items/1'], ['GET', '/my-fork/other']] as const) {
        expect(await dispatch(AGENT, method, path, plugin)).toEqual(NOT_THERE);
      }
      expect(plugin.handle).toHaveBeenCalledTimes(3);
    });
  });

  it.each([
    ['GET', '/api/knowledge-assets/a/', '/api/knowledge-assets/:name'],
    ['GET', '/api/knowledge-assets/a/wm/', '/api/knowledge-assets/:name/wm'],
    ['POST', '/api/knowledge-assets/a/vm/repair-descriptor/', '/api/knowledge-assets/:name/vm/repair-descriptor'],
    ['GET', '/ui/', '/ui/*'],
  ])('has the row of the same path without a slash at the end: %s %s', (method, path, row) => {
    expect(routeAccessRow(method, path)?.path).toBe(row);
  });

  it.each(['/api/shutdown/', '/api//shutdown', '/api/knowledge-assets/a//vm/publish', '/api/knowledge-assets/a/vm/publish/more', '/api/operations/'])(
    'has no row by being close to one: POST %s', (path) => {
      expect(routeAccessRow('POST', path)).toBeUndefined();
    });
});
