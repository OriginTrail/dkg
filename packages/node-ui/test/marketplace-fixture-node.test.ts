// @vitest-environment happy-dom
// The fixture node these pages run on in the dev server: it answers every
// route in pending-routes.ts, keeps what simulated writes change, and answers
// every /api request itself. And this build's guard: a write to a route the
// node does not have yet goes only to the fixture node, never to a node.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { marketplaceApi, marketplaceGateway, nodeCall } from '../src/ui/marketplace/api/client.js';
import { pendingApi } from '../src/ui/marketplace/api/pending-client.js';
import { PENDING_ROUTES, matchPending, pendingPath, type PendingRoute, type PendingRouteId } from '../src/ui/marketplace/api/pending-routes.js';
import { createFixtureNode, fixtureNodeFetch } from '../src/ui/marketplace/api/fixture-node.js';
import { fixtureApi, type ServerRequest, type ServerResponse } from '../src/ui/marketplace/api/fixture-server.js';
import { FIXTURE_IDS, FIXTURE_SCENARIOS, FIXTURE_SECRET, fixtureWorld } from '../src/ui/marketplace/api/fixtures.js';

/** A value for each `:name` a pending route takes, from the fixture world. */
const PARAMS: Record<string, string> = { serviceId: FIXTURE_IDS.qwen14b, accountId: '7', buyer: FIXTURE_IDS.buyerWallet, keyId: 'dkgmk_1a2b3c4d', epoch: String(FIXTURE_IDS.epoch - 1) };

function paramsOf(id: PendingRouteId): Record<string, string> {
  return Object.fromEntries([...PENDING_ROUTES[id].path.matchAll(/:([a-zA-Z]+)/g)].map(([, n]) => [n, PARAMS[n!]!]));
}

describe('the fixture node', () => {
  afterEach(() => { vi.unstubAllGlobals(); window.__DKG_MARKETPLACE_FIXTURE__ = true; });

  it('answers every route in the pending list, and matches each by its own path', () => {
    const node = createFixtureNode('active');
    for (const id of Object.keys(PENDING_ROUTES) as PendingRouteId[]) {
      const route = PENDING_ROUTES[id];
      const path = pendingPath(id, paramsOf(id));
      expect(matchPending(route.method, path)?.id, id).toBe(id);
      const answer = node.answer({ method: route.method, url: `/api/marketplace${path}`, body: {} });
      expect(answer, id).not.toBeNull();
      expect(answer!.status, `${id}: ${JSON.stringify(answer!.body)}`).not.toBe(404);
    }
  });

  it('answers the status while the marketplace is off, and refuses the rest as off', () => {
    const node = createFixtureNode('off');
    const status = node.answer({ method: 'GET', url: '/api/marketplace/status' });
    expect(status?.status).toBe(200);
    expect(status?.body).toMatchObject({ buying: false, selling: false, epoch: FIXTURE_IDS.epoch });
    expect(node.answer({ method: 'GET', url: '/api/marketplace/alerts' })?.status).toBe(503);
  });

  it('says an Edge node buys but cannot sell, and a Core node that has not started selling is not selling', () => {
    const edge = createFixtureNode('edge').answer({ method: 'GET', url: '/api/marketplace/status' })?.body;
    expect(edge).toMatchObject({ role: 'edge', buying: true, selling: false, identityId: null });
    const starting = createFixtureNode('starting').answer({ method: 'GET', url: '/api/marketplace/status' })?.body;
    expect(starting).toMatchObject({ role: 'core', buying: true, selling: false });
    expect(createFixtureNode('edge').answer({ method: 'GET', url: '/api/marketplace/seller' })?.status).toBe(503);
  });

  it('keeps a plan saved from the UI and its start, and never takes one that starts in the running epoch', async () => {
    const node = createFixtureNode('active');
    vi.stubGlobal('fetch', fixtureNodeFetch(node));
    const world = fixtureWorld();
    const plan = { services: [{ serviceId: FIXTURE_IDS.qwen7b, serviceClass: 'inference' as const, value: '1000000000000000000', maxPricePerUnit: '400000000000' }], source: { kind: 'wallet' as const }, renew: true, renewUntilEpoch: world.epoch + 3 };
    await expect(pendingApi.changePlan({ plan, fromEpoch: world.epoch })).rejects.toMatchObject({ code: 'PlanStartsInRunningEpoch' });
    const changed = await pendingApi.changePlan({ plan, fromEpoch: world.epoch + 1 });
    expect(changed.addedNow).toBeUndefined();
    expect((await marketplaceApi.plan())?.services.map((s) => s.serviceId)).toEqual([FIXTURE_IDS.qwen7b]);
    expect(node.writes.map((w) => `${w.method} ${w.path}`)).toEqual(['POST /api/marketplace/plan/changes', 'POST /api/marketplace/plan/changes']);
  });

  it('lists the renewal job\'s payments: the next epoch paid, the run it will pay, and nothing after it', async () => {
    vi.stubGlobal('fetch', fixtureNodeFetch(createFixtureNode('active')));
    const s = await pendingApi.schedule();
    expect(s.steps.map((x) => [x.state, x.fromEpoch, x.toEpoch])).toEqual([['paid', 665, 665], ['scheduled', 666, 670], ['none', 671, null]]);
    expect(s.steps[1]!.totalTrac).toBe('25.0');
  });

  it('adds another node\'s buyer only with the consent that buyer signed, as a node does', async () => {
    vi.stubGlobal('fetch', fixtureNodeFetch(createFixtureNode('active')));
    const terms = { buyer: `0x${'d3'.repeat(20)}`, maxCostPerEpoch: '3000000000000000000', expiresAt: fixtureWorld().now + 30 * 86_400 };
    await expect(marketplaceApi.addBuyer('7', terms)).rejects.toMatchObject({ code: 'ConsentMissing' });
    await expect(marketplaceApi.addBuyer('7', { ...terms, buyerSignature: `0x${'9b'.repeat(65)}` })).resolves.toMatchObject({ txHash: expect.any(String) });
  });
});

describe('what the pages send to a node', () => {
  afterEach(() => { vi.unstubAllGlobals(); window.__DKG_MARKETPLACE_FIXTURE__ = true; });

  it('sends reads, dry runs, writes to the routes the node has and gateway calls, and never PUT /plan', async () => {
    window.__DKG_MARKETPLACE_FIXTURE__ = false;
    const sent: string[] = [];
    const node = fixtureNodeFetch(createFixtureNode('active'));
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => { sent.push(`${init?.method ?? 'GET'} ${String(input)}`); return node(input, init); });
    const world = fixtureWorld();
    const plan = { services: [], source: { kind: 'wallet' as const }, renew: false };
    // PUT /plan is never sent: it could pay for the running epoch.
    await expect(nodeCall('PUT', '/plan', plan)).rejects.toMatchObject({ code: 'PlanStartsInRunningEpoch' });
    expect(sent).toEqual([]);
    // The routes it has take their writes, those it added after its first ones included; reads and dry runs go as
    // before, and the gateway takes its calls.
    await marketplaceApi.catalog();
    await marketplaceApi.preview({ epoch: 'next', source: { kind: 'wallet' }, services: [] });
    await marketplaceApi.landNow();
    await marketplaceApi.revokeKey('dkgmk_9c0d1e2f');
    await marketplaceGateway.chat(FIXTURE_SECRET, { model: FIXTURE_IDS.qwen14b, messages: [{ role: 'user', content: 'hello' }] });
    await pendingApi.landing();
    await pendingApi.saveSettings({ buying: true });
    await pendingApi.changePlan({ plan, fromEpoch: world.epoch + 1 });
    await pendingApi.pauseService(FIXTURE_IDS.qwen14b);
    expect(sent).toEqual([
      'GET /api/marketplace/catalog', 'POST /api/marketplace/subscriptions/preview', 'POST /api/marketplace/seller/land',
      'POST /api/marketplace/keys/dkgmk_9c0d1e2f/revoke', 'POST /api/marketplace/v1/chat/completions', 'GET /api/marketplace/seller/landing',
      'PUT /api/marketplace/settings', 'POST /api/marketplace/plan/changes', `POST /api/marketplace/seller/offerings/${FIXTURE_IDS.qwen14b}/pause`,
    ]);
  });

  it('sends a write to every route the node answers, and none to a route it lacks', async () => {
    window.__DKG_MARKETPLACE_FIXTURE__ = false;
    const sent: string[] = [];
    const node = fixtureNodeFetch(createFixtureNode('active'));
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => { sent.push(`${init?.method ?? 'GET'} ${String(input)}`); return node(input, init); });
    const refused: PendingRouteId[] = [];
    for (const id of Object.keys(PENDING_ROUTES) as PendingRouteId[]) {
      const route = PENDING_ROUTES[id] as PendingRoute;
      if (route.method === 'GET') continue;
      const path = pendingPath(id, paramsOf(id));
      const before = sent.length;
      const call = nodeCall(route.method, path, {});
      // By the route's own mark in the list, not by the client's helper that reads it.
      if (route.onNode === true) {
        await call.catch(() => undefined);
        expect(sent.slice(before), id).toEqual([`${route.method} /api/marketplace${path}`]);
      } else {
        refused.push(id);
        await expect(call, id).rejects.toMatchObject({ code: 'NeedsNewerNode', unsent: true });
        expect(sent.slice(before), id).toEqual([]);
      }
    }
    // The one write the node lacks, named here: a call run through this node.
    expect(refused).toEqual(['callsRun']);
    expect(sent).not.toContain('POST /api/marketplace/v1/calls/run');
  });

  it('sends no field the node would ignore, the seller to call, and sends a key that renews or is for an agent', async () => {
    window.__DKG_MARKETPLACE_FIXTURE__ = false;
    const sent: Array<{ what: string; body: unknown }> = [];
    const node = fixtureNodeFetch(createFixtureNode('active'));
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      sent.push({ what: `${init?.method ?? 'GET'} ${String(input)}`, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
      return node(input, init);
    });
    const chat = { model: FIXTURE_IDS.qwen14b, messages: [{ role: 'user' as const, content: 'hello' }] };
    const key = { label: 'claude-code', budget: '1000000000000000000', services: null, rps: 5, expiresAt: null };
    await expect(marketplaceGateway.chat(FIXTURE_SECRET, { ...chat, marketplace: { seller: 31 } })).rejects.toMatchObject({ code: 'NeedsNewerNode', unsent: true });
    expect(sent).toEqual([]);
    // Without it the same call goes, and the router picks the seller. The node takes a key that renews with the plan
    // and one for an agent, so those go as asked.
    await marketplaceGateway.chat(FIXTURE_SECRET, chat);
    await marketplaceApi.makeKey({ ...key, renewsWithPlan: true });
    await marketplaceApi.makeKey({ ...key, agentId: 'claude-code' });
    expect(sent.map((r) => r.what)).toEqual(['POST /api/marketplace/v1/chat/completions', 'POST /api/marketplace/keys', 'POST /api/marketplace/keys']);
    expect(sent[0]!.body).not.toHaveProperty('marketplace');
    expect(sent[1]!.body).toMatchObject({ renewsWithPlan: true });
    expect(sent[2]!.body).toMatchObject({ agentId: 'claude-code' });
  });

  it('never sends PUT /plan, on the fixture node either', async () => {
    const sent: string[] = [];
    const node = fixtureNodeFetch(createFixtureNode('active'));
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => { sent.push(`${init?.method ?? 'GET'} ${String(input)}`); return node(input, init); });
    await expect(nodeCall('PUT', '/plan', { services: [], source: { kind: 'wallet' }, renew: false })).rejects.toMatchObject({ code: 'PlanStartsInRunningEpoch' });
    expect(sent).toEqual([]);
  });
});

/** A request as Node's server gives it: its body comes in chunks, then ends. */
function request(method: string, url: string, body?: unknown): ServerRequest {
  const listeners: Record<string, Array<(chunk?: Uint8Array) => void>> = {};
  const req: ServerRequest = {
    method, url, headers: { accept: 'application/json' },
    on(event: string, listener: (chunk?: Uint8Array) => void) { (listeners[event] ??= []).push(listener); return req; },
  } as ServerRequest;
  queueMicrotask(() => {
    if (body !== undefined) for (const l of listeners.data ?? []) l(new TextEncoder().encode(JSON.stringify(body)));
    for (const l of listeners.end ?? []) l();
  });
  return req;
}

function response(): ServerResponse & { done: Promise<{ status: number; body: unknown }> } {
  let finish: (v: { status: number; body: unknown }) => void = () => undefined;
  const done = new Promise<{ status: number; body: unknown }>((resolve) => { finish = resolve; });
  const res = {
    statusCode: 200, done,
    setHeader: () => res,
    end(body?: string) { finish({ status: res.statusCode, body: body ? JSON.parse(body) : undefined }); return res; },
  };
  return res;
}

describe('the fixture server', () => {
  it('answers every /api request itself, and passes only other paths on', async () => {
    const node = createFixtureNode('active');
    const lines: string[] = [];
    const api = fixtureApi(node, (l) => lines.push(l));
    const passed: string[] = [];
    const ask = async (method: string, url: string, body?: unknown) => {
      const res = response();
      api(request(method, url, body), res, () => passed.push(url));
      return res.done;
    };
    expect((await ask('GET', '/api/status')).body).toMatchObject({ nodeRole: 'core', connectedPeers: 14 });
    expect((await ask('GET', '/api/marketplace/catalog')).status).toBe(200);
    expect((await ask('GET', '/api/some/other/read')).status).toBe(200);
    expect((await ask('POST', '/api/some/other/write', {})).status).toBe(404);
    // Saved to the node config: the node runs as before until it restarts.
    expect((await ask('PUT', '/api/marketplace/settings', { buying: false })).body).toMatchObject({ buying: true, restartNeeded: true, pendingSettings: { buying: false } });
    expect(lines).toEqual(['[fixture node] simulated PUT /api/marketplace/settings → 200']);
    const switched = await ask('POST', '/api/__fixture', { scenario: 'edge' });
    expect(switched.body).toMatchObject({ scenario: 'edge', scenarios: [...FIXTURE_SCENARIOS] });
    expect(node.scenario).toBe('edge');
    api(request('GET', '/ui/index.html'), response(), () => passed.push('/ui/index.html'));
    expect(passed).toEqual(['/ui/index.html']);
  });

  it('carries out the sample browser wallet\'s transactions on the fixture\'s chain', async () => {
    const lines: string[] = [];
    const api = fixtureApi(createFixtureNode('active'), (l) => lines.push(l));
    const ask = async (method: string, url: string, body?: unknown) => {
      const res = response();
      api(request(method, url, body), res, () => undefined);
      return res.done;
    };
    const owner = `0x${'c7'.repeat(20)}`;
    expect((await ask('POST', '/api/marketplace/accounts/12/wallet-grant', { owner, maxCostPerEpoch: '1000', expiresAt: 4_000_000_000 })).status).toBe(200);
    expect((await ask('POST', '/api/__fixture', { walletSend: { accountId: '12', purpose: 'add-buyer' } })).body).toMatchObject({ walletSend: { landed: true } });
    const read = (await ask('GET', `/api/marketplace/accounts/of/${owner}`)).body as { accounts: Array<{ accountId: string; grantNonce: string; grant: unknown }> };
    expect(read.accounts.find((a) => a.accountId === '12')).toMatchObject({ grantNonce: '1', grant: { maxCostPerEpoch: '1000', live: true } });
    expect(lines).toContain('[fixture node] sample wallet sent add-buyer for account 12 → landed');
  });
});
