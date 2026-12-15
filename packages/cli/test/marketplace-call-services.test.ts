// SPDX-License-Identifier: Apache-2.0
/**
 * The daemon's call services: a saved query of the node's catalog, sold per
 * call. What it may sell (a SELECT, canonical, on Verifiable Memory, of a
 * public graph or a private one the node curates), its definition read from
 * the catalog, its runs against the real query engine, which reach the
 * graph's Verifiable Memory alone, and the gateway's two routes for them.
 */
import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import {
  buildQueryCatalogWrite,
  contextGraphAssertionUri,
  contextGraphPrivateUri,
  contextGraphSharedMemoryUri,
  contextGraphSubGraphUri,
  encodeQueryCatalogBindings,
  type QueryCatalogItem,
} from '@origintrail-official/dkg-core';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { ethers } from 'ethers';
import { DKGAgent, QueryResultTooLargeError } from '@origintrail-official/dkg-agent';
import { CallRefused, callServiceIdOf, type CallDefinition, type Gateway } from '@origintrail-official/dkg-marketplace';
import { callDefinitionOfItem, catalogQueryBackend, graphSellable, isSelectTemplate } from '../src/daemon/marketplace-calls.js';
import { MARKETPLACE_GATEWAY_ROUTES, isMarketplaceGatewayRoute } from '../src/daemon/routes/marketplace-gateway-paths.js';
import { handleMarketplaceRoutes } from '../src/daemon/routes/marketplace.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const CG = 'cg-sold';
const SELF = '0x000000000000000000000000000000000000abcd';
const limits = () => ({ timeoutMs: 30_000, maxRows: 1_000, maxResultBytes: 1024 * 1024, signal: new AbortController().signal });

/** A saved query as the catalog writes it, and as it decodes it. */
function itemOf(over: { sparql?: string; view?: 'verifiable-memory' | 'working-memory'; parameters?: unknown; catalogSlug?: string } = {}): QueryCatalogItem {
  const { savedQuery } = buildQueryCatalogWrite({
    contextGraphId: CG, name: 'Devices', sparql: over.sparql ?? 'SELECT ?d WHERE { ?d <urn:example:line> {{line}} }', subGraph: '__context_graph',
    catalogSlug: over.catalogSlug ?? 'devices', catalogName: 'Devices', rank: 1, catalogRank: 0, parameters: over.parameters ?? [{ name: 'line', type: 'iri' }],
    ...(over.view ? { view: over.view as 'verifiable-memory' } : {}),
  });
  return savedQuery;
}

/**
 * A node whose catalog holds `items` in Verifiable Memory, of a graph whose access the chain says is `policy` (none:
 * it cannot tell, and then of its owner neither) and that it says `owner` owns now (`null`: it cannot tell). Its local
 * metadata names the node itself as the curator whatever the chain says.
 */
function nodeWith(items: QueryCatalogItem[], policy: { accessPolicy?: number }, owner: string | null = SELF.toLowerCase()) {
  return {
    // Read at each call: a test may change the graph's access between two.
    getContextGraphOnChainAccess: vi.fn(async () => (policy.accessPolicy === 0 || policy.accessPolicy === 1
      ? { accessPolicy: policy.accessPolicy, ...(owner !== null ? { owner } : {}) }
      : undefined)),
    getContextGraphOwner: vi.fn(async () => `did:dkg:agent:${SELF}`),
    getDefaultAgentAddress: vi.fn(() => SELF),
    query: vi.fn(async (_sparql: string, options: { view?: string }) => ({
      bindings: options.view === 'verifiable-memory' ? encodeQueryCatalogBindings(items) : [],
    })),
    store: { query: vi.fn(async () => ({ type: 'bindings', bindings: [] })) },
  } as unknown as DKGAgent & { query: ReturnType<typeof vi.fn> };
}

/**
 * A node whose sale check runs the agent's own reads over what a daemon's agent can hold: a local graph named "42"
 * registered as slot 7, whose finalized snapshot says `slot7`; and, in the agent's policy cache, slot 42's public
 * policy under the key "42", where a read of slot 42 (another graph, registered there) put it.
 */
function cachedSlotNode(slot7: { accessPolicy: 0 | 1; owner: string }) {
  const owner = ethers.getAddress(slot7.owner);
  const snapshot = {
    chainId: '20430', governanceContract: `0x${'11'.repeat(20)}`, contextGraphId: '7', owner, active: true, accessPolicy: slot7.accessPolicy,
    publishPolicy: 0, publishAuthority: owner, publishAuthorityAccountId: '1', participantAgents: [], nameHash: ethers.keccak256(ethers.toUtf8Bytes('42')),
    ownershipEra: '1', policyVersion: '1', rosterVersion: '1', sourceBlockNumber: '100', sourceBlockHash: `0x${'33'.repeat(32)}`,
  };
  return {
    getContextGraphOnChainPolicy: DKGAgent.prototype.getContextGraphOnChainPolicy,
    getContextGraphOnChainAccess: DKGAgent.prototype.getContextGraphOnChainAccess,
    localContextGraphProvenance: { hasLocalCreate: () => false },
    // The policy read finds no row, binding target or local graph for "42", so it keys "42" as slot 42.
    subscribedContextGraphs: new Map(),
    resolveContextGraphNameHashBindingTarget: () => null,
    contextGraphExists: async () => false,
    onChainAccessPolicyCache: new Map([['42', 0]]),
    onChainPublishPolicyCache: new Map([['42', 0]]),
    onChainPublishPolicyCacheUpdatedAt: new Map([['42', Date.now()]]),
    chain: { contextGraphAuthorityIndexRevisionReader: { readContextGraphAuthorityIndexSnapshots: async () => new Map() } },
    resolveContextGraphRegistrationBinding: async () => ({ kind: 'registered', onChainId: 7n, provenance: 'authoritative' }),
    readFinalizedContextGraphAuthoritySnapshotV1: async (id: bigint) => (
      id === 7n ? { kind: 'snapshot', snapshot, served: { source: 'cache', ageMs: 0 } } : { kind: 'absent' }
    ),
    isWireIdKeyedSubscription: () => false,
    log: { warn: () => undefined },
    getDefaultAgentAddress: () => SELF,
    query: vi.fn(async () => ({ bindings: [] })),
    store: { query: vi.fn(async () => ({ type: 'bindings', bindings: [] })) },
  } as unknown as DKGAgent & { query: ReturnType<typeof vi.fn> };
}

describe('what a node may sell', () => {
  it('sells a SELECT, its placeholders read as terms, and nothing else', () => {
    expect(isSelectTemplate('PREFIX ex: <urn:example:> SELECT ?d WHERE { ?d ex:line {{line}} } LIMIT {{limit}}')).toBe(true);
    expect(isSelectTemplate('ASK { ?s ?p {{o}} }')).toBe(false);
    expect(isSelectTemplate('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }')).toBe(false);
    expect(isSelectTemplate('not a query')).toBe(false);
  });

  it('sells a saved query run on Verifiable Memory, said or not, and none run on another view', () => {
    const plain = itemOf();
    expect(callDefinitionOfItem(CG, plain)).toMatchObject({ kind: 'catalog-query', queryIri: plain.queryIri, name: 'Devices' });
    expect('view' in callDefinitionOfItem(CG, plain)!).toBe(false);
    expect(callDefinitionOfItem(CG, itemOf({ view: 'verifiable-memory' }))!.view).toBe('verifiable-memory');
    expect(callDefinitionOfItem(CG, itemOf({ view: 'working-memory' }))).toBeNull();
    const described = callDefinitionOfItem(CG, { ...plain, description: 'about devices', resultColumn: 'd' })!;
    expect(described).toMatchObject({ description: 'about devices', resultColumn: 'd' });
  });

  it.each([
    [{ accessPolicy: 0 }, null, true],
    [{ accessPolicy: 1 }, SELF.toLowerCase(), true],
    [{ accessPolicy: 1 }, '0x0000000000000000000000000000000000000001', false],
    [{ accessPolicy: 1 }, null, false],
    [{}, SELF.toLowerCase(), false],
  ])('sells a graph of access %j that the chain says %s owns: %s', async (policy, owner, sellable) => {
    expect(await graphSellable(nodeWith([], policy, owner), CG)).toBe(sellable);
  });

  it('sells no private graph the chain says another now owns, though its local metadata still names this node, which may still read it', async () => {
    const item = itemOf();
    const node = nodeWith([item], { accessPolicy: 1 }, '0x0000000000000000000000000000000000000002');
    expect(await node.getContextGraphOwner(CG)).toBe(`did:dkg:agent:${SELF}`);
    const backend = catalogQueryBackend(node, { contextGraphId: CG, query: item.queryIri });
    expect(await backend.describe()).toBeNull();
    await expect(backend.run(callDefinitionOfItem(CG, item)!, { line: 'urn:example:line:A' }, limits()))
      .rejects.toThrow(`${CG} is no longer a graph this node may sell`);
    expect(node.query).not.toHaveBeenCalled();
  });

  it('sells no private graph when the node has no identity of its own', async () => {
    const node = nodeWith([], { accessPolicy: 1 });
    vi.mocked(node.getDefaultAgentAddress).mockReturnValue(undefined);
    expect(await graphSellable(node, CG)).toBe(false);
  });

  it('takes no public policy the agent cached for another graph: a local graph named "42", registered as private slot 7, is not slot 42', async () => {
    const other = '0x0000000000000000000000000000000000000002';
    const node = cachedSlotNode({ accessPolicy: 1, owner: other });
    // The agent's policy read answers "42" from its cache, with slot 42's policy: public.
    expect(await node.getContextGraphOnChainPolicy('42')).toMatchObject({ accessPolicy: 0 });
    expect(await graphSellable(node, '42')).toBe(false);
    const item = itemOf();
    const backend = catalogQueryBackend(node, { contextGraphId: '42', query: item.queryIri });
    expect(await backend.describe()).toBeNull();
    await expect(backend.run(callDefinitionOfItem('42', item)!, { line: 'urn:example:line:A' }, limits()))
      .rejects.toThrow('42 is no longer a graph this node may sell');
    expect(node.query).not.toHaveBeenCalled();
    // Slot 7 owned by the node itself, or public, is sold.
    expect(await graphSellable(cachedSlotNode({ accessPolicy: 1, owner: SELF }), '42')).toBe(true);
    expect(await graphSellable(cachedSlotNode({ accessPolicy: 0, owner: other }), '42')).toBe(true);
  });
});

describe("a call service's definition, read from the catalog", () => {
  it('is the saved query its IRI names, when it can be sold', async () => {
    const item = itemOf();
    const node = nodeWith([item, itemOf({ sparql: 'SELECT ?x WHERE { ?x ?p {{line}} }' })], { accessPolicy: 0 });
    const definition = await catalogQueryBackend(node, { contextGraphId: CG, query: item.queryIri }).describe();
    expect(definition).toEqual(callDefinitionOfItem(CG, item));
    expect(callServiceIdOf(definition!)).toBe(callServiceIdOf(callDefinitionOfItem(CG, item)!));
    expect(node.query.mock.calls[0]![1]).toMatchObject({ callerAgentAddress: SELF, priority: 'background' });
  });

  it("is the saved query of a catalog whose slug its IRI escapes, read back as written: spaces, '%' and other scripts", async () => {
    for (const catalogSlug of ['my catalog', '100% sure', 'каталог/ü']) {
      const item = itemOf({ catalogSlug });
      const node = nodeWith([item], { accessPolicy: 0 });
      const definition = await catalogQueryBackend(node, { contextGraphId: CG, query: item.queryIri }).describe();
      expect(definition, catalogSlug).toMatchObject({ catalogSlug, queryIri: item.queryIri });
    }
  });

  it('is none for a graph it may not sell, a query not in the catalog, one not a SELECT, or one whose IRI its fields do not compute to', async () => {
    const item = itemOf();
    const ask = itemOf({ sparql: 'ASK { ?d <urn:example:line> {{line}} }' });
    const moved = { ...item, name: 'Renamed' };
    const describe = (items: QueryCatalogItem[], query: string, policy = { accessPolicy: 0 }) =>
      catalogQueryBackend(nodeWith(items, policy), { contextGraphId: CG, query }).describe();
    expect(await describe([item], item.queryIri, { accessPolicy: 1 })).not.toBeNull();
    expect(await describe([item], item.queryIri, {} as { accessPolicy: number })).toBeNull();
    expect(await describe([item], `${item.queryIri}-gone`)).toBeNull();
    expect(await describe([ask], ask.queryIri)).toBeNull();
    expect(await describe([moved], moved.queryIri)).toBeNull();
    expect(await describe([itemOf({ view: 'working-memory' })], itemOf({ view: 'working-memory' }).queryIri)).toBeNull();
  });

  it("reads the graph's access and owner, and the catalog, with the signal that stops a definition read", async () => {
    const item = itemOf();
    const node = nodeWith([item], { accessPolicy: 1 });
    const { signal } = new AbortController();
    expect(await catalogQueryBackend(node, { contextGraphId: CG, query: item.queryIri }).describe(signal)).not.toBeNull();
    // The very signal, each time: any two signals compare as equal objects.
    const signalOf = (call: unknown[] | undefined) => (call?.[1] as { signal?: AbortSignal } | undefined)?.signal;
    expect(signalOf(vi.mocked(node.getContextGraphOnChainAccess).mock.calls[0])).toBe(signal);
    expect(signalOf(node.query.mock.calls[0])).toBe(signal);
  });

  it('runs nothing on a graph that can no longer be sold, though its definition was read while it could', async () => {
    const item = itemOf();
    const policy: { accessPolicy?: number } = { accessPolicy: 0 };
    const node = nodeWith([item], policy, '0x0000000000000000000000000000000000000001');
    const backend = catalogQueryBackend(node, { contextGraphId: CG, query: item.queryIri });
    const definition = await backend.describe();
    expect(definition).not.toBeNull();
    // Made private since, and curated by another node: the node may still read it, but sells none of it.
    policy.accessPolicy = 1;
    node.query.mockClear();
    await expect(backend.run(definition!, { line: 'urn:example:line:A' }, limits())).rejects.toThrow(`${CG} is no longer a graph this node may sell`);
    expect(node.query).not.toHaveBeenCalled();
  });
});

describe('a call service run against the query engine', () => {
  const ROOT = `did:dkg:context-graph:${CG}`;
  const VERIFIED = `${ROOT}/_verifiable_memory/vm-1`;
  const SUB = contextGraphSubGraphUri(CG, 'code');
  const WM = contextGraphAssertionUri(CG, SELF, 'draft');
  const SWM = contextGraphSharedMemoryUri(CG);
  const PRIVATE = contextGraphPrivateUri(CG);
  const OTHER = 'did:dkg:context-graph:cg-other';
  const LINE = 'urn:example:line';
  const q = (s: string, g: string): Quad => ({ subject: s, predicate: LINE, object: 'urn:example:line:A', graph: g });

  /** A node whose reads go to a real engine over a store with the line's devices in every layer and graph. */
  async function engineNode() {
    const store = new OxigraphStore();
    await store.insert([
      q('urn:device:published', ROOT), q('urn:device:verified', VERIFIED), q('urn:device:sub', SUB), q('urn:device:draft', WM),
      q('urn:device:shared', SWM), q('urn:device:private', PRIVATE), q('urn:device:other', OTHER),
    ]);
    const engine = new DKGQueryEngine(store);
    const query = vi.fn((sparql: string, options: Record<string, unknown>) => engine.query(sparql, options));
    const getContextGraphOnChainAccess = async () => ({ accessPolicy: 0 });
    return { node: { query, getDefaultAgentAddress: () => SELF, getContextGraphOnChainAccess } as unknown as DKGAgent, query };
  }

  const definitionOf = (sparql: string, subGraph = '__context_graph'): CallDefinition => ({
    kind: 'catalog-query', contextGraphId: CG, queryIri: `urn:dkg:profile:${CG}:query:t`, subGraph, catalogSlug: 'devices', name: 'Devices', sparql,
    rank: 1, parameters: [{ name: 'line', type: 'iri' }],
  });
  const run = async (sparql: string, subGraph?: string) => {
    const { node, query } = await engineNode();
    const output = await catalogQueryBackend(node, { contextGraphId: CG, query: 'unused' })
      .run(definitionOf(sparql, subGraph), { line: 'urn:example:line:A' }, limits()) as { bindings: Array<Record<string, string>> };
    return { devices: output.bindings.map((b) => b.d).sort(), options: query.mock.calls[0]![1] };
  };

  it("reads the graph's Verifiable Memory alone, as the node, its values rendered by type", async () => {
    const { devices, options } = await run(`SELECT ?d WHERE { ?d <${LINE}> {{line}} }`);
    expect(devices).toEqual(['urn:device:published', 'urn:device:verified']);
    expect(options).toMatchObject({ contextGraphId: CG, view: 'verifiable-memory', semantics: 'per-asset', accessDenied: 'error', callerAgentAddress: SELF });
    expect(options).not.toHaveProperty('includePrivate');
    expect(options).not.toHaveProperty('includeContextGraphPartitions');
    expect(options).not.toHaveProperty('agentAddress');
    expect(options).not.toHaveProperty('assertionName');
  });

  it('keeps a GRAPH variable to Verifiable Memory, and refuses a GRAPH that names Working Memory, private data or another graph', async () => {
    expect((await run(`SELECT ?d WHERE { GRAPH ?g { ?d <${LINE}> {{line}} } }`)).devices).toEqual(['urn:device:published', 'urn:device:verified']);
    for (const graph of [WM, SWM, PRIVATE, OTHER]) {
      await expect(run(`SELECT ?d WHERE { GRAPH <${graph}> { ?d <${LINE}> {{line}} } }`), graph)
        .rejects.toThrow(`Scoped query violation: GRAPH <${graph}> is outside the allowed graph set`);
    }
  });

  it("reads a subgraph's Verifiable Memory when the query is of one", async () => {
    const { devices, options } = await run(`SELECT ?d WHERE { ?d <${LINE}> {{line}} }`, 'code');
    expect(devices).toEqual(['urn:device:sub']);
    expect(options).toMatchObject({ subGraphName: 'code', view: 'verifiable-memory' });
  });

  it("has the store read no more than the service's bytes, refuses an output over them as too large, and passes any other failure on", async () => {
    // What the agent's query throws for an output over its bytes, whatever the store or engine below it threw.
    const tooLarge = new QueryResultTooLargeError(4_096, 9_000);
    const node = {
      getDefaultAgentAddress: () => undefined,
      getContextGraphOnChainAccess: async () => ({ accessPolicy: 0 }),
      query: vi.fn().mockRejectedValueOnce(tooLarge)
        .mockRejectedValueOnce(Object.assign(new Error('a store response over its bytes'), { code: 'STORE_RESPONSE_TOO_LARGE' }))
        .mockRejectedValueOnce(new Error('the store is down')),
    } as unknown as DKGAgent;
    const backend = catalogQueryBackend(node, { contextGraphId: CG, query: 'unused' });
    const definition = definitionOf(`SELECT ?d WHERE { ?d <${LINE}> {{line}} }`);
    const small = { ...limits(), maxResultBytes: 4_096 };
    const refused = await backend.run(definition, { line: 'urn:example:line:A' }, small).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(CallRefused);
    expect(refused).toMatchObject({ code: 'ResultTooLarge' });
    expect(vi.mocked(node.query).mock.calls[0]![1]).toMatchObject({ maxResponseBytes: 4_096 });
    // A store's response over the bytes that reached the backend as it was is refused the same way.
    await expect(backend.run(definition, { line: 'urn:example:line:A' }, small)).rejects.toMatchObject({ code: 'ResultTooLarge' });
    await expect(backend.run(definition, { line: 'urn:example:line:A' }, limits())).rejects.toThrow('the store is down');
    expect(vi.mocked(node.query).mock.calls[2]![1]).toMatchObject({ maxResponseBytes: 1024 * 1024 });
    expect(vi.mocked(node.query).mock.calls[0]![1]).not.toHaveProperty('callerAgentAddress');
  });
});

describe("the gateway's routes for call services", () => {
  /** A route's answer, through the daemon's marketplace routes, with a gateway whose offers are `offers`. */
  async function call(method: string, path: string, body?: unknown) {
    let written: { status: number; body: unknown } | undefined;
    const res: any = Object.assign(new EventEmitter(), { writableEnded: false, destroyed: false });
    res.writeHead = (status: number) => { written = { status, body: undefined }; };
    res.setHeader = () => undefined;
    res.end = (text: string) => { written = { ...written!, body: JSON.parse(text) }; res.writableEnded = true; };
    const req: any = Object.assign(new EventEmitter(), { method, url: path, ...(body === undefined ? {} : { __dkgPrebufferedBody: Buffer.from(JSON.stringify(body)) }) });
    const gateway = {
      callerOf: vi.fn(async (token: string | undefined) => (token === 'key' ? { caller: { key: { keyId: 'k', services: null } } } : { answer: { status: 401, body: { error: { code: 'unauthorized' } } } })),
      chain: {
        getEpochTimes: async () => ({ epoch: 3 }),
        subscriptionExists: async () => true,
        getBudgets: async () => [{ serviceId: `0x${'aa'.repeat(32)}`, serviceClass: 2, value: 1n, maxPricePerUnit: 1n }],
      },
      buyerWallet: SELF,
      router: { callOffersOf: async () => [] },
      // As the gateway does with a call's place taken: its shape made in the epoch read.
      paidCall: async (_caller: unknown, prepared: { prepare(epoch: number): Promise<unknown> }) => prepared.prepare(3),
    } as unknown as Gateway;
    const url = new URL(`http://127.0.0.1${path}`);
    await handleMarketplaceRoutes({
      req, res, url, path: url.pathname, marketplaceGateway: gateway,
      actor: { authentication: requestAuthentication({ kind: 'anonymous', mode: 'public', presentedToken: 'key' }) },
    } as unknown as RequestContext);
    return written!;
  }

  it('are exact routes the token guard leaves to the access keys', () => {
    expect(MARKETPLACE_GATEWAY_ROUTES.calls).toEqual({ method: 'GET', path: '/api/marketplace/v1/calls' });
    expect(MARKETPLACE_GATEWAY_ROUTES.runCall).toEqual({ method: 'POST', path: '/api/marketplace/v1/calls/run' });
    expect(isMarketplaceGatewayRoute('GET', '/api/marketplace/v1/calls')).toBe(true);
    expect(isMarketplaceGatewayRoute('POST', '/api/marketplace/v1/calls/run')).toBe(true);
    expect(isMarketplaceGatewayRoute('GET', '/api/marketplace/v1/calls/run')).toBe(false);
    expect(isMarketplaceGatewayRoute('POST', '/api/marketplace/v1/calls/run/x')).toBe(false);
  });

  it('list the call services the subscription funds, and run a call', async () => {
    expect(await call('GET', '/api/marketplace/v1/calls')).toEqual({
      status: 200, body: { object: 'list', data: [{ service_id: `0x${'aa'.repeat(32)}`, sellers: 0, funded: true }] },
    });
    const run = await call('POST', '/api/marketplace/v1/calls/run', { service: `0x${'aa'.repeat(32)}`, inputs: {} });
    expect(run).toMatchObject({ status: 404, body: { error: { code: 'unknown_service' } } });
    expect(await call('POST', '/api/marketplace/v1/calls/run', { inputs: {} })).toMatchObject({ status: 400, body: { error: { code: 'bad_request' } } });
  });
});
