import { captureAuthorityTargets, HUB_PROBE_PREDICATE, observeAuthorityTargets } from '../../../scripts/lib/qa/hub-rotation-authority.mjs';
import { jsonResponse } from '../src/daemon/http-utils.js';
import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { boundSelect, boundedResult } from '../src/daemon/bounded-query.js';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGQueryEngine } from '../../query/src/dkg-query-engine.js';
import { DKGAgent } from '@origintrail-official/dkg-agent';
import { handleBoundedQueryRoutes } from '../src/daemon/routes/bounded-query.js';
import { handleQueryRoutes } from '../src/daemon/routes/query.js';
import { requestAuthentication } from './_helpers/request-authentication.js';
import type { RequestContext } from '../src/daemon/routes/context.js';

/** Production method composition with only inert, scenario-specific dependencies. */
function composedAgent(overrides: Record<string, unknown> = {}) {
  const { peerId = 'fixture', ...dependencies } = overrides;
  const agent = Object.create(DKGAgent.prototype) as DKGAgent;
  Object.assign(agent, {
    config: {}, log: { info() {}, warn() {}, debug() {}, error() {} },
    store: { query: async () => ({ type: 'bindings', bindings: [] }) },
    subscribedContextGraphs: new Map(), localApprovedAgentByCG: new Map(),
    ...dependencies,
  });
  Object.defineProperty(agent, 'peerId', { value: peerId, configurable: true });
  return agent;
}

function context(agent: Pick<DKGAgent, 'query'> | Record<string, unknown>, payload: Record<string, unknown> = {}, agentAddress?: string) {
  const req = Object.assign(new EventEmitter(), {
    method: 'POST', aborted: false,
    __dkgPrebufferedBody: Buffer.from(JSON.stringify({ version: 1, contextGraphId: 'test', maxRows: 10,
      sparql: 'SELECT ?s WHERE { ?s <urn:p> ?o }', ...payload })),
  });
  const res = Object.assign(new EventEmitter(), {
    destroyed: false, writableEnded: false, statusCode: 0, body: '', headers: {} as Record<string, unknown>,
    writeHead(status: number, headers?: Record<string, unknown>) { this.statusCode = status; this.headers = headers ?? {}; return this; },
    end(body = '') { this.body = body; this.writableEnded = true; return this; },
  });
  return { ctx: { req, res, agent, path: '/api/query/bounded',
    authentication: requestAuthentication(agentAddress ? { kind: 'agent', agentAddress } : { kind: 'anonymous' }),
  } as unknown as RequestContext, req, res };
}

it.each([
  { maxRows: 8193 }, { timeoutMs: 2001 }, { mode: 'page', offset: 1_000_001 },
  { sparql: 'SELECT ?s WHERE { ?s ?p ?o }'.padEnd(64 * 1024 + 1) },
])('rejects an over-limit request before querying: %j', async payload => {
  const query = vi.fn();
  const read = context({ query }, payload);
  await handleBoundedQueryRoutes(read.ctx);
  expect(read.res.statusCode).toBe(400);
  expect(JSON.parse(read.res.body).code).toBe('BOUNDED_QUERY_INVALID_REQUEST');
  expect(query).not.toHaveBeenCalled();
});

it.each([
  { maxRows: 8192 }, { timeoutMs: 2000 },
  { mode: 'page', offset: 1_000_000, sparql: 'SELECT ?s WHERE { ?s ?p ?o } ORDER BY ?s' },
  { sparql: 'SELECT ?s WHERE { ?s ?p ?o }'.padEnd(64 * 1024) },
])('accepts requests exactly at a hard ceiling: %j', async payload => {
  const query = vi.fn(async () => ({ bindings: [] }));
  const read = context({ query }, payload);
  await handleBoundedQueryRoutes(read.ctx);
  expect(read.res.statusCode).toBe(200);
  expect(query).toHaveBeenCalledOnce();
});

it.each([
  { offset: 999_998, count: 3, nextOffset: 1_000_000, hasMore: true, pagingLimitReached: false },
  { offset: 999_999, count: 3, nextOffset: null, hasMore: true, pagingLimitReached: true },
  { offset: 1_000_000, count: 3, nextOffset: null, hasMore: true, pagingLimitReached: true },
  { offset: 1_000_000, count: 1, nextOffset: null, hasMore: false, pagingLimitReached: false },
])('distinguishes dataset exhaustion from the offset ceiling: $offset / $count', async example => {
  const query = vi.fn(async () => ({ bindings: Array.from({ length: example.count }, (_, n) => ({ s: `urn:${n}` })) }));
  const read = context({ query }, { mode: 'page', maxRows: 2, offset: example.offset,
    sparql: 'SELECT ?s WHERE { ?s ?p ?o } ORDER BY ?s' });
  await handleBoundedQueryRoutes(read.ctx);
  expect(read.res.statusCode).toBe(200);
  expect(JSON.parse(read.res.body)).toMatchObject({ hasMore: example.hasMore,
    nextOffset: example.nextOffset, pagingLimitReached: example.pagingLimitReached });
});

describe('bounded local query contract', () => {
  it('executes a SELECT with an overflow witness instead of silently truncating a security decision', async () => {
    const store = new OxigraphStore();
    await store.insert([
      { subject: 'urn:a', predicate: 'urn:p', object: '"one"', graph: 'urn:g' },
      { subject: 'urn:b', predicate: 'urn:p', object: '"two"', graph: 'urn:g' },
      { subject: 'urn:c', predicate: 'urn:p', object: '"three"', graph: 'urn:g' },
    ]);
    try {
      const bounded = boundSelect('SELECT ?s WHERE { GRAPH <urn:g> { ?s <urn:p> ?o } } # trailing comment', 1);
      const result = await store.query(bounded.sparql);
      expect(result.type).toBe('bindings');
      if (result.type !== 'bindings') throw new Error('expected bindings');
      expect(result.bindings).toHaveLength(2);
      expect(boundedResult(result.bindings, 1)).toEqual({ ok: false, code: 'QUERY_RESULT_TOO_LARGE' });
      const complete = boundedResult(result.bindings, 2);
      expect(complete.ok).toBe(true);
      expect(boundedResult([], 2)).toEqual({ ok: true, result: { type: 'bindings', bindings: [] } });
    } finally { await store.close(); }
  });

  it.each([
    'SELECT * WHERE { ?s ?p ?o } LIMIT 1',
    'SELECT * WHERE { ?s ?p ?o } OFFSET 1',
    'SELECT * WHERE { SERVICE <https://invalid.example> { ?s ?p ?o } }',
    'SELECT * FROM <urn:g> WHERE { ?s ?p ?o }',
    'DELETE WHERE { ?s ?p ?o }',
    'ASK { ?s ?p ?o }',
  ])('refuses unsupported query contracts: %s', query => {
    expect(() => boundSelect(query, 100)).toThrow();
  });

  it('keeps query scope, denial, empty success, overflow and deadline distinguishable at the route', async () => {
    const store = new OxigraphStore();
    const engine = new DKGQueryEngine(store);
    await store.insert([
      { subject: 'urn:own', predicate: 'urn:p', object: '"one"', graph: 'did:dkg:context-graph:test' },
      { subject: 'urn:other', predicate: 'urn:p', object: '"two"', graph: 'did:dkg:context-graph:other' },
      { subject: 'urn:asset', predicate: 'urn:assertionGraph', object: 'did:dkg:context-graph:test/_verifiable_memory/a', graph: 'did:dkg:context-graph:test/_meta' },
      { subject: 'urn:verified', predicate: 'urn:p', object: '"verified"', graph: 'did:dkg:context-graph:test/_verifiable_memory/a' },
    ]);
    const storeRead = vi.spyOn(store, 'query');
    const agent = { query: vi.fn(engine.query.bind(engine)) };
    try {
      const read = context(agent);
      await handleBoundedQueryRoutes(read.ctx);
      expect(read.res.statusCode).toBe(200);
      const body = JSON.parse(read.res.body);
      expect(body).toMatchObject({ version: 1, resultComplete: true, coverage: 'local-only' });
      expect(body.result.bindings.map(row => row.s).sort()).toEqual(['urn:own', 'urn:verified']);
      expect(storeRead.mock.calls.some(([, opts]) => opts?.maxResponseBytes === 1024 * 1024)).toBe(true);
      const page = context(agent, { mode: 'page', maxRows: 1, sparql: 'SELECT ?s WHERE { ?s <urn:p> ?o } ORDER BY ?s' });
      await handleBoundedQueryRoutes(page.ctx);
      expect(JSON.parse(page.res.body)).toMatchObject({ mode: 'page', resultComplete: false,
        pageComplete: true, hasMore: true, nextOffset: 1, result: { bindings: [{ s: 'urn:own' }] } });
      const next = context(agent, { mode: 'page', maxRows: 1, offset: 1, sparql: 'SELECT ?s WHERE { ?s <urn:p> ?o } ORDER BY ?s' });
      await handleBoundedQueryRoutes(next.ctx);
      expect(JSON.parse(next.res.body)).toMatchObject({ pageComplete: true, hasMore: false,
        nextOffset: 2, result: { bindings: [{ s: 'urn:verified' }] } });
      const partition = context(agent, { includeContextGraphPartitions: true,
        sparql: `SELECT ?sourceGraph ?s WHERE {
          GRAPH <did:dkg:context-graph:test/_meta> { ?asset <urn:assertionGraph> ?sourceGraph }
          GRAPH ?sourceGraph { ?s <urn:p> ?value }
        }`,
      });
      await handleBoundedQueryRoutes(partition.ctx);
      expect(partition.res.statusCode, partition.res.body).toBe(200);
      expect(JSON.parse(partition.res.body).result.bindings).toEqual([
        { sourceGraph: 'did:dkg:context-graph:test/_verifiable_memory/a', s: 'urn:verified' },
      ]);
      expect(agent.query.mock.calls[0][1]).toMatchObject({ maxResponseBytes: 1024 * 1024 });
      expect(agent.query.mock.calls[0][1]).toMatchObject({ accessDenied: 'error', redactQuery: true });
      agent.query.mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'QUERY_ACCESS_DENIED' }));
      const denied = context(agent);
      await handleBoundedQueryRoutes(denied.ctx);
      expect(denied.res.statusCode).toBe(403);
      expect(JSON.parse(denied.res.body).result).toBeUndefined();
      const empty = context(agent, { sparql: 'SELECT ?s WHERE { ?s <urn:absent> ?o }' });
      await handleBoundedQueryRoutes(empty.ctx);
      expect(JSON.parse(empty.res.body).result.bindings).toEqual([]);
      agent.query.mockRejectedValueOnce(Object.assign(new Error('too large'), { code: 'STORE_RESPONSE_TOO_LARGE' }));
      const oversized = context(agent);
      await handleBoundedQueryRoutes(oversized.ctx);
      expect(oversized.res.statusCode).toBe(422);
      expect(JSON.parse(oversized.res.body).code).toBe('QUERY_RESULT_TOO_LARGE');
      const timeout = context({ ...agent, query: async (_q: string, opts: { signal: AbortSignal }) => {
        await new Promise((_, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true }));
      } }, { timeoutMs: 20 });
      await handleBoundedQueryRoutes(timeout.ctx);
      expect(timeout.res.statusCode).toBe(503);
      expect(JSON.parse(timeout.res.body).code).toBe('QUERY_DEADLINE_EXCEEDED');
      expect(timeout.req.listenerCount('aborted')).toBe(0);
      expect(timeout.res.listenerCount('close')).toBe(0);
    } finally { await store.close(); }
  });
});

// Real embedded execution must not return a late success before timers run.
it('rejects synchronous store results completed after the absolute deadline', async () => {
  const store = new OxigraphStore();
  await store.insert(Array.from({ length: 300 }, (_, n) => ({
    subject: `urn:s:${n}`, predicate: 'urn:p', object: '"x"', graph: 'did:dkg:context-graph:test',
  })));
  try {
    const engine = new DKGQueryEngine(store);
    const read = context({ query: engine.query.bind(engine) }, { timeoutMs: 1,
      sparql: 'SELECT (COUNT(*) AS ?n) WHERE { GRAPH <did:dkg:context-graph:test> { ?a <urn:p> ?o . ?b <urn:p> ?o } }',
    });
    await handleBoundedQueryRoutes(read.ctx);
    expect(read.res.statusCode).toBe(503);
    expect(JSON.parse(read.res.body).code).toBe('QUERY_DEADLINE_EXCEEDED');
  } finally { await store.close(); }
});

// The route serializes a result twice: to measure it against the byte bound,
// then to send it. Either can outlast the deadline while timers cannot run.
it.each([1, 2])('rejects a valid result whose serialization %i ends after the deadline', async late => {
  let now = 0;
  let serializations = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const value = { toJSON: () => { serializations += 1; if (serializations === late) now = 10_000; return 'urn:s'; } };
  try {
    const read = context({ query: async () => ({ bindings: [{ s: value }] }) }, { timeoutMs: 50 });
    await handleBoundedQueryRoutes(read.ctx);
    expect(serializations).toBeGreaterThanOrEqual(late);
    expect(read.res.statusCode).toBe(503);
    expect(JSON.parse(read.res.body).code).toBe('QUERY_DEADLINE_EXCEEDED');
  } finally { vi.restoreAllMocks(); }
});

it('forwards explicit core trust, labels the result and refuses unknown modes', async () => {
  const agent = { query: vi.fn(async () => ({bindings:[]})) };
  const read = context(agent, {chainEvidenceMode:'core-cache'});
  await handleBoundedQueryRoutes(read.ctx);
  expect(agent.query.mock.calls[0][1].chainEvidenceMode).toBe('core-cache');
  expect(JSON.parse(read.res.body).chainEvidenceMode).toBe('core-cache');
  const invalid = context(agent, {chainEvidenceMode:'auto'});
  await handleBoundedQueryRoutes(invalid.ctx);
  expect(invalid.res.statusCode).toBe(400);
  agent.query.mockRejectedValueOnce(Object.assign(new Error('trust required'),{code:'CORE_CACHE_QUERY_TRUST_REQUIRED'}));
  const strict = context(agent);
  await handleBoundedQueryRoutes(strict.ctx);
  expect(strict.res.statusCode).toBe(409);
  expect(JSON.parse(strict.res.body).code).toBe('CORE_CACHE_QUERY_TRUST_REQUIRED');
});

// The route serializes a result twice: to measure it against the byte bound,
// then to send it. Either can outlast the deadline while timers cannot run.
it.each([1, 2])('rejects a valid result whose serialization %i ends after the deadline', async late => {
  let now = 0;
  let serializations = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
  const value = { toJSON: () => { serializations += 1; if (serializations === late) now = 10_000; return 'urn:s'; } };
  try {
    const read = context({ query: async () => ({ bindings: [{ s: value }] }) }, { timeoutMs: 50 });
    await handleBoundedQueryRoutes(read.ctx);
    expect(serializations).toBeGreaterThanOrEqual(late);
    expect(read.res.statusCode).toBe(503);
    expect(JSON.parse(read.res.body).code).toBe('QUERY_DEADLINE_EXCEEDED');
  } finally { vi.restoreAllMocks(); }
});

it.each(['complete', 'page'] as const)('executes %s queries with trailing VALUES and comments', async mode => {
  const store = new OxigraphStore();
  try {
    const read = context({ query: async (q: string) => store.query(q) }, { mode, maxRows: 1,
      offset: mode === 'page' ? 1 : 0,
      sparql: 'SELECT ?s WHERE { } ORDER BY ?s # modifier comment\nVALUES ?s { <urn:a> <urn:b> } # final comment',
    });
    await handleBoundedQueryRoutes(read.ctx);
    if (mode === 'complete') {
      expect(read.res.statusCode).toBe(422);
      expect(JSON.parse(read.res.body)).toMatchObject({ code: 'QUERY_RESULT_TOO_LARGE' });
      expect(JSON.parse(read.res.body)).not.toHaveProperty('result');
    } else {
      expect(read.res.statusCode).toBe(200);
      expect(JSON.parse(read.res.body)).toMatchObject({ result: { bindings: [{ s: 'urn:b' }] }, hasMore: false, nextOffset: 2 });
    }
  } finally { await store.close(); }
});

it.each([
  'SELECT ?s WHERE { ?s ?p ?o }',
  'SELECT ?s WHERE { { SELECT ?s WHERE { ?s ?p ?o } ORDER BY ?s } }',
])('rejects page requests without outer ordering: %s', async sparql => {
  const query = vi.fn();
  const read = context({ query }, { mode: 'page', sparql });
  await handleBoundedQueryRoutes(read.ctx);
  expect(read.res.statusCode).toBe(400);
  expect(query).not.toHaveBeenCalled();
});

it('rejects oversized materialized bindings even below the row limit', async () => {
  const read = context({ query: async () => ({ bindings: [{ value: 'x'.repeat(1024 * 1024) }] }) });
  await handleBoundedQueryRoutes(read.ctx);
  expect(read.res.statusCode).toBe(422);
  expect(JSON.parse(read.res.body)).toMatchObject({ code: 'QUERY_RESULT_TOO_LARGE' });
  expect(JSON.parse(read.res.body)).not.toHaveProperty('result');
});

it.each([
  { event: 'request abort', phase: 'admission' },
  { event: 'response close', phase: 'admission' },
  { event: 'request abort', phase: 'execution' },
  { event: 'response close', phase: 'execution' },
])('cancels bounded query on $event during $phase', async ({ event, phase }) => {
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let querySignal!: AbortSignal;
  const pause = async (signal: AbortSignal) => {
    querySignal = signal;
    entered();
    await pending;
  };
  const callerQuery = vi.fn(async (_sparql: string, opts: { signal: AbortSignal }) => {
    if (phase === 'execution') await pause(opts.signal);
    return { bindings: [] };
  });
  const agent = composedAgent({
    queryEngine: { query: callerQuery }, log: { info() {} }, peerId: 'fixture',
    // Explicit empty local trust inventory for snapshot-aware agent wrappers.
    store: { query: async () => ({ type: 'bindings', bindings: [] }) },
    resolveContextGraphReadAuthority: async (_id: string, opts: { signal: AbortSignal }) => {
      if (phase === 'admission') await pause(opts.signal);
      return { outcome: 'allowed', grantScope: 'public', source: 'registered-chain', reason: 'public' };
    },
  });
  const read = context(agent);
  const writeHead = vi.spyOn(read.res, 'writeHead');
  const end = vi.spyOn(read.res, 'end');
  const operation = handleBoundedQueryRoutes(read.ctx);
  await Promise.race([started, operation.then(() => { throw new Error('Query ended before the pending phase'); })]);
  try {
    expect(read.req.listenerCount('aborted')).toBe(1);
    expect(read.res.listenerCount('close')).toBe(1);
    expect(querySignal.aborted).toBe(false);
    if (event === 'request abort') {
      read.req.aborted = true;
      read.req.emit('aborted');
    } else {
      read.res.destroyed = true;
      read.res.emit('close');
    }
    expect(querySignal.aborted).toBe(true);
    expect(querySignal.reason.code).toBe('API_QUERY_CALLER_DISCONNECTED');
    await operation;
    expect(read.req.listenerCount('aborted')).toBe(0);
    expect(read.res.listenerCount('close')).toBe(0);
    release();
    await new Promise(resolve => setImmediate(resolve));
    expect(callerQuery).toHaveBeenCalledTimes(phase === 'admission' ? 0 : 1);
    expect(writeHead).not.toHaveBeenCalled();
    expect(end).not.toHaveBeenCalled();
  } finally {
    release();
    await operation;
  }
});

it('bounds stalled shared-memory metadata admission and prevents a late caller query', async () => {
  let release!: (value: { type: 'boolean'; value: boolean }) => void;
  const pending = new Promise<{ type: 'boolean'; value: boolean }>(resolve => { release = resolve; });
  const metadata = vi.fn(async () => pending);
  const callerQuery = vi.fn(async () => ({ bindings: [] }));
  const agent = composedAgent({
    queryEngine: { query: callerQuery }, log: { info() {} },
    resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', grantScope: 'public', source: 'registered-chain', reason: 'public' }),
    resolveAcceptedRfc64SharedMemoryAuthorityV1: () => 'legacy',
    store: { query: metadata }, chain: {}, peerId: 'fixture',
    localApprovedAgentByCG: new Map(), subscribedContextGraphs: new Map(),
    isPrivateContextGraph: async () => false,
  });
  const read = context(agent, {
    view: 'shared-working-memory', timeoutMs: 20,
  });
  const started = performance.now();
  await handleBoundedQueryRoutes(read.ctx);
  expect(performance.now() - started).toBeLessThan(1000);
  expect(read.res.statusCode).toBe(503);
  expect(JSON.parse(read.res.body).code).toBe('QUERY_DEADLINE_EXCEEDED');
  expect(metadata.mock.calls[0]?.[1]?.signal.aborted).toBe(true);
  release({ type: 'boolean', value: true });
  await new Promise(resolve => setImmediate(resolve));
  expect(callerQuery).not.toHaveBeenCalled();
  expect(read.req.listenerCount('aborted')).toBe(0);
  expect(read.res.listenerCount('close')).toBe(0);
});


it.each(['finalized-name-absence-unaccepted', 'authority-circuit-open'])(
  'returns retryable 503 for unavailable authority: %s', async reason => {
    const read = context({ query: async () => { throw Object.assign(new Error('unavailable'), {
      code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true,
      source: 'registered-chain', reason, contextGraphId: 'test',
    }); } });
    await handleBoundedQueryRoutes(read.ctx);
    expect(read.res.statusCode).toBe(503);
    expect(JSON.parse(read.res.body)).toMatchObject({ code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true });
    expect(JSON.parse(read.res.body)).not.toHaveProperty('result');
  },
);

it.each(['unavailable', 'nonmember'] as const)('distinguishes legacy shared-memory metadata %s at the bounded route', async outcome => {
  const member = '0x1111111111111111111111111111111111111111';
  const meta = { accessPolicy: 'private', allowedAgents: [member], participantAgents: [], curators: [], creators: [], revokedAgents: [] };
  const unavailable = new Error('metadata store unavailable');
  const execute = vi.fn(async () => ({ bindings: [] }));
  const agent = composedAgent({ queryEngine: { query: execute }, log: { info() {} }, peerId: 'fixture',
    resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', grantScope: 'caller', source: 'registered-chain', reason: 'private-roster' }),
    resolveAcceptedRfc64SharedMemoryAuthorityV1: () => 'denied',
    rfc64PrivateRootLegacyLaneAuthorityIdV1: () => 'test', listLocalAgents: () => [{ agentAddress: member }],
    getCgMeta: async () => meta,
    getOwnCgMetaFacts: async () => {
      if (outcome === 'unavailable') throw unavailable;
      return { ...meta, allowedAgents: [] };
    },
    subscribedContextGraphs: new Map(),
  });
  const read = context(agent, { view: 'shared-working-memory' }, member);
  await handleBoundedQueryRoutes(read.ctx);
  expect(read.res.statusCode).toBe(outcome === 'unavailable' ? 503 : 403);
  expect(JSON.parse(read.res.body).code).toBe(outcome === 'unavailable' ? 'QUERY_UNAVAILABLE' : 'QUERY_ACCESS_DENIED');
  expect(execute).not.toHaveBeenCalled();
  const admission = await agent.resolveSharedMemoryReadAdmission('test');
  expect(admission.outcome).toBe(outcome === 'unavailable' ? 'unavailable' : 'denied');
  if (admission.outcome === 'unavailable' && admission.source === 'legacy-membership') expect(admission.error).toBe(unavailable);
  expect(await agent.query('SELECT ?s WHERE { ?s ?p ?o }', {
    contextGraphId: 'test', view: 'shared-working-memory', callerAgentAddress: member,
  })).toEqual({ bindings: [], semantics: 'per-asset' });
  // Existing boolean callers retain their conservative unavailable-as-false contract.
  expect(await agent.rfc64PrivateRootSwmOnLegacyLaneV1('test')).toBe(false);
});


it('propagates metadata confirmation outages for both legacy and bounded shared-memory queries', async () => {
  const failure = new Error('STORE_UNAVAILABLE');
  const execute = vi.fn();
  const agent = composedAgent({ queryEngine: { query: execute }, log: { info() {} }, peerId: 'fixture',
    resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', source: 'system', reason: 'fixture' }),
    resolveAcceptedRfc64SharedMemoryAuthorityV1: () => 'legacy',
    resolveMetadataConfirmation: async () => { throw failure; },
    subscribedContextGraphs: new Map(),
  });
  const query = agent.query.bind(agent);
  await expect(query('SELECT ?s WHERE { ?s ?p ?o }', { contextGraphId: 'test', view: 'shared-working-memory' })).rejects.toBe(failure);
  const read = context({ query }, { view: 'shared-working-memory' }, 'member');
  await handleBoundedQueryRoutes(read.ctx);
  expect(read.res.statusCode).toBe(503);
  expect(JSON.parse(read.res.body).code).toBe('QUERY_UNAVAILABLE');
  expect(execute).not.toHaveBeenCalled();
});

it.each([
  { outcome: 'pending', source: 'catalog-authority' },
  { outcome: 'unavailable', source: 'confirmed-metadata', confirmation: {
    outcome: 'unavailable', source: 'chain-proof', proof: { state: 'unknown', reason: 'rpc-failure' },
  } },
])('answers POST /api/query with a retryable 503 while a public graph is not ready: $source', async admission => {
  const execute = vi.fn();
  const agent = composedAgent({ queryEngine: { query: execute }, localAgents: new Map(),
    resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', grantScope: 'public', source: 'registered-chain', reason: 'chain-public' }),
    resolveSharedMemoryReadAdmission: async () => admission,
  });
  const { req, res } = context(agent, { view: 'shared-working-memory' });
  const tracker = { start: vi.fn(), startPhase: vi.fn(), completePhase: vi.fn(), complete: vi.fn(), fail: vi.fn(), cancel: vi.fn() };
  await handleQueryRoutes({ req, res, agent, tracker, path: '/api/query', url: new URL('http://localhost/api/query'),
    requestAgentAddress: '', validTokens: new Set(), authentication: requestAuthentication({ kind: 'anonymous', mode: 'disabled' }),
  } as unknown as RequestContext);
  expect(res.statusCode).toBe(503);
  expect(res.headers).toMatchObject({ 'Retry-After': '3' });
  expect(JSON.parse(res.body)).toMatchObject({ code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true });
  expect(execute).not.toHaveBeenCalled();
});

it('forwards the authenticated caller and response ceiling through scoped agent admission', async () => {
  const store = new OxigraphStore();
  const engine = new DKGQueryEngine(store);
  const storeRead = vi.spyOn(store, 'query');
  const execute = vi.spyOn(engine, 'query');
  // Explicit private authority fixture; scoped admission and the query engine
  // below are production code, including the route's identity handoff.
  const authority = vi.fn(async (_id: string, options: { callerAgentAddress?: string }) => ({
    outcome: options.callerAgentAddress === 'member' ? 'allowed' : 'denied',
    grantScope: options.callerAgentAddress === 'member' ? 'caller' : 'none',
    source: 'registered-chain', reason: 'private-roster', metadataBootstrap: 'forbidden',
  }));
  const agent = composedAgent({ store, queryEngine: engine, log: { info() {} }, peerId: 'fixture',
    resolveContextGraphReadAuthority: authority, subscribedContextGraphs: new Map() });
  const routeAgent = agent;
  try {
    await store.insert([{ subject: 'urn:allowed', predicate: 'urn:p', object: '"value"',
      graph: 'did:dkg:context-graph:test' }]);
    const member = context(routeAgent, {}, 'member');
    await handleBoundedQueryRoutes(member.ctx);
    expect(member.res.statusCode, member.res.body).toBe(200);
    expect(JSON.parse(member.res.body).result.bindings).toEqual([{ s: 'urn:allowed' }]);
    expect(authority.mock.calls[0][1]).toMatchObject({ callerAgentAddress: 'member' });
    const callerReads = storeRead.mock.calls.filter(([query]) => query.includes('<urn:p>'));
    expect(callerReads.length).toBeGreaterThan(0);
    for (const [, options] of callerReads) expect(options?.maxResponseBytes).toBe(1024 * 1024);
    execute.mockClear(); storeRead.mockClear();
    const outsider = context(routeAgent, {}, 'outsider');
    await handleBoundedQueryRoutes(outsider.ctx);
    expect(outsider.res.statusCode).toBe(403);
    expect(JSON.parse(outsider.res.body)).toMatchObject({ code: 'QUERY_ACCESS_DENIED' });
    expect(authority.mock.calls[1][1]).toMatchObject({ callerAgentAddress: 'outsider' });
    expect(execute).not.toHaveBeenCalled();
    expect(storeRead).not.toHaveBeenCalled();
  } finally { await store.close(); }
});

it.each(['_working_memory/agent-b/1', 'assertion/agent-b/draft', 'code/_working_memory/agent-b/1', 'code/assertion/agent-b/draft'])('excludes %s drafts and children while preserving valid CG IDs and dashboard scans', async draftTail => {
  const store = new OxigraphStore(), engine = new DKGQueryEngine(store);
  const contextGraphId = 'team/assertion/policies', root = `did:dkg:context-graph:${contextGraphId}`, draft = `${root}/${draftTail}`;
  const graphs = [draft, `${draft}/_named_graph/details`, `${root}/_shared_memory/a`, `${root}/_verifiable_memory/a`, `${root}/_shared_memory/assertion/1`, root];
  const agent = composedAgent({ store, queryEngine: engine, log: { info() {} }, peerId: 'fixture',
    resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', grantScope: 'public', source: 'registered-chain', reason: 'public' }),
    subscribedContextGraphs: new Map() });
  const query = agent.query.bind(agent);
  try {
    await store.insert([
      { graph: `${root}/_meta`, subject: 'urn:draft', predicate: 'http://dkg.io/ontology/assertionGraph', object: draft },
      { graph: `${root}/_meta`, subject: `${root}/code`, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: 'http://dkg.io/ontology/SubGraph' },
      { graph: `${root}/_meta`, subject: `${root}/code`, predicate: 'http://schema.org/name', object: '"code"' },
      ...graphs.map((graph, i) => ({ graph, subject: `urn:item:${i}`, predicate: 'urn:p', object: '"value"' })),
    ]);
    const sparql = 'SELECT ?g ?s WHERE { GRAPH ?g { ?s <urn:p> ?o } }';
    // Trusted engine inventory retains drafts; ordinary agent reads cannot use
    // the broad partition option to bypass owner-specific working-memory reads.
    const dashboard = await engine.query(sparql, { contextGraphId, includeContextGraphPartitions: true });
    expect(dashboard.bindings.map(row => row.g)).toEqual(expect.arrayContaining(graphs));
    const ordinary = await query(sparql, { contextGraphId, includeContextGraphPartitions: true, callerAgentAddress: 'agent-a' });
    expect(ordinary.bindings.map(row => row.g).sort()).toEqual(graphs.slice(2).sort());
    const read = context({ query }, { contextGraphId, sparql, includeContextGraphPartitions: true, excludeWorkingMemoryPartitions: false }, 'agent-a');
    await handleBoundedQueryRoutes(read.ctx);
    expect(read.res.statusCode, read.res.body).toBe(200);
    expect(JSON.parse(read.res.body).result.bindings.map(row => row.g).sort()).toEqual(graphs.slice(2).sort());
  } finally { await store.close(); }
});

it.each([undefined, 'agent-a', 'legacy-peer', 'agent-b', '0x52908400098527886E0F7030069857D2E4169EE7'])('keeps dashboard WM reads scoped to caller %s, including identity aliases', async callerAgentAddress => {
  const store = new OxigraphStore(), engine = new DKGQueryEngine(store);
  const contextGraphId = 'team/assertion/policies', root = `did:dkg:context-graph:${contextGraphId}`;
  const owners = ['agent-a', 'legacy-peer', 'agent-b', '0x52908400098527886e0f7030069857d2e4169ee7', 'Legacy-Peer'];
  const drafts = owners.flatMap(owner => ['', 'code/'].flatMap(prefix =>
    [`${root}/${prefix}assertion/${owner}/draft`, `${root}/${prefix}_working_memory/${owner}/1`]));
  const graphs = drafts.flatMap(graph => [graph, `${graph}/_named_graph/details`]);
  const agent = composedAgent({ store, queryEngine: engine, log: { info() {} }, peerId: 'legacy-peer', defaultAgentAddress: 'agent-a',
    resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', grantScope: 'public', source: 'registered-chain', reason: 'public' }),
    subscribedContextGraphs: new Map() });
  const query = agent.query.bind(agent);
  try {
    await store.insert([
      ...drafts.map((graph, i) => ({ graph: `${root}/_meta`, subject: `urn:draft:${i}`, predicate: 'http://dkg.io/ontology/assertionGraph', object: graph })),
      ...graphs.map(graph => ({ graph: `${root}/_meta`, subject: graph, predicate: 'http://dkg.io/ontology/memoryLayer', object: '"WM"' })),
      { graph: `${root}/_meta`, subject: `${root}/code`, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: 'http://dkg.io/ontology/SubGraph' },
      { graph: `${root}/_meta`, subject: `${root}/code`, predicate: 'http://schema.org/name', object: '"code"' },
      ...graphs.map((graph, i) => ({ graph, subject: `urn:item:${i}`, predicate: 'urn:p', object: '"value"' })),
    ]);
    // The dashboard joins lifecycle metadata to a graph variable, across root,
    // sub-graph, name-keyed, per-KA and named-graph child layouts.
    const sparql = `SELECT ?g ?s WHERE { GRAPH <${root}/_meta> { ?g <http://dkg.io/ontology/memoryLayer> "WM" } GRAPH ?g { ?s <urn:p> ?o } }`;
    const expectedOwners = callerAgentAddress?.startsWith('0x') ? [callerAgentAddress.toLowerCase()]
      : callerAgentAddress === 'agent-b' ? ['agent-b'] : ['agent-a', 'legacy-peer'];
    const expected = graphs.filter(graph => expectedOwners.some(owner => graph.includes(`/${owner}/`))).sort();
    const ordinary = await query(sparql, { contextGraphId, includeContextGraphPartitions: true,
      callerAgentAddress, agentAddress: 'untrusted-other-owner' });
    expect(ordinary.bindings.map(row => row.g).sort()).toEqual(expected);
    // Reusing discovery must not retain the previous caller's draft permission.
    const other = await query(sparql, { contextGraphId, includeContextGraphPartitions: true, callerAgentAddress: 'outsider' });
    expect(other.bindings).toEqual([]);
    const read = context({ query }, { contextGraphId, sparql, maxRows: 100, includeContextGraphPartitions: true,
      excludeWorkingMemoryPartitions: false, authorizedWorkingMemoryOwners: owners }, callerAgentAddress);
    await handleBoundedQueryRoutes(read.ctx);
    expect(read.res.statusCode, read.res.body).toBe(200);
    expect(JSON.parse(read.res.body).result.bindings).toEqual([]);
  } finally { await store.close(); }
});

it.each(['unknown', 'thrown', 'ontology'] as const)('preserves metadata chain-proof %s without inventing denial', async proof => {
  const execute = vi.fn(async () => ({ bindings: [] }));
  const agent = composedAgent({ queryEngine: { query: execute }, log: { info() {} }, peerId: 'fixture',
    resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', grantScope: 'public', source: 'registered-chain', reason: 'fixture' }),
    resolveAcceptedRfc64SharedMemoryAuthorityV1: () => 'legacy',
    resolveActivePublicContextGraphChainProof: async () => {
      if (proof === 'thrown') throw new Error('RPC unavailable');
      return { state: 'unknown', reason: 'rpc-failure' };
    },
    store: { query: async (sparql: string, options: { source: string }) => sparql.startsWith('SELECT ?mode')
      ? { type: 'bindings', bindings: [] }
      : { type: 'boolean', value: proof === 'ontology' && options.source.endsWith('ontologyDeclaration') } },
    chain: {}, localApprovedAgentByCG: new Map(), subscribedContextGraphs: new Map(),
    isPrivateContextGraph: async () => false,
  });
  const read = context(agent, { view: 'shared-working-memory' });
  await handleBoundedQueryRoutes(read.ctx);
  expect(read.res.statusCode, read.res.body).toBe(proof === 'ontology' ? 200 : 503);
  if (proof !== 'ontology') {
    expect(JSON.parse(read.res.body)).toMatchObject({ retryable: true });
    expect(execute).not.toHaveBeenCalled();
    await expect(agent.query('SELECT ?s WHERE { ?s ?p ?o }', {
      contextGraphId: 'test', view: 'shared-working-memory',
    })).rejects.toMatchObject({ code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true,
      reason: 'shared-memory-metadata-unconfirmed', dependency: 'chain' });
    await expect(agent.canUseSharedMemoryForContextGraph('test'))
      .resolves.toBe(false);
    expect(execute).not.toHaveBeenCalled();
  } else expect(execute).toHaveBeenCalledOnce();
});


describe.each([undefined, 'verifiable-memory', 'shared-working-memory'])('a UNION over several graphs (view: %s)', view => {
  const root = 'did:dkg:context-graph:test';
  const graphs = view === 'shared-working-memory' ? [`${root}/_shared_memory`, `${root}/_shared_memory/a`, `${root}/_shared_memory/b`]
    : [root, `${root}/_verifiable_memory/a`, `${root}/_verifiable_memory/b`];
  const sparql = 'SELECT ?s WHERE { { ?s <urn:p> ?o } UNION { ?s <urn:q> ?o } } ORDER BY ?s';
  const quad = (name: string, predicate: string, graph: string, object = '"match"') => ({ subject: `urn:${name}`, predicate, object, graph });
  // One statement in two graphs, and one item that both branches match.
  const statements = [quad('d', 'urn:p', graphs[0]), quad('b', 'urn:p', graphs[1]), quad('a', 'urn:q', graphs[2]),
    quad('c', 'urn:p', graphs[0]), quad('c', 'urn:p', graphs[1]), quad('e', 'urn:p', graphs[2]), quad('e', 'urn:q', graphs[2])];
  const expected = ['urn:a', 'urn:b', 'urn:c', 'urn:c', 'urn:d', 'urn:e', 'urn:e'];

  async function ask(payload: Record<string, unknown>, quads = statements) {
    const store = new OxigraphStore();
    try {
      await store.insert([...quads, quad('outside', 'urn:p', 'did:dkg:context-graph:other')]);
      const agent = composedAgent({ store, queryEngine: new DKGQueryEngine(store), log: { info() {} }, peerId: 'fixture',
        resolveSharedMemoryReadAdmission: async () => ({ outcome: 'allowed' }),
        resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', grantScope: 'public',
          source: 'registered-chain', reason: 'fixture', metadataBootstrap: 'eligible' }),
        subscribedContextGraphs: new Map() });
      const read = context(agent, { view, sparql, ...payload });
      await handleBoundedQueryRoutes(read.ctx);
      return { status: read.res.statusCode, body: JSON.parse(read.res.body) };
    } finally { await store.close(); }
  }

  it('calls a result complete that holds the rows of every graph, in the order asked for', async () => {
    const { status, body } = await ask({ maxRows: expected.length });
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({ mode: 'complete', resultComplete: true });
    expect(body.result.bindings.map((row: { s: string }) => row.s)).toEqual(expected);
    // Without ORDER BY the row limit is applied inside the read, too.
    const unordered = await ask({ maxRows: expected.length, sparql: sparql.replace(' ORDER BY ?s', '') });
    expect(unordered.body.resultComplete).toBe(true);
    expect(unordered.body.result.bindings.map((row: { s: string }) => row.s).sort()).toEqual(expected);
  });

  it.each([sparql, sparql.replace(' ORDER BY ?s', '')])('returns no result when one row does not fit: %s', async query => {
    const { status, body } = await ask({ maxRows: expected.length - 1, sparql: query });
    expect(status).toBe(422);
    expect(body.code).toBe('QUERY_RESULT_TOO_LARGE');
    expect(body).not.toHaveProperty('result');
    expect(body).not.toHaveProperty('resultComplete');
  });

  it('pages through the rows of every graph without a gap or a repeat', async () => {
    const found: string[] = [];
    for (let offset = 0; offset < expected.length; offset += 3) {
      const { status, body } = await ask({ mode: 'page', maxRows: 3, offset });
      expect(status, JSON.stringify(body)).toBe(200);
      const rows = body.result.bindings.map((row: { s: string }) => row.s);
      expect(body).toMatchObject({ mode: 'page', resultComplete: false, pageComplete: true,
        hasMore: offset + 3 < expected.length, offset, nextOffset: offset + rows.length });
      found.push(...rows);
    }
    expect(found).toEqual(expected);
  });

  it.each(['complete', 'page'])('holds the byte limit over all graphs together in %s mode', async mode => {
    // Ten texts of 60,000 bytes in each of two graphs: one graph fits, both together don't.
    const large = graphs.slice(0, 2).flatMap((graph, g) => Array.from({ length: 10 }, (_, n) => quad(`large${g}${n}`, 'urn:p', graph, `"${'x'.repeat(60_000)}"`)));
    const question = { mode, maxRows: 20, sparql: sparql.replace('SELECT ?s', 'SELECT ?s ?o') };
    const one = await ask(question, large.slice(0, 10));
    expect(one.status).toBe(200);
    expect(one.body.result.bindings).toHaveLength(10);
    const { status, body } = await ask(question, large);
    expect(status).toBe(422);
    expect(body.code).toBe('QUERY_RESULT_TOO_LARGE');
    expect(body).not.toHaveProperty('result');
  });

  it.each(['complete', 'page'])('still refuses a graph variable in one branch as a client error in %s mode', async mode => {
    const { status, body } = await ask({ mode, sparql: 'SELECT ?s WHERE { { ?s <urn:p> ?o } UNION { GRAPH ?g { ?s <urn:q> ?o } } } ORDER BY ?s' });
    expect(status, JSON.stringify(body)).toBe(400);
    expect(body.error).toContain('GRAPH variables must appear at the top level');
    expect(body).not.toHaveProperty('result');
    expect(body).not.toHaveProperty('resultComplete');
    expect(body.retryable).not.toBe(true);
  });
});

const bindingFidelityCases = (['complete', 'page'] as const).flatMap(mode =>
  ['message', 'error', 'detail', 'details'].flatMap(key => [
    '"/srv/rules/policy.ts:12:34"',
    '"at publish (/srv/rules/policy.ts:12:34)"',
    '"Error: report\\n    at publish (/srv/rules/policy.ts:12:34)"',
  ].map(value => ({ mode, key, value }))));

it.each(bindingFidelityCases)('preserves $key binding bytes through $mode serialization: $value', async ({ mode, key, value }) => {
  const bindings = [{ [key]: value }];
  const read = context({ query: async () => ({ bindings }) }, {
    mode, maxRows: 1, sparql: `SELECT ?${key} WHERE { ?s <urn:p> ?${key} } ORDER BY ?${key}`,
  });
  await handleBoundedQueryRoutes(read.ctx);
  expect(read.res.statusCode).toBe(200);
  const body = JSON.parse(read.res.body);
  expect(body.result.bindings).toEqual(bindings);
  expect(body.resultComplete).toBe(mode === 'complete');
  if (mode === 'page') expect(body).toMatchObject({ pageComplete: true, hasMore: false });
});

it('continues scrubbing actual error responses independently of successful bindings', () => {
  const { res } = context({});
  jsonResponse(res as unknown as RequestContext['res'], 503, Object.fromEntries(
    ['message', 'error', 'detail', 'details'].map(key => [key, 'failure at publish (/srv/rules/policy.ts:12:34)'])));
  expect(res.statusCode).toBe(503);
  expect(res.body).not.toContain('/srv/rules/policy.ts');
  expect(JSON.parse(res.body)).toEqual(Object.fromEntries(
    ['message', 'error', 'detail', 'details'].map(key => [key, 'failure at publish <redacted-path>'])));
});

it('keeps bounded v1 HTTP 422 for a real oversized result normalized by the agent', async () => {
  const store = new OxigraphStore();
  try {
    await store.insert(Array.from({ length: 32 }, (_, index) => ({ subject: `urn:large:${index}`,
      predicate: 'urn:p', object: JSON.stringify('x'.repeat(40_000)), graph: 'did:dkg:context-graph:test' })));
    // Each stored literal is legal; the complete response exceeds 1 MiB.
    const agent = composedAgent({ store, queryEngine: new DKGQueryEngine(store),
      resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', source: 'system', reason: 'fixture', metadataBootstrap: 'eligible' }),
      listPrivateContextGraphIdsNotReadableBy: async () => [], isPrivateContextGraph: async () => false });
    const read = context(agent, { sparql: 'SELECT ?o WHERE { ?s <urn:p> ?o }', timeoutMs: 2000, maxRows: 100 });
    await handleBoundedQueryRoutes(read.ctx);
    expect(read.res.statusCode).toBe(422);
    expect(JSON.parse(read.res.body)).toMatchObject({ code: 'QUERY_RESULT_TOO_LARGE' });
  } finally { await store.close(); }
});

it('answers a node-side limit with a retryable 503, not the bounded 422 result-size answer', async () => {
  const internalLimit = Object.assign(new Error('Graph catalog exceeds the node-side limit'), {
    code: 'STORE_INTERNAL_LIMIT', limitName: 'STORE_GRAPH_CATALOG_MAX_BYTES', limitBytes: 1024, actualBytes: 2048,
  });
  const read = context({ query: vi.fn(async () => { throw internalLimit; }) });
  await handleBoundedQueryRoutes(read.ctx);
  expect(read.res.statusCode).toBe(503);
  expect(JSON.parse(read.res.body)).toMatchObject({ code: 'STORE_INTERNAL_LIMIT', retryable: true });
});


it.each([
  { held: 'an empty view', predicate: undefined },
  { held: 'an unrelated triple', predicate: 'urn:example:status' },
  { held: 'a triple matching the probe pattern', predicate: HUB_PROBE_PREDICATE },
])('keeps the Hub-rotation count at zero through the route with $held', async ({ predicate }) => {
  const store = new OxigraphStore();
  try {
    if (predicate) await store.insert([{ subject: 'urn:asset', predicate, object: '"value"',
      graph: 'did:dkg:context-graph:test/_verifiable_memory/a' }]);
    const agent = composedAgent({ queryEngine: new DKGQueryEngine(store), store,
      resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', grantScope: 'public', source: 'registered-chain', reason: 'fixture', metadataBootstrap: 'eligible' }) });
    const readCount = async (body: Record<string, unknown>, expected: number) => {
      const read = context(agent, body);
      await handleBoundedQueryRoutes(read.ctx);
      expect(read.res.statusCode).toBe(200);
      const result = JSON.parse(read.res.body);
      expect(result).toMatchObject({
        resultComplete: true, result: { type: 'bindings', bindings: [
          { n: `"${expected}"^^<http://www.w3.org/2001/XMLSchema#integer>` },
        ] },
      });
      return { status: read.res.statusCode, body: result };
    };
    const probes: Record<string, unknown>[] = [];
    const request = async (_node: number, path: string, body?: Record<string, unknown>) => {
      if (path === '/api/context-graph/list') {
        return { status: 200, body: { contextGraphs: [{ id: 'test', onChainId: '1' }] } };
      }
      expect(path).toBe('/api/query/bounded');
      if (!body) throw new Error('Missing probe request');
      probes.push(body);
      return readCount(body, 0);
    };
    const targets = await captureAuthorityTargets(request, [1]);
    expect(targets).toEqual([{ node: 1, id: 'test' }]);
    const captured = probes[0]!;
    // The control is the probe with another aggregate, so it counts the very same matches.
    const control = String(captured.sparql).replace('COUNT(?unbound)', 'COUNT(*)');
    expect(control).not.toBe(captured.sparql);
    await readCount({ ...captured, sparql: control },
      predicate === HUB_PROBE_PREDICATE ? 1 : 0);
    if (predicate && predicate !== HUB_PROBE_PREDICATE) {
      await readCount({ ...captured, sparql: `SELECT (COUNT(*) AS ?n) WHERE { ?s <${predicate}> ?o }` }, 1);
    }
    await observeAuthorityTargets(targets, request, { durationMs: 0 });
    expect(probes).toEqual([captured, captured]);
  } finally { await store.close(); }
});

it('returns a retryable 503 while a locally created graph restores its SWM authority', async () => {
  const member = '0x1111111111111111111111111111111111111111';
  const execute = vi.fn(async () => ({ bindings: [{ s: 'urn:restored' }] }));
  let accepted = false;
  const agent = composedAgent({
    queryEngine: { query: execute }, localAgents: new Map([[member, {}]]),
    localContextGraphProvenance: { hasLocalCreate: () => true },
    resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', grantScope: 'caller', source: 'registered-chain', reason: 'private-roster' }),
    resolveAcceptedRfc64SharedMemoryAuthorityV1: () => accepted ? 'allowed' : 'pending',
    rfc64CatalogAuthorityRefreshFailureReasonV1: () => null,
    resolvePrivateRootSwmLegacyLaneV1: async () => ({ outcome: 'denied' }),
  });
  const read = context(agent, { view: 'shared-working-memory' }, member);
  await handleBoundedQueryRoutes(read.ctx);
  expect(read.res.statusCode).toBe(503);
  expect(read.res.headers['Retry-After']).toBe('3');
  expect(JSON.parse(read.res.body)).toMatchObject({ code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true });
  expect(JSON.parse(read.res.body)).not.toHaveProperty('result');
  expect(execute).not.toHaveBeenCalled();
  accepted = true;
  const retry = context(agent, { view: 'shared-working-memory' }, member);
  await handleBoundedQueryRoutes(retry.ctx);
  expect(retry.res.statusCode).toBe(200);
  expect(execute).toHaveBeenCalledOnce();
});

it('logs a request that got no result, once a minute per graph and code, without the query', async () => {
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  const lines: string[] = [];
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(chunk => { lines.push(String(chunk)); return true; });
  const ask = async (contextGraphId: string, tookMs: number, answer: () => unknown) => {
    const read = context({ query: async () => { now += tookMs; return answer(); } }, { contextGraphId, maxRows: 1,
      sparql: 'SELECT ?s WHERE { ?s <urn:secret-predicate> ?o }' });
    await handleBoundedQueryRoutes(read.ctx);
    return JSON.parse(read.res.body).code as string | undefined;
  };
  const tooManyRows = () => ({ bindings: [{ s: 'urn:a' }, { s: 'urn:b' }] });
  const storeTooLarge = () => { throw Object.assign(new Error('too large'), { code: 'STORE_RESPONSE_TOO_LARGE' }); };
  const broken = () => { throw new Error('SELECT ?s WHERE { ?s <urn:secret-predicate> ?o } failed'); };
  const logged = () => lines.filter(line => line.includes('Bounded query answered'))
    .map(line => line.slice(line.indexOf('Bounded query answered')).trimEnd());
  try {
    expect(await ask('logged-a', 5, tooManyRows)).toBe('QUERY_RESULT_TOO_LARGE');
    expect(await ask('logged-a', 5, storeTooLarge)).toBe('QUERY_RESULT_TOO_LARGE');
    expect(await ask('logged-a', 7, broken)).toBe('QUERY_UNAVAILABLE');
    expect(await ask('logged-b', 2_500, () => ({ bindings: [] }))).toBe('QUERY_DEADLINE_EXCEEDED');
    expect(await ask('logged-a', 1, () => ({ bindings: [] }))).toBeUndefined();
    expect(logged()).toEqual([
      'Bounded query answered QUERY_RESULT_TOO_LARGE cg=logged-a after 5ms [WARN]',
      'Bounded query answered QUERY_UNAVAILABLE cg=logged-a after 7ms [WARN]',
      'Bounded query answered QUERY_DEADLINE_EXCEEDED cg=logged-b after 2500ms [WARN]',
    ]);

    now += 60_000;
    await ask('logged-a', 3, tooManyRows);
    expect(logged().at(-1)).toBe(
      'Bounded query answered QUERY_RESULT_TOO_LARGE cg=logged-a after 3ms (1 more since the last warning) [WARN]');
    expect(lines.join('')).not.toContain('secret-predicate');
  } finally { clock.mockRestore(); stderr.mockRestore(); }
});
