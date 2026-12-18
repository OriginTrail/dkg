import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAllowedHttpAuthentication, loadTokens, rotateToken, tokenFilePath } from '../src/auth.js';
import { graphStreamGuard, streamCredentialGuard } from '../src/daemon/graph-stream-guard.js';
import { broadcastMemoryChange, createDaemonSseRegistry } from '../src/daemon/http-lifecycle.js';
// SPDX-License-Identifier: Apache-2.0
/**
 * The daemon's query routes, through a real agent on a mock chain, for an
 * agent-scoped caller: a private context graph the caller may not read and an
 * id the node holds nothing of get the same response — status, headers and
 * body, with the requested id written as `<id>` and timings left out.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKG_ONTOLOGY, contextGraphDataGraphUri } from '@origintrail-official/dkg-core';
import { OxigraphStore, StoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '@origintrail-official/dkg-agent';
import { handleQueryRoutes } from '../src/daemon/routes/query.js';
import { handleBoundedQueryRoutes } from '../src/daemon/routes/bounded-query.js';
import { handleQueryCatalogRoutes } from '../src/daemon/routes/query-catalog.js';
import { handleMemoryRoutes } from '../src/daemon/routes/memory.js';
import { handleContextGraphRoutes } from '../src/daemon/routes/context-graph.js';
import { handleKnowledgeAssetsRoutes } from '../src/daemon/routes/knowledge-assets.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const OWNER = '0x0000000000000000000000000000000000000001';
const OUTSIDER = '0x00000000000000000000000000000000000000ff';
// Ids of one length, so a response that repeats the id keeps its length.
const CHAIN_PRIVATE_CG = `${OWNER}/route-pair-private-on-chain`;
const LOCAL_PRIVATE_CG = `${OWNER}/route-pair-private-on-local`;
const MISSING_CG = `${OWNER}/route-pair-never-created-id`;
const MARKER = 'urn:route-pair:marker';
const MARKER_CLASS = 'urn:route-pair:Class';
const ON_CHAIN_ID = 7n;
const SELECT = `SELECT ?s WHERE { ?s a <${MARKER_CLASS}> }`;

type Regime = 'local-fallback' | 'finalized-absence';

// One request per route, and per refusal shape on the general query route.
const REQUESTS: ReadonlyArray<readonly [string, string, Record<string, unknown>]> = [
  ['a SELECT on /api/query', '/api/query', { sparql: SELECT }],
  ['a SERVICE clause on /api/query', '/api/query', { sparql: 'SELECT ?s WHERE { SERVICE <http://example.org/sparql> { ?s ?p ?o } }' }],
  ['a FROM clause on /api/query', '/api/query', { sparql: 'SELECT ?s FROM <urn:route-pair:other> WHERE { ?s ?p ?o }' }],
  ['a nested GRAPH variable on /api/query', '/api/query', { sparql: 'SELECT ?s WHERE { { SELECT ?s WHERE { GRAPH ?g { ?s ?p ?o } } } }' }],
  ['a row without a pattern on /api/query', '/api/query', { sparql: 'SELECT (1 AS ?one) WHERE { }' }],
  ['a sub-graph on /api/query', '/api/query', { sparql: SELECT, subGraphName: 'tasks' }],
  ['the shared-memory view on /api/query', '/api/query', { sparql: SELECT, view: 'shared-working-memory' }],
  ['a SELECT on /api/query/bounded', '/api/query/bounded', { version: 1, maxRows: 10, sparql: SELECT }],
  ['a SERVICE clause on /api/query/bounded', '/api/query/bounded',
    { version: 1, maxRows: 10, sparql: 'SELECT ?s WHERE { SERVICE <http://example.org/sparql> { ?s ?p ?o } }' }],
  ['peer promotions', '/api/query/peer-promotions', {}],
  ['a catalog read', '/api/profile/query-catalog/read', {}],
  ['a generated view', '/api/genui/render', { entityUri: MARKER, libraryPrompt: 'components' }],
  ['a memory search', '/api/memory/search', { query: 'marker' }],
  // Reads outside the query engine behind the same gates; the id goes in the query string.
  ['a sub-graph listing', '/api/sub-graph/list', {}],
  ['a knowledge asset read', '/api/knowledge-assets/route-pair-asset', {}],
];
const GET_PATHS = new Set(['/api/sub-graph/list', '/api/knowledge-assets/route-pair-asset']);

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanups.length > 0) await cleanups.pop()!().catch(() => {});
});

async function fixture(regime: Regime): Promise<DKGAgent> {
  const chain = new MockChainAdapter();
  const agent = await DKGAgent.create({ name: 'QueryRouteUnheldContextGraph', chainAdapter: chain, store: new OxigraphStore() });
  cleanups.push(async () => { await agent.stop(); await agent.store.close(); });
  // A host identity is enough for local create and query; no peer runs.
  vi.spyOn(agent, 'peerId', 'get').mockReturnValue('12D3local');
  agent.gossip = {
    subscribe: vi.fn(), unsubscribe: vi.fn(), onMessage: vi.fn(), offMessage: vi.fn(), publish: vi.fn(async () => undefined),
  } as unknown as DKGAgent['gossip'];
  vi.spyOn(agent as unknown as { rfc64PublicCatalogServiceV1: unknown }, 'rfc64PublicCatalogServiceV1', 'get')
    .mockReturnValue({ acceptedPolicySnapshot: () => null });

  // Only the chain registration is replaced, once the graphs exist. Authority and routes stay real.
  let registered = false;
  const resolveRegistration = agent.resolveContextGraphRegistrationBinding.bind(agent);
  vi.spyOn(agent, 'resolveContextGraphRegistrationBinding').mockImplementation(async (id, options) => {
    if (!registered) return resolveRegistration(id, options);
    if (id === CHAIN_PRIVATE_CG) return { kind: 'registered' as const, onChainId: ON_CHAIN_ID, provenance: 'numeric-id' as const };
    if (regime === 'finalized-absence' && id !== LOCAL_PRIVATE_CG) {
      return { kind: 'unavailable' as const, reason: 'finalized-name-absence-unaccepted' as const,
        detail: 'finalized name absence has no accepted unregistered authority', detailCode: 'no-accepted-authority' as const };
    }
    return resolveRegistration(id, options);
  });
  vi.spyOn(chain, 'resolveContextGraphIdsByNameHashes').mockImplementation(async (names) => new Map(names.map((name) => [
    name, registered && name === agent.contextGraphNameCommitment(CHAIN_PRIVATE_CG) ? ON_CHAIN_ID : null,
  ])));
  vi.spyOn(chain, 'isContextGraphActiveOnChain').mockImplementation(async (id) => registered && id === ON_CHAIN_ID);
  vi.spyOn(chain, 'getContextGraphAccessPolicy').mockResolvedValue(1);
  vi.spyOn(chain, 'getContextGraphParticipantAgents').mockResolvedValue([OWNER]);

  await agent.createContextGraph({ id: CHAIN_PRIVATE_CG, name: 'Chain private graph', accessPolicy: 1, callerAgentAddress: OWNER });
  await agent.createContextGraph({
    id: LOCAL_PRIVATE_CG, name: 'Local private graph', accessPolicy: 1, allowedAgents: [OWNER], callerAgentAddress: OWNER,
  });
  registered = true;
  await agent.store.insert([CHAIN_PRIVATE_CG, LOCAL_PRIVATE_CG].map((id) => ({
    subject: MARKER, predicate: DKG_ONTOLOGY.RDF_TYPE, object: MARKER_CLASS, graph: contextGraphDataGraphUri(id),
  })));
  return agent;
}

/** The real query routes over HTTP for one agent-scoped caller. */
async function startRoutes(agent: DKGAgent, callerAgentAddress: string) {
  const inert = new Proxy({}, { get: () => () => undefined });
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const ctx = {
      req, res, agent, url, path: url.pathname, config: {}, tracker: inert, startedAt: Date.now(),
      vectorStore: { search: async () => [] }, embeddingProvider: null, fileStore: {}, extractionStatus: new Map(),
      requestAgentAddress: callerAgentAddress,
      authentication: requestAuthentication({ kind: 'agent', agentAddress: callerAgentAddress }),
    } as any;
    try {
      for (const route of [handleBoundedQueryRoutes, handleQueryCatalogRoutes, handleMemoryRoutes, handleContextGraphRoutes,
        handleKnowledgeAssetsRoutes, handleQueryRoutes]) {
        if (res.writableEnded) break;
        await route(ctx);
      }
      if (!res.writableEnded) { res.statusCode = 404; res.end('{}'); }
    } catch (error) {
      if (!res.writableEnded) { res.statusCode = 500; res.end(JSON.stringify({ thrown: (error as Error).message })); }
    }
  });
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('route server did not bind');
  /** Status, headers but `Date` and `Content-Length`, and the body with timings and the requested id masked. */
  return async (path: string, contextGraphId: string, body: Record<string, unknown> | null) => {
    const base = `http://127.0.0.1:${address.port}${path}`;
    const response = GET_PATHS.has(path)
      ? await fetch(`${base}?contextGraphId=${encodeURIComponent(contextGraphId)}`)
      : await fetch(base, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body === null ? null : { ...body, contextGraphId }),
      });
    const text = (await response.text()).split(contextGraphId).join('<id>');
    return {
      status: response.status,
      headers: [...response.headers].filter(([name]) => name !== 'date' && name !== 'content-length'),
      body: text.replace(/"phases":\{[^}]*\}/, '"phases":"<timings>"'),
    };
  };
}

describe.each(['local-fallback', 'finalized-absence'] as const)('query routes when the node finds an id it holds nothing of by %s', (regime) => {
  it.each(REQUESTS)('answer %s as for a private context graph the caller may not read', async (_label, path, body) => {
    const agent = await fixture(regime);
    const post = await startRoutes(agent, OUTSIDER);
    for (const denied of [CHAIN_PRIVATE_CG, LOCAL_PRIVATE_CG]) {
      expect(await post(path, MISSING_CG, body), `against ${denied}`).toEqual(await post(path, denied, body));
    }
  });
});

it('keeps the routes answering a caller who may read the context graph', async () => {
  const agent = await fixture('local-fallback');
  const post = await startRoutes(agent, OWNER);
  const read = await post('/api/query', LOCAL_PRIVATE_CG, { sparql: SELECT });
  expect(read.status, read.body).toBe(200);
  expect(JSON.parse(read.body).result.bindings).toEqual([{ s: MARKER }]);
  const refused = await post('/api/query', LOCAL_PRIVATE_CG, { sparql: REQUESTS[1][2].sparql });
  expect(refused.status).toBe(400);
  expect(JSON.parse(refused.body).error).toBe('SPARQL rejected: SERVICE clauses are not allowed');
  const bounded = await post('/api/query/bounded', LOCAL_PRIVATE_CG, REQUESTS[7][2]);
  expect(bounded.status, bounded.body).toBe(200);
  expect(JSON.parse(bounded.body).result.bindings).toEqual([{ s: MARKER }]);
  expect((await post('/api/profile/query-catalog/read', LOCAL_PRIVATE_CG, {})).status).toBe(200);
});

it.each(['selected', 'all'])('keeps Overview promotions scoped to the literal graph %s', async id => {
  const agent = await fixture('local-fallback');
  const post = await startRoutes(agent, OWNER);
  const dkg = 'http://dkg.io/ontology/';
  for (const graphId of [id, 'other']) {
    await agent.createContextGraph({ id: graphId, name: graphId, callerAgentAddress: OWNER, accessPolicy: 1, allowedAgents: [OWNER] });
    await agent.store.insert([{
      graph: contextGraphDataGraphUri(graphId), subject: graphId === id ? 'urn:chosen' : 'urn:neighbor',
      predicate: 'urn:scope', object: 'urn:probe',
    }]);
    const graph = `did:dkg:context-graph:${graphId}/_shared_memory_meta`;
    for (const op of ['first', 'second', 'storage-ack-123', 'catalog', 'reserved']) {
      const catalog = op === 'catalog';
      const subject = catalog || op === 'reserved' ? 'urn:dkg:catalog-promotion:' + graphId + ':' + op : 'urn:dkg:share:' + graphId + ':' + op;
      const q = (predicate: string, object: string) => ({ graph, subject, predicate, object });
      await agent.store.insert([
        q('http://www.w3.org/1999/02/22-rdf-syntax-ns#type', dkg + (catalog ? 'CatalogPromotion' : 'WorkspaceOperation')),
        q('http://www.w3.org/ns/prov#wasAttributedTo', 'did:dkg:agent:remote'),
        q(dkg + 'kaUal', 'urn:asset'), q(dkg + 'publishedAt', '"2026-05-10T11:00:00Z"'),
        ...catalog ? [] : [q(dkg + 'publisherPeerId', '"12D3peer"'), q(dkg + 'shareOperationId', JSON.stringify(op))],
      ]);
    }
  }
  const scoped = await post('/api/query', id, {
    literalContextGraphId: true, sparql: 'SELECT ?s WHERE { ?s <urn:scope> <urn:probe> }',
  });
  expect(scoped.status, scoped.body).toBe(200);
  expect(JSON.parse(scoped.body).result.bindings).toEqual([{ s: 'urn:chosen' }]);
  const read = await post('/api/query/peer-promotions', id, {});
  expect(read.status, read.body).toBe(200);
  const events = JSON.parse(read.body).events;
  expect(events.map((row: { eventUri: string }) => row.eventUri).sort()).toEqual([
    'urn:dkg:share:<id>:first', 'urn:dkg:share:<id>:second',
  ]);
  const outsider = await startRoutes(agent, OUTSIDER);
  const denied = await outsider('/api/query/peer-promotions', id, {});
  expect(denied.status).toBe(200);
  expect(JSON.parse(denied.body).events).toEqual([]);
  const ordinary = await outsider('/api/query', id, { literalContextGraphId: true, sparql: 'SELECT ?s WHERE { ?s ?p ?o }' });
  expect(ordinary.status).toBe(denied.status);
  expect(JSON.parse(ordinary.body).result.bindings).toEqual([]);
});

it('keeps a node-scoped SSE grant exclusive to the operator', async () => {
  const agent = await fixture('local-fallback');
  vi.spyOn(agent, 'resolveContextGraphReadAuthority').mockResolvedValue({
    outcome: 'allowed', reason: 'legacy-subscription', source: 'legacy-local', grantScope: 'node', metadataBootstrap: 'eligible',
  });
  expect(await graphStreamGuard(agent)(LOCAL_PRIVATE_CG)).toBe(true);
  expect(await graphStreamGuard(agent, OWNER)(LOCAL_PRIVATE_CG)).toBe(false);
});

const connected = 'event: connected\ndata: {}\n\n';

it('retires an open stream when the accepted file token rotates during graph authorization', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dkg-stream-'));
  const registry = createDaemonSseRegistry();
  vi.stubEnv('DKG_HOME', home);
  try {
    expect(tokenFilePath()).toBe(join(home, 'auth.token'));
    const tokens = await loadTokens();
    const agent = await fixture('local-fallback');
    const auth = createAllowedHttpAuthentication({
      mode: 'authenticated', acceptedToken: [...tokens][0]!, resolveAgentByToken: () => undefined,
    });
    const client = { write: vi.fn(), end: vi.fn() };
    const grant = Promise.withResolvers<boolean>();
    registry.add(client as never, () => grant.promise, streamCredentialGuard(auth, tokens, agent, []));
    registry.broadcastGraph('private', 'sensitive');
    await rotateToken(tokens);
    grant.resolve(true);
    await vi.waitFor(() => expect(client.end).toHaveBeenCalledOnce());
    expect(client.write.mock.calls.flat()).toEqual([connected]);
    expect(registry.size).toBe(0);
  } finally {
    registry.closeAll();
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

it.each([
  { denyAt: 0, reads: 3, allowed: true },
  { denyAt: 2, reads: 2, allowed: false },
  { denyAt: 3, reads: 3, allowed: false },
])('rechecks finalized access before retrying a private SWM frame, deny at read $denyAt', async ({ denyAt, reads, allowed }) => {
  const registry = createDaemonSseRegistry();
  const agent = await fixture('local-fallback');
  let finalized = 0;
  vi.spyOn(agent, 'resolveSharedMemoryReadAdmission').mockResolvedValue({ outcome: 'allowed' } as never);
  vi.spyOn(agent, 'resolveContextGraphReadAuthority').mockImplementation(async (_id, options) => {
    if (options?.authorityReadMode === 'finalized-index') {
      expect(options.allowSubscriptionFallback).toBe(false);
      if (++finalized === 1) return {
        outcome: 'unavailable', source: 'legacy-local', reason: 'read-failed', dependency: 'local-state',
      } as never;
      if (finalized === denyAt) return { outcome: 'denied', grantScope: 'none', source: 'registered-chain' } as never;
    }
    return { outcome: 'allowed', grantScope: 'public', source: 'registered-chain' } as never;
  });
  const client = { write: vi.fn(), end: vi.fn() };
  vi.useFakeTimers();
  try {
    registry.add(client as never, graphStreamGuard(agent, OWNER));
    registry.broadcastGraph(LOCAL_PRIVATE_CG, 'private promotion', ['swm']);
    registry.broadcastGraph(LOCAL_PRIVATE_CG, 'published', ['vm']);
    registry.broadcastGraph('other', 'other promotion');
    registry.broadcast('barrier');
    await vi.advanceTimersByTimeAsync(0);
    expect(client.write.mock.calls.flat()).toEqual([connected, 'published', 'other promotion', 'barrier']);
    expect(client.end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(finalized).toBe(reads);
    expect(client.write.mock.calls.flat().includes('private promotion')).toBe(allowed);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(finalized).toBe(reads);
  } finally {
    registry.closeAll();
    vi.useRealTimers();
  }
});

it('retries pending SWM behind unrelated traffic even on a busy heartbeat', async () => {
  vi.useFakeTimers();
  const registry = createDaemonSseRegistry();
  const client = Object.assign(new EventEmitter(), { write: vi.fn(() => true), end: vi.fn() });
  const guard = vi.fn().mockResolvedValueOnce('retry').mockResolvedValueOnce(true);
  try {
    registry.add(client as never, guard);
    registry.broadcastGraph('private', 'retry me', ['swm']);
    await vi.advanceTimersByTimeAsync(0);
    client.write.mockReturnValueOnce(false);
    registry.broadcast('unrelated');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(guard).toHaveBeenCalledOnce();
    client.emit('drain');
    await vi.advanceTimersByTimeAsync(0);
    expect(guard).toHaveBeenCalledTimes(2);
    expect(client.write.mock.calls.flat()).toEqual([connected, 'unrelated', 'retry me']);
  } finally { registry.closeAll(); vi.useRealTimers(); }
});

it('delivers heartbeats and unrelated traffic between slow retryable graph checks', async () => {
  vi.useFakeTimers();
  const registry = createDaemonSseRegistry();
  const client = Object.assign(new EventEmitter(), { write: vi.fn(() => true), end: vi.fn() });
  const guard = vi.fn(async () => {
    await new Promise(resolve => setTimeout(resolve, 4000));
    return 'retry' as const;
  });
  try {
    registry.add(client as never, guard);
    for (let i = 0; i < 20; i++) registry.broadcastGraph('cg-' + i, 'private', ['swm']);
    await vi.advanceTimersByTimeAsync(30_000);
    registry.broadcast('joined');
    client.write.mockReturnValueOnce(false);
    await vi.advanceTimersByTimeAsync(3000);
    expect(client.write.mock.calls.flat()).toEqual([connected, ': heartbeat\n\n']);
    client.emit('drain');
    await vi.advanceTimersByTimeAsync(0);
    expect(client.write.mock.calls.flat()).toEqual([connected, ': heartbeat\n\n', 'joined']);
    expect(guard.mock.calls.length).toBeLessThan(20);
  } finally { registry.closeAll(); vi.useRealTimers(); }
});

it('rechecks private access on the same stream after revocation', async () => {
  const registry = createDaemonSseRegistry();
  const client = { write: vi.fn() };
  const guard = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  registry.add(client as never, guard);
  registry.broadcastGraph('private', 'before');
  registry.broadcastGraph('private', 'after');
  registry.broadcast('barrier');
  await vi.waitFor(() => expect(client.write).toHaveBeenCalledWith('barrier'));
  expect(guard.mock.calls.map(([id]) => id)).toEqual(['private', 'private']);
  expect(client.write.mock.calls.flat()).toEqual([connected, 'before', 'barrier']);
  registry.closeAll();
});

it('authorizes private SWM refreshes per connected agent, failing closed on errors', async () => {
  const agent = await fixture('local-fallback');
  const registry = createDaemonSseRegistry();
  const owner = { write: vi.fn() };
  const outsider = { write: vi.fn() };
  const unavailable = { write: vi.fn() };
  registry.add(owner as never, graphStreamGuard(agent, OWNER));
  registry.add(outsider as never, graphStreamGuard(agent, OUTSIDER));
  registry.add(unavailable as never, async () => { throw new Error('authority unavailable'); });
  const check = vi.spyOn(agent, 'canReadPeerPromotions').mockImplementation(async (_id, caller) => caller === OWNER);
  registry.broadcastGraph(LOCAL_PRIVATE_CG, 'swm refresh', ['swm']);
  registry.broadcast('barrier');
  await vi.waitFor(() => {
    expect(check).toHaveBeenCalledTimes(2);
    expect(owner.write.mock.calls.flat()).toEqual([connected, 'swm refresh', 'barrier']);
    expect(outsider.write.mock.calls.flat()).toEqual([connected, 'barrier']);
    expect(unavailable.write.mock.calls.flat()).toEqual([connected, 'barrier']);
  });
  // Keep the same credential, socket and graphStreamGuard after revocation.
  check.mockResolvedValue(false);
  registry.broadcastGraph(LOCAL_PRIVATE_CG, 'revoked refresh', ['swm']);
  registry.broadcast('after revocation');
  await vi.waitFor(() => expect(owner.write).toHaveBeenCalledWith('after revocation'));
  expect(check).toHaveBeenCalledTimes(4);
  expect(owner.write.mock.calls.flat()).toEqual([connected, 'swm refresh', 'barrier', 'after revocation']);
  registry.closeAll();
});

it('keeps heartbeats and unrelated traffic moving through a backlog of stalled graph checks', async () => {
  vi.useFakeTimers();
  const registry = createDaemonSseRegistry();
  try {
    const client = { write: vi.fn() };
    const guard = vi.fn(() => new Promise<boolean>(() => {}));
    registry.add(client as never, guard);
    for (let index = 0; index < 10; index++) registry.broadcastGraph('slow-' + index, 'private', ['swm']);
    registry.broadcast('join');
    await vi.advanceTimersByTimeAsync(5_100);
    expect(client.write.mock.calls.flat()).toEqual([connected, 'join']);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(client.write.mock.calls.flat()).toEqual([connected, 'join', ': heartbeat\n\n']);
    expect(guard.mock.calls.length).toBeLessThan(10);
  } finally { registry.closeAll(); vi.useRealTimers(); }
});

it('times out a stalled frame guard and retries it after unrelated notifications', async () => {
  vi.useFakeTimers();
  const registry = createDaemonSseRegistry();
  try {
    const client = { write: vi.fn() };
    const guard = vi.fn(async () => true).mockImplementationOnce(() => new Promise<boolean>(() => {}));
    registry.add(client as never, guard);
    registry.broadcastGraph('graph', 'guarded', ['swm']);
    registry.broadcast('unrelated');
    await vi.advanceTimersByTimeAsync(5_100);
    expect(client.write).toHaveBeenCalledWith('unrelated');
    expect(client.write).not.toHaveBeenCalledWith('guarded');
    await vi.advanceTimersByTimeAsync(25_000);
    expect(guard).toHaveBeenCalledTimes(2);
    expect(client.write).toHaveBeenCalledWith('guarded');
  } finally { registry.closeAll(); vi.useRealTimers(); }
});

it('refreshes only readable local drafts without exposing private fields or VM activity', async () => {
  const agent = await fixture('local-fallback');
  vi.spyOn(agent, 'resolveContextGraphReadAuthority').mockResolvedValue({
    outcome: 'denied', source: 'legacy-local', reason: 'no-read-authority', grantScope: 'none', metadataBootstrap: 'eligible',
  });
  vi.spyOn(agent, 'isLocalFirstUnregisteredContextGraph').mockResolvedValue(true);
  vi.spyOn(agent, 'getSubscribedContextGraphs').mockReturnValue(new Map());
  const registry = createDaemonSseRegistry();
  const client = { write: vi.fn() };
  try {
    registry.add(client as never, graphStreamGuard(agent, OWNER));
    broadcastMemoryChange(registry, { contextGraphId: LOCAL_PRIVATE_CG, layers: ['vm', 'wm'],
      subGraphName: 'secret', operation: 'write', counts: { triples: 42 } });
    registry.broadcastGraph(LOCAL_PRIVATE_CG, 'private VM', ['vm']);
    registry.broadcast('barrier');
    await vi.waitFor(() => expect(client.write).toHaveBeenCalledWith('barrier'));
    const frames = client.write.mock.calls.flat();
    expect(frames).toEqual([connected, expect.any(String), 'barrier']);
    expect(JSON.parse(frames[1].split('data: ')[1])).toEqual({
      contextGraphId: LOCAL_PRIVATE_CG, layers: ['wm'], operation: 'refresh', timestamp: expect.any(String),
    });
  } finally { registry.closeAll(); }
});

it.each([true, false])('delivers only authorized VM and WM invalidations during shared admission outages (%s)', async allowed => {
  const registry = createDaemonSseRegistry();
  const client = { write: vi.fn() };
  const layers = vi.fn(async (_id: string, _signal: AbortSignal, selection?: readonly string[]) =>
    selection?.includes('swm') ? 'retry' as const : allowed);
  registry.add(client as never, layers);
  broadcastMemoryChange(registry, { contextGraphId: LOCAL_PRIVATE_CG, layers: ['vm', 'swm', 'wm'],
    subGraphName: 'secret', operation: 'private-operation', counts: { triples: 42 } });
  registry.broadcast('barrier');
  await vi.waitFor(() => expect(client.write).toHaveBeenCalledWith('barrier'));
  expect(layers).toHaveBeenCalledTimes(2);
  const frames = client.write.mock.calls.flat();
  registry.closeAll();
  expect(frames).toEqual(allowed ? [connected, expect.any(String), 'barrier'] : [connected, 'barrier']);
  if (allowed) {
    const data = JSON.parse(frames[1].split('data: ')[1]);
    expect(data).toEqual({ contextGraphId: LOCAL_PRIVATE_CG, layers: ['vm', 'wm'], operation: 'refresh', timestamp: expect.any(String) });
  }
});

it('orders scoped checks per registration, including disconnects while a guard is pending', async () => {
  const registry = createDaemonSseRegistry();
  const slow = { write: vi.fn() };
  const fast = { write: vi.fn() };
  let release!: (allowed: boolean) => void;
  const guard = vi.fn((_id: string, _signal: AbortSignal) => new Promise<boolean>(resolve => { release = resolve; }));
  registry.add(slow as never, guard);
  registry.add(fast as never, async () => true);
  registry.broadcast('public');
  registry.broadcastGraph('private', 'first');
  registry.broadcastGraph('public', 'second');
  await vi.waitFor(() => expect(fast.write.mock.calls.flat()).toEqual([connected, 'public', 'first', 'second']));
  expect(guard).toHaveBeenCalledTimes(1);
  const signal = guard.mock.calls[0][1];
  expect(signal.aborted).toBe(false);
  registry.delete(slow as never);
  expect(signal.aborted).toBe(true);
  registry.add(slow as never, async () => true);
  release(true);
  await Promise.resolve();
  expect(slow.write.mock.calls.flat()).toEqual([connected, 'public', connected]);
  registry.closeAll();
  expect(guard).toHaveBeenCalledTimes(1);
});

it('reports retryable authority failures on the promotion endpoint', async () => {
  const agent = await fixture('local-fallback');
  const post = await startRoutes(agent, OWNER);
  vi.spyOn(agent, 'resolveSharedMemoryReadAdmission').mockResolvedValue({ outcome: 'pending', source: 'catalog-authority' });
  const internals = agent as unknown as { localAgents: Map<string, { agentAddress: string }> };
  internals.localAgents.set(OWNER, { agentAddress: OWNER });
  const read = await post('/api/query/peer-promotions', LOCAL_PRIVATE_CG, {});
  expect(read.status, read.body).toBe(503);
});

it('orders frames through backpressure without stalling other streams and releases on close', async () => {
  const registry = createDaemonSseRegistry();
  vi.useFakeTimers();
  try {
    const slow = Object.assign(new EventEmitter(), { write: vi.fn(() => false).mockReturnValueOnce(true) });
    const fast = { write: vi.fn(() => true) };
    registry.add(slow as never, async () => true);
    registry.add(fast as never, async () => true);
    registry.broadcastGraph('private', 'one');
    registry.broadcast('public');
    registry.broadcastGraph('private', 'two');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fast.write.mock.calls.flat()).toEqual([connected, 'one', 'public', 'two', ': heartbeat\n\n']);
    expect(slow.write.mock.calls.flat()).toEqual([connected, 'one']);
    slow.emit('drain');
    await vi.advanceTimersByTimeAsync(0);
    expect(slow.write.mock.calls.flat()).toEqual([connected, 'one', 'public']);
    slow.emit('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(slow.listenerCount('drain')).toBe(0);
    expect(registry.size).toBe(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(slow.write).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(1);
  } finally {
    registry.closeAll();
    vi.useRealTimers();
  }
});

it('forces a fresh read on retry overflow even when the frame queue drains', async () => {
  const registry = createDaemonSseRegistry();
  const stream = { write: vi.fn(), end: vi.fn() };
  const pending = vi.fn(async () => 'retry' as const);
  registry.add(stream as never, pending);
  for (let i = 0; i < 128; i++) {
    registry.broadcastGraph('private-' + i, 'hidden', ['swm']);
    if (i % 32 === 31) await new Promise(resolve => setImmediate(resolve));
  }
  expect(pending).toHaveBeenCalledTimes(128);
  registry.broadcastGraph('private-0', 'again', ['swm']);
  await new Promise(resolve => setImmediate(resolve));
  expect(registry.size).toBe(1);
  registry.broadcastGraph('overflow', 'hidden', ['swm']);
  await new Promise(resolve => setImmediate(resolve));
  expect(pending).toHaveBeenCalledTimes(130);
  expect(registry.size).toBe(0);
  expect(stream.end).toHaveBeenCalledOnce();
  expect(stream.write.mock.calls.flat()).toEqual([connected]);
});

it('closes a backlogged registration without writing any queued private frames', async () => {
  const registry = createDaemonSseRegistry();
  const slow = { write: vi.fn(), end: vi.fn() };
  let release!: (allowed: boolean) => void;
  registry.add(slow as never, () => new Promise(resolve => { release = resolve; }));
  registry.broadcastGraph('private', 'first');
  await Promise.resolve();
  for (let i = 0; i < 128; i++) registry.broadcastGraph('private', 'more');
  expect(registry.size).toBe(0);
  expect(slow.end).toHaveBeenCalledOnce();
  release(true);
  await Promise.resolve();
  expect(slow.write.mock.calls.flat()).toEqual([connected]);
});

it('retries the feed and live refresh during metadata repair without admitting a denial', async () => {
  const agent = await fixture('local-fallback');
  const post = await startRoutes(agent, OWNER);
  const read = () => post('/api/query/peer-promotions', LOCAL_PRIVATE_CG, {});
  const guard = graphStreamGuard(agent, OWNER);
  const refresh = () => guard(LOCAL_PRIVATE_CG, undefined, ['swm']);
  const repair = { outcome: 'unconfirmed', reason: 'pending-durability' } as const;
  const meta = vi.spyOn(agent, 'resolveMetadataConfirmation').mockResolvedValue(repair);
  expect((await read()).status).toBe(503);
  expect(await refresh()).toBe('retry');
  meta.mockRestore();
  expect((await read()).status).toBe(200);
  expect(await refresh()).toBe(true);
  vi.spyOn(agent, 'resolveSharedMemoryReadAdmission').mockResolvedValue({ outcome: 'denied' });
  expect(await read()).toMatchObject({ status: 200, body: JSON.stringify({ events: [] }) });
  expect(await refresh()).toBe(false);
});

it('distinguishes invalid scope, authority outage, and a failed promotion read', async () => {
  const agent = await fixture('local-fallback');
  const post = await startRoutes(agent, OWNER);
  const read = vi.spyOn(agent, 'readPeerPromotionPage');
  expect((await post('/api/query/peer-promotions', ' ', {})).status).toBe(400);
  expect((await post('/api/query/peer-promotions', LOCAL_PRIVATE_CG, null)).status).toBe(400);
  expect(read).not.toHaveBeenCalled();
  const endpoint = '/api/query/peer-promotions';
  expect((await post(endpoint, LOCAL_PRIVATE_CG, { chainEvidenceMode: 'anything' })).status).toBe(400);
  read.mockRejectedValueOnce(Object.assign(new Error('trust required'), { code: 'CORE_CACHE_QUERY_TRUST_REQUIRED' }));
  const declined = await post(endpoint, LOCAL_PRIVATE_CG, {});
  expect(declined.status).toBe(409);
  expect(JSON.parse(declined.body).code).toBe('CORE_CACHE_QUERY_TRUST_REQUIRED');
  read.mockImplementationOnce(async (_id, _caller, _signal, page) => {
    expect(page).toBe('core-cache');
    return { events: [{ eventUri: 'urn:partial' } as never], retryable: true };
  });
  const partial = await post(endpoint, LOCAL_PRIVATE_CG, { chainEvidenceMode: 'core-cache' });
  expect(partial.status).toBe(200);
  expect(JSON.parse(partial.body)).toEqual({ retryable: true, events: [{ eventUri: 'urn:partial' }] });
  vi.spyOn(agent, 'resolveContextGraphReadAuthority').mockResolvedValueOnce({
    outcome: 'unavailable', source: 'legacy-local', reason: 'read-failed', dependency: 'local-state',
  } as never);
  expect((await post('/api/query/peer-promotions', LOCAL_PRIVATE_CG, {})).status).toBe(503);
  const swm = vi.spyOn(agent, 'resolveSharedMemoryReadAdmission');
  const busy = { outcome: 'unavailable', source: 'legacy-membership',
    error: new StoreSchedulerBusyError('queue_wait_timeout', 'background', 'api.query') } as const;
  swm.mockResolvedValueOnce(busy).mockResolvedValueOnce(busy);
  expect((await post('/api/query/peer-promotions', LOCAL_PRIVATE_CG, {})).status).toBe(503);
  const strict = await post('/api/query/bounded', LOCAL_PRIVATE_CG, { ...REQUESTS[7][2], view: 'shared-working-memory' });
  expect(strict.status, strict.body).toBe(503);
  expect(strict.body).toContain('STORE_SCHEDULER_BUSY');
  expect(strict.body).toContain('not_started');
  expect(strict.headers.some(([name]) => name === 'retry-after')).toBe(true);
  swm.mockResolvedValueOnce({ outcome: 'unavailable', source: 'confirmed-metadata',
    confirmation: { outcome: 'unavailable', source: 'chain-proof' } } as never);
  const unavailable = await post('/api/query/peer-promotions', LOCAL_PRIVATE_CG, {});
  expect(unavailable.status).toBe(503);
  swm.mockResolvedValueOnce({ outcome: 'allowed' } as never).mockResolvedValueOnce({
    outcome: 'unavailable', source: 'legacy-membership', error: new Error('metadata offline'),
  } as never);
  expect((await post('/api/query/peer-promotions', LOCAL_PRIVATE_CG, {})).status).toBe(503);
  swm.mockResolvedValueOnce({ outcome: 'pending', source: 'catalog-authority' });
  expect((await post(endpoint, LOCAL_PRIVATE_CG, {})).status).toBe(503);
  swm.mockResolvedValueOnce({ outcome: 'allowed' });
  expect((await post(endpoint, LOCAL_PRIVATE_CG, {})).status).toBe(200);
  swm.mockResolvedValueOnce({ outcome: 'denied' });
  expect(await post('/api/query/peer-promotions', LOCAL_PRIVATE_CG, {})).toMatchObject({ status: 200, body: JSON.stringify({ events: [] }) });
  read.mockRejectedValueOnce(Object.assign(new Error('missing'), { code: 'CATALOG_HEAD_UNAVAILABLE' }));
  const missing = await post('/api/query/peer-promotions', LOCAL_PRIVATE_CG, {});
  expect(missing.status).toBe(503);
  expect(JSON.parse(missing.body)).toEqual({ code: 'CATALOG_HEAD_UNAVAILABLE', retryable: true });
  read.mockRejectedValueOnce(new Error('failed'));
  expect((await post('/api/query/peer-promotions', LOCAL_PRIVATE_CG, {})).status).toBe(500);
});
