// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/dkg-agent.js';
import { contextGraphAssertionUri, assertionLifecycleUri, contextGraphMetaUri, contextGraphLayerUri, contextGraphLayerUriCandidates, MemoryLayer } from '@origintrail-official/dkg-core';
import { DKGQueryEngine, QUERY_CATALOG_MAX_RESPONSE_BYTES, type QueryOptions } from '@origintrail-official/dkg-query';
import { markCoreTrustedGraph } from '../src/public-snapshot-evidence.js';

const stores: OxigraphStore[] = [];
afterEach(async () => { await Promise.all(stores.splice(0).map(store => store.close())); });

const A = '0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa';
const B = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const PEER = 'LegacyPeer';
function node(defaultAgentAddress: string | undefined = A) {
  const query = vi.fn(async (_sparql: string, _options?: QueryOptions) => ({ bindings: [{ value: 'visible' }] }));
  const store = new OxigraphStore();
  stores.push(store);
  const agent = Object.create(DKGAgent.prototype) as DKGAgent;
  Object.assign(agent, {
    defaultAgentAddress, config: {}, log: { info() {}, warn() {}, debug() {}, error() {} },
    store, queryEngine: { query }, subscribedContextGraphs: new Map(),
    resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', grantScope: 'public', source: 'system', reason: 'test', metadataBootstrap: 'eligible' }),
    canReadContextGraph: async () => true, isPrivateContextGraph: async () => false,
    listPrivateContextGraphIdsNotReadableBy: async () => [],
  });
  Object.defineProperty(agent, 'peerId', { value: PEER, configurable: true });
  return { agent, query };
}
const sparql = 'SELECT ?s WHERE { ?s ?p ?o }';
describe('agent-owned working-memory identity aliases', () => {
  it.each([
    ['default caller omitted target', A, undefined, PEER, [A]],
    ['default target retains case', A.toLowerCase(), A.toUpperCase(), A.toUpperCase(), [PEER]],
    ['legacy text target remains case-insensitive', A, PEER.toLowerCase(), PEER.toLowerCase(), [A]],
    ['co-tenant omitted target stays private', B, undefined, B, undefined],
    ['unauthenticated default stays wallet-first', undefined, undefined, A, [PEER]],
  ] as const)('%s', async (_name, callerAgentAddress, agentAddress, expectedAddress, aliases) => {
    const fixture = node();
    await fixture.agent.query(sparql, { contextGraphId: 'cg-1', view: 'working-memory', callerAgentAddress, agentAddress });
    expect(fixture.query).toHaveBeenCalledOnce();
    expect(fixture.query.mock.calls[0][1]).toMatchObject({ agentAddress: expectedAddress });
    expect(fixture.query.mock.calls[0][1]?.agentAddressAliases).toEqual(aliases);
  });
  it.each([[B, A], [B, PEER], [A, B]] as const)('denies caller %s targeting %s', async (callerAgentAddress, agentAddress) => {
    const fixture = node();
    expect(await fixture.agent.query(sparql, { contextGraphId: 'cg-1', view: 'working-memory', callerAgentAddress, agentAddress })).toEqual({ bindings: [] });
    expect(fixture.query).not.toHaveBeenCalled();
  });
  it.each([
    [undefined, undefined, PEER], [false, undefined, PEER],
    [true, undefined, A], [true, PEER, PEER],
  ] as const)('resolves named wallet preference %s with target %s', async (useCallerWallet, agentAddress, expected) => {
    const fixture = node();
    await fixture.agent.query(sparql, { contextGraphId: 'cg-1', view: 'working-memory',
      assertionName: 'chat-turns', callerAgentAddress: A, agentAddress, useCallerWallet });
    expect(fixture.query.mock.calls[0][1]).toMatchObject({ agentAddress: expected });
  });
  it('falls back to the peer when no default wallet exists', async () => {
    const fixture = node(undefined);
    // Default parameters are intentionally bypassed for this historical mode.
    Object.assign(fixture.agent, { defaultAgentAddress: undefined });
    await fixture.agent.query(sparql, { contextGraphId: 'cg-1', view: 'working-memory' });
    expect(fixture.query.mock.calls[0][1]).toMatchObject({ agentAddress: PEER });
    expect(fixture.query.mock.calls[0][1]?.agentAddressAliases).toBeUndefined();
  });
});

it.each([
  [undefined, [A, PEER]], [A, [A, PEER]], [PEER, [PEER, A]], [B, [B]],
] as const)('shares draft policy across query, inventory and statistics for %s', async (caller, owners) => {
  const { agent, query } = node();
  const inventory = vi.fn(async () => []);
  const statistics = vi.fn(async () => []);
  Object.assign(agent.queryEngine, { listContextGraphQueryPartitionReads: inventory, readContextGraphNamedGraphStats: statistics });
  await agent.query(sparql, { contextGraphId: 'cg-1', callerAgentAddress: caller });
  await agent.listContextGraphQueryPartitionReads('cg-1', { callerAgentAddress: caller });
  await agent.readContextGraphNamedGraphStats('cg-1', { callerAgentAddress: caller });
  const expected = { kind: 'owners', owners };
  expect(query.mock.calls[0][1]?.draftAccess).toEqual(expected);
  expect(inventory).toHaveBeenCalledWith('cg-1', expect.objectContaining({ draftAccess: expected }));
  expect(statistics).toHaveBeenCalledWith('cg-1', expect.objectContaining({ draftAccess: expected }), expect.any(Function));
});
it('keeps explicit draft exclusion on ordinary queries', async () => {
  const { agent, query } = node();
  await agent.query(sparql, { contextGraphId: 'cg-1', callerAgentAddress: A, excludeWorkingMemoryPartitions: true });
  expect(query.mock.calls[0][1]?.draftAccess).toEqual({ kind: 'none' });
});


it.each(['readable', 'trust-changes', 'cancelled'] as const)('runs real named-graph statistics with agent guards: %s', async mode => {
  const { agent } = node();
  const graph = 'did:dkg:context-graph:stats-agent/_verifiable_memory/a/1';
  await agent.store.insert([1, 2].map(i => ({ subject: 'urn:entity', predicate: `urn:p:${i}`, object: '"value"', graph })));
  Object.assign(agent, { queryEngine: new DKGQueryEngine(agent.store) });
  const controller = new AbortController(), reason = new Error('caller cancelled after aggregate');
  const originalQuery = agent.store.query.bind(agent.store);
  const reads = vi.spyOn(agent.store, 'query').mockImplementation(async (sparql, options) => {
    const result = await originalQuery(sparql, options);
    if (sparql.includes('COUNT(DISTINCT ?s)')) {
      if (mode === 'trust-changes') await markCoreTrustedGraph(agent.store, 'stats-agent');
      if (mode === 'cancelled') controller.abort(reason);
    }
    return result;
  });
  const stats = agent.readContextGraphNamedGraphStats('stats-agent', { callerAgentAddress: A,
    signal: controller.signal, priority: 'normal', source: 'test.stats-agent' });
  if (mode === 'trust-changes') await expect(stats).rejects.toMatchObject({ code: 'CORE_CACHE_QUERY_TRUST_REQUIRED' });
  else if (mode === 'cancelled') await expect(stats).rejects.toBe(reason);
  else await expect(stats).resolves.toContainEqual({ graph, entityCount: 1, tripleCount: 2 });
  expect(reads.mock.calls.filter(([sparql]) => sparql.includes('COUNT(DISTINCT ?s)'))).toHaveLength(1);
});


it.each(['inventory', 'statistics'] as const)('refuses node-only authority for an unrelated %s caller before store reads', async mode => {
  const { agent } = node();
  Object.assign(agent, { resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', grantScope: 'node' }) });
  const inventory = vi.fn(async () => []), statistics = vi.fn(async () => []);
  Object.assign(agent.queryEngine, { listContextGraphQueryPartitionReads: inventory, readContextGraphNamedGraphStats: statistics });
  expect(await (mode === 'inventory' ? agent.listContextGraphQueryPartitionReads('private', { callerAgentAddress: B })
    : agent.readContextGraphNamedGraphStats('private', { callerAgentAddress: B }))).toEqual([]);
  expect(inventory).not.toHaveBeenCalled(); expect(statistics).not.toHaveBeenCalled();
});

it.each(['trusted-node', 'caller-downgraded'] as const)('checks caller scope for statistics batches: %s', async mode => {
  const { agent } = node();
  const graph = 'did:dkg:context-graph:stats-scope/_verifiable_memory/a/1';
  await agent.store.insert([{ subject: 'urn:entity', predicate: 'urn:p', object: '"value"', graph }]);
  const authority = vi.fn().mockResolvedValue({ outcome: 'allowed', grantScope: 'node' });
  if (mode === 'caller-downgraded') authority.mockResolvedValueOnce({ outcome: 'allowed', grantScope: 'caller' });
  Object.assign(agent, { queryEngine: new DKGQueryEngine(agent.store), resolveContextGraphReadAuthority: authority });
  const reads = vi.spyOn(agent.store, 'query');
  const callerAgentAddress = mode === 'trusted-node' ? undefined : B;
  const result = await agent.readContextGraphNamedGraphStats('stats-scope', { callerAgentAddress });
  const aggregates = reads.mock.calls.filter(([sparql]) => sparql.includes('COUNT(DISTINCT ?s)'));
  if (mode === 'trusted-node') {
    expect(result).toContainEqual({ graph, entityCount: 1, tripleCount: 1 });
    expect(aggregates).toHaveLength(1);
    expect(await agent.listContextGraphQueryPartitionReads('stats-scope')).toContainEqual(expect.objectContaining({ graph }));
  } else { expect(result).toEqual([]); expect(aggregates).toHaveLength(0); }
  expect(authority.mock.calls.length).toBeGreaterThanOrEqual(2);
});


it('rechecks caller authority after the first statistics batch before reading the ninth graph', async () => {
  const { agent } = node(); const id = 'stats-batch-revocation';
  const graphs = Array.from({ length: 9 }, (_, n) => `did:dkg:context-graph:${id}/_verifiable_memory/a/${n}`);
  await agent.store.insert(graphs.map((graph, n) => ({ graph, subject: `urn:entity:${n}`, predicate: 'urn:p', object: '"v"' })));
  let revoked = false;
  const authority = vi.fn(async () => ({ outcome: 'allowed', grantScope: revoked ? 'node' : 'caller' }));
  Object.assign(agent, { queryEngine: new DKGQueryEngine(agent.store), resolveContextGraphReadAuthority: authority });
  const original = agent.store.query.bind(agent.store);
  const aggregateGraphs: string[][] = [];
  const reads = vi.spyOn(agent.store, 'query').mockImplementation(async (sparql, opts) => {
    const result = await original(sparql, opts);
    if (sparql.includes('COUNT(DISTINCT ?s)')) {
      aggregateGraphs.push(graphs.filter(graph => sparql.includes(`<${graph}>`)));
      revoked = true;
    }
    return result;
  });
  const stats = await agent.readContextGraphNamedGraphStats(id, { callerAgentAddress: B });
  expect(aggregateGraphs).toEqual([graphs.slice(0, 8)]);
  expect(stats.map(row => row.graph).sort()).toEqual(graphs.slice(0, 8));
  expect(stats.some(row => row.graph === graphs[8])).toBe(false);
  expect(authority.mock.calls.length).toBeGreaterThanOrEqual(3);
  expect(reads.mock.calls.filter(([sparql]) => sparql.includes('COUNT(DISTINCT ?s)'))).toHaveLength(1);
});

it('prefers an exact named wallet draft and requires an unambiguous fallback', async () => {
  const { agent } = node();
  Object.assign(agent, { queryEngine: new DKGQueryEngine(agent.store) });
  const id = 'named-drafts';
  const lower = A.toLowerCase(), alternate = '0x' + A.slice(2).toUpperCase();
  const seed = async (author: string, number: number) => {
    const graph = contextGraphMetaUri(id);
    const subject = assertionLifecycleUri(id, author, 'notes');
    await agent.store.insert([
      { graph, subject, predicate: 'http://dkg.io/ontology/assertionName', object: '"notes"' },
      { graph, subject, predicate: 'http://dkg.io/ontology/kaId', object: `"${number}"` },
      // Historical numbered rows may exist only under the stored spelling.
      { graph: contextGraphLayerUriCandidates(id, MemoryLayer.WorkingMemory, author, number).at(-1)!,
        subject: 'urn:draft:' + number, predicate: 'urn:title', object: '"draft"' },
    ]);
  };
  const read = (agentAddress: string) => agent.query(sparql, {
    contextGraphId: id, view: 'working-memory', callerAgentAddress: A, agentAddress, assertionName: 'notes',
  });
  await seed(A, 1);
  const reads = vi.spyOn(agent.store, 'query');
  expect((await read(alternate)).bindings).toEqual([{ s: 'urn:draft:1' }]);
  const lookups = () => reads.mock.calls.map(([text]) => text).filter(text => text.includes('/ontology/kaId>'));
  expect(lookups()).toHaveLength(2);
  expect(lookups()[1]).toContain('LCASE');
  await agent.store.insert(Array.from({ length: 1000 }, (_, n) => ({
    graph: contextGraphMetaUri(id), subject: assertionLifecycleUri(id, A, 'other-' + n),
    predicate: 'http://dkg.io/ontology/kaId', object: JSON.stringify(String(n + 20)),
  })));
  reads.mockClear();
  expect((await read(A)).bindings).toEqual([{ s: 'urn:draft:1' }]);
  expect(lookups()).toHaveLength(1);
  expect(lookups()[0]).toContain('<' + assertionLifecycleUri(id, A, 'notes') + '>');
  expect(lookups()[0]).not.toContain('LCASE');
  await seed(lower, 2);
  const third = '0xa' + A.slice(3);
  await seed(third, 3);
  expect((await read(third)).bindings).toEqual([{ s: 'urn:draft:3' }]);
  expect((await read(A)).bindings).toEqual([{ s: 'urn:draft:1' }]);
  expect((await read(lower)).bindings).toEqual([{ s: 'urn:draft:2' }]);
  await expect(read(alternate)).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_CORRUPT' });
});

it.each(['legacy', 'numbered'])('keeps the exact %s draft without an assertionName triple', async layout => {
  const { agent } = node();
  Object.assign(agent, { queryEngine: new DKGQueryEngine(agent.store) });
  const id = 'exact-draft', other = A.toLowerCase(), graph = contextGraphMetaUri(id);
  const otherSubject = assertionLifecycleUri(id, other, 'notes');
  const ka = 'http://dkg.io/ontology/kaId';
  const exact = layout === 'legacy' ? contextGraphAssertionUri(id, A, 'notes')
    : contextGraphLayerUri(id, MemoryLayer.WorkingMemory, A, 2);
  await agent.store.insert([
    { graph, subject: otherSubject, predicate: 'http://dkg.io/ontology/assertionName', object: '"notes"' },
    { graph, subject: otherSubject, predicate: ka, object: '"1"' },
    { graph: contextGraphLayerUri(id, MemoryLayer.WorkingMemory, other, 1),
      subject: 'urn:other', predicate: 'urn:title', object: '"other"' },
    ...(layout === 'legacy' ? [] : [{ graph, subject: assertionLifecycleUri(id, A, 'notes'), predicate: ka, object: '"2"' }]),
    { graph: exact, subject: 'urn:exact', predicate: 'urn:title', object: '"exact"' },
  ]);
  const result = await agent.query(sparql, { contextGraphId: id, view: 'working-memory',
    agentAddress: A, callerAgentAddress: A, assertionName: 'notes' });
  expect(result.bindings).toEqual([{ s: 'urn:exact' }]);
});

it('checks trust before the numbered peer-ID allocation and accepts long SDK names', async () => {
  const { agent } = node();
  Object.assign(agent, { queryEngine: new DKGQueryEngine(agent.store) });
  const id = 'numbered-peer', name = 'legacy'.repeat(50);
  await agent.store.insert([
    { graph: contextGraphMetaUri(id), subject: assertionLifecycleUri(id, PEER, name),
      predicate: 'http://dkg.io/ontology/kaId', object: '"17"' },
    { graph: contextGraphLayerUri(id, MemoryLayer.WorkingMemory, PEER, 17),
      subject: 'urn:peer-only', predicate: 'urn:title', object: '"peer"' },
  ]);
  const options = { contextGraphId: id, view: 'working-memory', callerAgentAddress: A, assertionName: name } as const;
  await markCoreTrustedGraph(agent.store, id);
  const reads = vi.spyOn(agent.store, 'query');
  const allocations = () => reads.mock.calls.filter(([text]) => text.includes('/ontology/kaId>'));
  await expect(agent.query(sparql, options)).rejects.toMatchObject({ code: 'CORE_CACHE_QUERY_TRUST_REQUIRED' });
  expect(allocations()).toHaveLength(0);
  const result = await agent.query(sparql, { ...options, chainEvidenceMode: 'core-cache' });
  expect(result.bindings).toEqual([{ s: 'urn:peer-only' }]);
  expect(allocations()).toHaveLength(1);
});

it('checks wallet authorization and snapshot trust before reading draft metadata', async () => {
  const { agent } = node();
  Object.assign(agent, { queryEngine: new DKGQueryEngine(agent.store) });
  const id = 'named-trust';
  const subject = assertionLifecycleUri(id, A, 'notes');
  await agent.store.insert([
    { graph: contextGraphMetaUri(id), subject, predicate: 'http://dkg.io/ontology/assertionName', object: '"notes"' },
    { graph: contextGraphAssertionUri(id, A, 'notes'), subject: 'urn:allowed', predicate: 'urn:name', object: '"ok"' },
  ]);
  const options = { contextGraphId: id, view: 'working-memory', agentAddress: A.toLowerCase(),
    callerAgentAddress: A, assertionName: 'notes' } as const;
  const reads = vi.spyOn(agent.store, 'query');
  const lookups = () => reads.mock.calls.filter(([text]) => text.includes('/ontology/assertionName>'));
  expect((await agent.query(sparql, { ...options, callerAgentAddress: B })).bindings).toEqual([]);
  expect(lookups()).toHaveLength(0);
  await markCoreTrustedGraph(agent.store, id);
  await expect(agent.query(sparql, options)).rejects.toMatchObject({ code: 'CORE_CACHE_QUERY_TRUST_REQUIRED' });
  expect(lookups()).toHaveLength(0);
  const result = await agent.query(sparql, { ...options, chainEvidenceMode: 'core-cache' });
  expect(result.bindings).toEqual([{ s: 'urn:allowed' }]);
  expect(lookups()).toHaveLength(1);
});

it('keeps named wallet resolution on the bounded request lane and cancels before execution', async () => {
  const { agent } = node();
  Object.assign(agent, { queryEngine: new DKGQueryEngine(agent.store) });
  const controller = new AbortController();
  const original = agent.store.query.bind(agent.store);
  const predicate = 'urn:cancel-check:caller-predicate';
  const query = 'SELECT ?s WHERE { ?s <' + predicate + '> ?o }';
  const options = { contextGraphId: 'named-drafts', view: 'working-memory', agentAddress: A,
    assertionName: 'notes', callerAgentAddress: A, priority: 'background' } as const;
  await agent.store.insert([{
    graph: contextGraphAssertionUri(options.contextGraphId, A, 'notes'),
    subject: 'urn:allowed', predicate, object: '"ok"',
  }]);
  let entered!: () => void;
  const start = new Promise<void>(resolve => { entered = resolve; });
  const reads = vi.spyOn(agent.store, 'query').mockImplementation(async (sparql, options) => {
    if (!sparql.includes('/ontology/kaId>') || options?.signal !== controller.signal) return original(sparql, options);
    entered();
    return new Promise((_, reject) => options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), { once: true }));
  });
  const result = agent.query(query, { ...options, signal: controller.signal });
  await start;
  expect(reads.mock.calls.at(-1)?.[1]).toMatchObject({ signal: controller.signal, priority: 'background',
    maxResponseBytes: QUERY_CATALOG_MAX_RESPONSE_BYTES, maxLiteralHydrationBytes: QUERY_CATALOG_MAX_RESPONSE_BYTES });
  controller.abort(new Error('cancelled named read'));
  await expect(result).rejects.toBe(controller.signal.reason);
  const executed = () => reads.mock.calls.some(([text]) => text.includes(predicate));
  expect(executed()).toBe(false);
  expect((await agent.query(query, options)).bindings).toEqual([{ s: 'urn:allowed' }]);
  expect(executed()).toBe(true);
});
