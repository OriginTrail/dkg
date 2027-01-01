// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import type { QueryOptions } from '@origintrail-official/dkg-query';
import { DKGAgent } from '../src/dkg-agent.js';
import { getAddress } from 'ethers';

const stores: OxigraphStore[] = [];
afterEach(async () => { await Promise.all(stores.splice(0).map(store => store.close())); });

const OWNER = getAddress('0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
const OTHER = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
const COUNT = 'SELECT (COUNT(*) AS ?cnt) WHERE { ?s ?p ?o }';
const NO_DATA_COUNT = { semantics: 'per-asset', bindings: [{ cnt: '"0"^^<http://www.w3.org/2001/XMLSchema#integer>' }] };

/** A node whose engine would answer a count of 4, behind the query method's own read gates. */
function node(overrides: Record<string, unknown> = {}) {
  const query = vi.fn(async (_sparql: string, _options?: QueryOptions) => (
    { bindings: [{ cnt: '"4"^^<http://www.w3.org/2001/XMLSchema#integer>' }] }
  ));
  const store = new OxigraphStore();
  stores.push(store);
  const agent = Object.create(DKGAgent.prototype) as DKGAgent;
  Object.assign(agent, {
    defaultAgentAddress: OWNER, config: {}, log: { info() {}, warn() {}, debug() {}, error() {} },
    store, queryEngine: { query }, subscribedContextGraphs: new Map(),
    resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', grantScope: 'public', source: 'system', reason: 'test', metadataBootstrap: 'eligible' }),
    resolveSharedMemoryReadAdmission: async () => ({ outcome: 'allowed' }),
    ...overrides,
  });
  Object.defineProperty(agent, 'peerId', { value: 'RefusedAggregatePeer', configurable: true });
  return { agent, query };
}

// A refused read answers what the query returns over no data. For a count
// that is one row of 0, which is the row the caller reads.
describe('a count the node refuses to read', () => {
  it('reads as a count of nothing when the caller may not read the graph', async () => {
    const { agent, query } = node({
      resolveContextGraphReadAuthority: async () => ({ outcome: 'denied', source: 'registered-chain', reason: 'no-read-authority' }),
    });
    expect(await agent.query(COUNT, { contextGraphId: 'cg-1', view: 'verifiable-memory', callerAgentAddress: OTHER }))
      .toEqual(NO_DATA_COUNT);
    expect(query).not.toHaveBeenCalled();
  });

  it('reads as a count of nothing when shared memory is closed to the caller', async () => {
    const { agent, query } = node({ resolveSharedMemoryReadAdmission: async () => ({ outcome: 'denied' }) });
    expect(await agent.query(COUNT, { contextGraphId: 'cg-1', view: 'shared-working-memory', callerAgentAddress: OTHER }))
      .toEqual(NO_DATA_COUNT);
    expect(query).not.toHaveBeenCalled();
  });

  it('applies SWM admission to attribution metadata even without an SWM view', async () => {
    const { agent, query } = node({ resolveSharedMemoryReadAdmission: async () => ({ outcome: 'denied' }) });
    expect(await agent.query(COUNT, { contextGraphId: 'cg-1', callerAgentAddress: OTHER,
      includeContextGraphPartitions: true, includeSharedMemoryMeta: true })).toEqual(NO_DATA_COUNT);
    expect(query).not.toHaveBeenCalled();
  });

  it('applies shared-memory admission to the typed statistics operation', async () => {
    const admission = vi.fn(async () => ({ outcome: 'denied' }));
    const execute = vi.fn(async () => []);
    const { agent } = node({ resolveSharedMemoryReadAdmission: admission,
      queryEngine: { readContextGraphNamedGraphStats: (_cg: string, _options: unknown,
        gate: import('@origintrail-official/dkg-query').NamedGraphStatsBatchGate) => gate('shared-memory', execute) } });
    expect(await agent.readContextGraphNamedGraphStats('cg-1', { callerAgentAddress: OTHER })).toEqual([]);
    expect(admission).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  });

  it('forwards metadata expansion only after shared-memory admission succeeds', async () => {
    const admission = vi.fn(async () => ({ outcome: 'allowed' }));
    const { agent, query } = node({ resolveSharedMemoryReadAdmission: admission });
    await agent.query(COUNT, { contextGraphId: 'cg-1', callerAgentAddress: OTHER,
      includeContextGraphPartitions: true, includeSharedMemoryMeta: true });
    expect(admission).toHaveBeenCalledOnce();
    expect(query.mock.calls[0][1]).toMatchObject({ includeContextGraphPartitions: true, includeSharedMemoryMeta: true });
  });

  it('preserves caller cancellation rather than presenting it as an empty legacy read', async () => {
    const controller = new AbortController(), reason = new Error('caller cancelled during admission');
    const { agent, query } = node({ resolveSharedMemoryReadAdmission: async () => {
      controller.abort(reason); return { outcome: 'unavailable', error: reason };
    } });
    await expect(agent.query(COUNT, { contextGraphId: 'cg-1', view: 'shared-working-memory',
      callerAgentAddress: OTHER, signal: controller.signal })).rejects.toBe(reason);
    expect(query).not.toHaveBeenCalled();
  });

  it('reads as a count of nothing for another agent\'s working memory', async () => {
    const { agent, query } = node();
    expect(await agent.query(COUNT, { contextGraphId: 'cg-1', view: 'working-memory', callerAgentAddress: OTHER, agentAddress: OWNER }))
      .toEqual(NO_DATA_COUNT);
    expect(query).not.toHaveBeenCalled();
  });

  it('is the engine\'s own answer for a caller who may read', async () => {
    const { agent, query } = node();
    expect(await agent.query(COUNT, { contextGraphId: 'cg-1', view: 'verifiable-memory', callerAgentAddress: OWNER }))
      .toEqual({ bindings: [{ cnt: '"4"^^<http://www.w3.org/2001/XMLSchema#integer>' }] });
    expect(query).toHaveBeenCalledOnce();
  });
});


describe('shared-memory readiness for a local creator after restart', () => {
  const pending = { outcome: 'pending', source: 'catalog-authority' } as const;
  const options = { contextGraphId: 'cg-1', view: 'shared-working-memory' as const };
  function waitingNode(localCreate = true, callerAllowed = true) {
    return node({
      localContextGraphProvenance: { hasLocalCreate: () => localCreate },
      localAgents: new Map([[OWNER, {}]]),
      resolveSharedMemoryReadAdmission: async () => pending,
      ...(callerAllowed ? {} : { resolveContextGraphReadAuthority: async () => ({
        outcome: 'denied', source: 'registered-chain', reason: 'no-read-authority',
      }) }),
    });
  }

  it.each([undefined, OWNER, OWNER.toLowerCase()])('reports a retryable wait to the local creator (%s)', async callerAgentAddress => {
    const { agent, query } = waitingNode();
    await expect(agent.query(COUNT, { ...options, callerAgentAddress })).rejects.toMatchObject({
      code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true,
      reason: 'shared-memory-catalog-authority-pending', dependency: 'local-state',
    });
    expect(query).not.toHaveBeenCalled();
    Object.assign(agent, { resolveSharedMemoryReadAdmission: async () => ({ outcome: 'allowed' }) });
    expect(await agent.query(COUNT, { ...options, callerAgentAddress })).toEqual({
      bindings: [{ cnt: '"4"^^<http://www.w3.org/2001/XMLSchema#integer>' }],
    });
    expect(query).toHaveBeenCalledOnce();
  });

  it.each([
    [false, true, OWNER], [true, true, OTHER], [true, false, OWNER],
  ])('keeps denials unchanged without local creation, local identity or a fresh grant (%s/%s/%s)', async (created, allowed, callerAgentAddress) => {
    const { agent, query } = waitingNode(created, allowed);
    expect(await agent.query(COUNT, { ...options, callerAgentAddress })).toEqual(NO_DATA_COUNT);
    expect(query).not.toHaveBeenCalled();
  });

  it.each(['node', 'caller', 'public'] as const)('keeps %s grants distinct for explicit callers and trusted reads', async grantScope => {
    const { agent, query } = waitingNode();
    Object.assign(agent, { resolveContextGraphReadAuthority: async () => ({
      outcome: 'allowed', grantScope, source: 'legacy-local', reason: 'legacy-membership', metadataBootstrap: 'eligible',
    }) });
    const readiness = { code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', reason: 'shared-memory-catalog-authority-pending' };
    const read = agent.query(COUNT, { ...options, callerAgentAddress: OWNER });
    if (grantScope === 'node') {
      expect(await read).toEqual(NO_DATA_COUNT);
      await expect(agent.query(COUNT, { ...options, callerAgentAddress: OWNER, accessDenied: 'error' }))
        .rejects.toMatchObject({ code: 'QUERY_ACCESS_DENIED' });
    } else await expect(read).rejects.toMatchObject(readiness);
    await expect(agent.query(COUNT, options)).rejects.toMatchObject(readiness);
    expect(query).not.toHaveBeenCalled();

    const execute = vi.fn(async () => []);
    Object.assign(agent, { queryEngine: { readContextGraphNamedGraphStats: (_cg: string, _options: unknown,
      gate: import('@origintrail-official/dkg-query').NamedGraphStatsBatchGate) => gate('shared-memory', execute) } });
    expect(await agent.readContextGraphNamedGraphStats('cg-1', { callerAgentAddress: OWNER })).toEqual([]);
    expect(await agent.readContextGraphNamedGraphStats('cg-1')).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });

  it('does not consult local eligibility for settled admission or node-only caller grants', async () => {
    const { agent, query } = waitingNode();
    const provenance = vi.fn(() => { throw new Error('must stay lazy'); });
    Object.assign(agent, { localContextGraphProvenance: { hasLocalCreate: provenance },
      resolveContextGraphReadAuthority: async () => ({ outcome: 'allowed', grantScope: 'node',
        source: 'legacy-local', reason: 'node-member', metadataBootstrap: 'eligible' }) });
    expect(await agent.query(COUNT, { ...options, callerAgentAddress: OWNER })).toEqual(NO_DATA_COUNT);
    Object.assign(agent, { resolveSharedMemoryReadAdmission: async () => ({ outcome: 'denied' }) });
    expect(await agent.query(COUNT, options)).toEqual(NO_DATA_COUNT);
    expect(provenance).not.toHaveBeenCalled();
    expect(query).not.toHaveBeenCalled();
  });

  it('does not turn a refusal by an accepted policy into a readiness wait', async () => {
    const { agent, query } = waitingNode();
    Object.assign(agent, { resolveSharedMemoryReadAdmission: async () => ({ outcome: 'denied' }) });
    expect(await agent.query(COUNT, options)).toEqual(NO_DATA_COUNT);
    expect(query).not.toHaveBeenCalled();
  });

  it('leaves the statistics of shared memory out while it waits, without running their read', async () => {
    const { agent } = waitingNode();
    const execute = vi.fn(async () => []);
    Object.assign(agent, { queryEngine: {
      readContextGraphNamedGraphStats: (_cg: string, _options: unknown,
        gate: import('@origintrail-official/dkg-query').NamedGraphStatsBatchGate) => gate('shared-memory', execute),
    } });
    expect(await agent.readContextGraphNamedGraphStats('cg-1')).toEqual([]);
    expect(execute).not.toHaveBeenCalled();
  });
});

describe('shared-memory readiness for a public graph on the chain', () => {
  const options = { contextGraphId: 'cg-1', view: 'shared-working-memory' as const };
  const rows = { bindings: [{ cnt: '"4"^^<http://www.w3.org/2001/XMLSchema#integer>' }] };
  const publicOnChain = { outcome: 'allowed', grantScope: 'public', source: 'registered-chain', reason: 'chain-public', metadataBootstrap: 'eligible' };
  const callers = [['a local agent', OWNER], ['a foreign caller', OTHER], ['no caller', undefined]] as const;
  const admissions = [
    ['a pending catalog', { outcome: 'pending', source: 'catalog-authority' },
      'shared-memory-catalog-authority-pending', 'local-state'],
    ['unconfirmed metadata', { outcome: 'unavailable', source: 'confirmed-metadata', confirmation: {
      outcome: 'unavailable', source: 'chain-proof', proof: { state: 'unknown', reason: 'rpc-failure' },
    } }, 'shared-memory-metadata-unconfirmed', 'chain'],
  ] as const;

  const stat = (graph: string) => ({ graph, triples: 1 });

  /** A node that did not create the graph, unless told so, with a public and a shared-memory statistics batch. */
  function waitingNode(admission: unknown, authority: unknown = publicOnChain, localCreate = false) {
    const execute = vi.fn(async () => [stat('urn:shared')]);
    const built = node({
      localContextGraphProvenance: { hasLocalCreate: () => localCreate },
      localAgents: new Map([[OWNER, {}]]),
      resolveContextGraphReadAuthority: async () => authority,
      resolveSharedMemoryReadAdmission: async () => admission,
    });
    Object.assign(built.agent, { queryEngine: { query: built.query,
      readContextGraphNamedGraphStats: async (_cg: string, _options: unknown,
        gate: import('@origintrail-official/dkg-query').NamedGraphStatsBatchGate) => [
        ...await gate('public', async () => [stat('urn:verified')] as never),
        ...await gate('shared-memory', execute as never),
      ] } });
    return { ...built, execute };
  }

  describe.each(admissions)('%s', (_name, admission, reason, dependency) => {
    const wait = { code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true,
      source: 'registered-chain', reason, dependency };

    it.each(callers)('asks %s to retry the query, keeps the verified statistics, then answers', async (_who, callerAgentAddress) => {
      const { agent, query, execute } = waitingNode(admission);
      await expect(agent.query(COUNT, { ...options, callerAgentAddress })).rejects.toMatchObject(wait);
      await expect(agent.query(COUNT, { ...options, callerAgentAddress, accessDenied: 'error' })).rejects.toMatchObject(wait);
      expect(await agent.readContextGraphNamedGraphStats('cg-1', { callerAgentAddress })).toEqual([stat('urn:verified')]);
      expect(query).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();

      Object.assign(agent, { resolveSharedMemoryReadAdmission: async () => ({ outcome: 'allowed' }) });
      expect(await agent.query(COUNT, { ...options, callerAgentAddress })).toEqual(rows);
      expect(await agent.readContextGraphNamedGraphStats('cg-1', { callerAgentAddress }))
        .toEqual([stat('urn:verified'), stat('urn:shared')]);
    });

    it.each([
      ['a private graph on the chain', { ...publicOnChain, grantScope: 'caller', reason: 'chain-participant' }, OWNER],
      ['a private graph read by the node', { ...publicOnChain, grantScope: 'node', reason: 'chain-participant' }, undefined],
      ['a graph public only by local metadata', { ...publicOnChain, source: 'legacy-local', reason: 'local-public' }, OTHER],
      ['a refused caller', { outcome: 'denied', grantScope: 'none', source: 'registered-chain', reason: 'agent-not-in-chain-roster' }, OTHER],
    ])('keeps the empty answer for %s', async (_graph, authority, callerAgentAddress) => {
      const { agent, query, execute } = waitingNode(admission, authority);
      expect(await agent.query(COUNT, { ...options, callerAgentAddress })).toEqual(NO_DATA_COUNT);
      // A caller refused the graph gets no statistics at all.
      expect(await agent.readContextGraphNamedGraphStats('cg-1', { callerAgentAddress }))
        .toEqual((authority as { outcome: string }).outcome === 'denied' ? [] : [stat('urn:verified')]);
      expect(query).not.toHaveBeenCalled();
      expect(execute).not.toHaveBeenCalled();
    });
  });

  it('keeps the verified statistics on the node that created the graph too', async () => {
    const { agent, execute } = waitingNode(admissions[0][1], publicOnChain, true);
    for (const callerAgentAddress of [OWNER, OTHER, undefined]) {
      expect(await agent.readContextGraphNamedGraphStats('cg-1', { callerAgentAddress })).toEqual([stat('urn:verified')]);
    }
    expect(execute).not.toHaveBeenCalled();
  });

  it('leaves a local creator\'s empty answer for unconfirmed metadata of a graph that is not public on the chain', async () => {
    const { agent, query } = waitingNode(admissions[1][1], { ...publicOnChain, source: 'legacy-local', reason: 'local-public' }, true);
    expect(await agent.query(COUNT, { ...options, callerAgentAddress: OWNER })).toEqual(NO_DATA_COUNT);
    expect(query).not.toHaveBeenCalled();
  });
});
