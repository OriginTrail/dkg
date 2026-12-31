// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MemoryLayer, contextGraphDataGraphUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import {
  computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata, workspacePublicQuadsDigest, type WorkspacePublicSnapshotStore,
} from '@origintrail-official/dkg-publisher';
import type { ChangelogReader, ChangeRecord, Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { createRemoteQueryHandler } from '../src/remote-query-handler.js';
import { createBoundedExactAssetExportCache } from '../src/sync/responder/exact-asset-export-cache.js';
import { processDurableBatchForWire, parseAndFilterNQuads } from '../src/sync-verify-worker-impl.js';
import { createGraphScopedDurableManifestPlan } from '../src/sync/durable-integrity.js';
import { readChangelogDeltaPage } from '../src/sync/responder/graph-plan.js';
import { createSyncResponderSnapshotBudget } from '../src/sync/responder/snapshot-budget.js';
import { createSnapshotMembership } from '../src/sync/responder/snapshot-membership.js';
import { openLaneStore, type LaneStore } from './_helpers/lane-store.js';
import {
  DKG_NS, lineGraphsFromNquads, registerTestSyncHandler, subGraphRegistrationQuads, workspaceOpQuads,
} from './_helpers/sync-responder.js';

const OWNER = '0x1111111111111111111111111111111111111111';
const PARENT = `${OWNER}/library`;
/** A context graph of its own whose id lies inside the other one's. */
const CHILD = `${PARENT}/notes`;
const P = contextGraphDataGraphUri(PARENT);
const C = contextGraphDataGraphUri(CHILD);
const keeps = (id: string) => id === PARENT || id === CHILD;
const keptIdsInside = (id: string) => [PARENT, CHILD].filter(kept => kept.startsWith(`${id}/`));
const NOW = '2026-06-01T00:00:00.000Z';
const row = (graph: string, value: string): Quad =>
  ({ graph, subject: `urn:row:${value}`, predicate: 'http://schema.org/name', object: JSON.stringify(value) });

const lanes: LaneStore[] = [];
async function storeWith(...quads: Quad[]): Promise<TripleStore> {
  const lane = await openLaneStore();
  lanes.push(lane);
  await lane.store.insert(quads);
  return lane.store;
}
afterEach(async () => { await Promise.all(lanes.splice(0).map(lane => lane.close())); });

/** The bounded export runs on stores that count response bytes before parsing. */
function exportCache(store: TripleStore, keepsContextGraphId: (id: string) => boolean) {
  Object.defineProperty(store, 'queryResponseLimitMode', { value: 'pre-materialization' });
  const budget = createSyncResponderSnapshotBudget({ maxRows: 1_000_000, maxBytesEstimate: 1024 ** 3,
    maxSnapshotRows: 1_000_000, maxSnapshotBytesEstimate: 512 * 1024 ** 2 });
  return createBoundedExactAssetExportCache({ store, budget, keepsContextGraphId });
}

function asset(contextGraphId: string, number: number, value: string, subGraphName?: string) {
  const ual = `did:dkg:hardhat:31337/${OWNER}/${number}`;
  const graph = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory,
    createGraphKnowledgeAssetScope(ual, 1), subGraphName);
  const payload = [row(graph, value)];
  const meta = generateGraphKnowledgeAssetMetadata({
    ual, contextGraphId, assertionGraph: graph, assertionVersion: '1', ...(subGraphName ? { subGraphName } : {}),
    merkleRoot: computeFlatKCRootV10(payload, []), publisherPeerId: 'publisher', accessPolicy: 'public',
    timestamp: new Date(0), publicTripleCount: 1, privateTripleCount: 0,
  }, { status: 'confirmed', confirmation: { kind: 'transaction', provenance: {
    txHash: `0x${'11'.repeat(32)}`, batchId: 1n, blockNumber: 1, blockTimestamp: 0, publisherAddress: OWNER, chainId: '31337',
  } } });
  return { ual, graph, payload, quads: [...payload, ...meta] };
}

const page = (contextGraphId: string, phase: 'data' | 'meta', includeSharedMemory: boolean, assetUals?: string[]) =>
  ({ contextGraphId, phase, includeSharedMemory, offset: 0, limit: 500, ...(assetUals ? { assetUals } : {}) });

describe('a context graph\'s pages end where another kept context graph\'s name begins', () => {
  const rootLayout = [row(P, 'parent-root'), row(`${P}/own`, 'parent-sub'), row(C, 'child-root'), row(`${C}/deeper`, 'child-sub')];

  it('serves full data to each graph for its own names', async () => {
    const sync = registerTestSyncHandler(await storeWith(...rootLayout), { keepsContextGraphId: keeps });
    expect(lineGraphsFromNquads(await sync.invoke(page(PARENT, 'data', false)))).toEqual(new Set([P, `${P}/own`]));
    expect(lineGraphsFromNquads(await sync.invoke(page(CHILD, 'data', false)))).toEqual(new Set([C, `${C}/deeper`]));
  });

  it('serves full data of an id that is only the start of kept ids without theirs', async () => {
    const sync = registerTestSyncHandler(await storeWith(...rootLayout, row(contextGraphDataGraphUri(OWNER), 'short')), { keepsContextGraphId: keeps });
    const graphs = lineGraphsFromNquads(await sync.invoke(page(OWNER, 'data', false)));
    expect(graphs).toEqual(new Set([contextGraphDataGraphUri(OWNER)]));
  });

  it('serves the incremental lane for its own names only', async () => {
    const batch = (graph: string, root: string) => [
      { graph: `${P}/_meta`, subject: `urn:kc:${root}`, predicate: `${DKG_NS}batchId`, object: '"5"^^<http://www.w3.org/2001/XMLSchema#integer>' },
      { graph: `${P}/_meta`, subject: `urn:ka:${root}`, predicate: `${DKG_NS}partOf`, object: `urn:kc:${root}` },
      { graph: `${P}/_meta`, subject: `urn:ka:${root}`, predicate: `${DKG_NS}rootEntity`, object: `urn:row:${root}` },
      row(graph, root),
    ];
    const sync = registerTestSyncHandler(await storeWith(...batch(P, 'parent-new'), ...batch(C, 'child-new')), { keepsContextGraphId: keeps });
    const out = await sync.invoke({ ...page(PARENT, 'data', false), sinceBatchId: '1' });
    expect(out).toContain('parent-new');
    expect(out).not.toContain('child-new');
  });

  it.each(['meta', 'data'] as const)('serves shared-memory %s for its own sub-graphs only', async (phase) => {
    const layer = phase === 'meta' ? '_shared_memory_meta' : '_shared_memory';
    const share = (id: string, base: string, root: string) => [
      ...workspaceOpQuads(id, root, `urn:row:${root}`, `${base}/_shared_memory_meta`, NOW), row(`${base}/_shared_memory`, root)];
    const sync = registerTestSyncHandler(await storeWith(
      ...share(PARENT, P, 'parent-root'), ...share(PARENT, `${P}/own`, 'parent-sub'), ...share(CHILD, C, 'child-root'),
      ...subGraphRegistrationQuads(PARENT, 'own'), ...subGraphRegistrationQuads(PARENT, 'notes'),
    ), { keepsContextGraphId: keeps });
    expect(lineGraphsFromNquads(await sync.invoke(page(PARENT, phase, true)))).toEqual(new Set([`${P}/${layer}`, `${P}/own/${layer}`]));
    expect(lineGraphsFromNquads(await sync.invoke(page(CHILD, phase, true)))).toEqual(new Set([`${C}/${layer}`]));
  });

  it('serves a chosen asset from the graph that owns it', async () => {
    const own = asset(PARENT, 1, 'parent-sub', 'own');
    const child = asset(CHILD, 2, 'child-asset');
    const named = asset(PARENT, 2, 'child-asset', 'notes');
    expect(named.graph).toBe(child.graph);
    const sync = registerTestSyncHandler(await storeWith(...own.quads, ...child.quads, ...named.quads), { keepsContextGraphId: keeps });
    expect(await sync.invoke(page(PARENT, 'data', false, [own.ual]))).toContain('parent-sub');
    expect(await sync.invoke(page(CHILD, 'data', false, [child.ual]))).toContain('child-asset');
    expect(await sync.invoke(page(PARENT, 'data', false, [named.ual]))).toBe('');
  });

  it('exports a batch asset from the graph that owns it', async () => {
    const own = asset(PARENT, 1, 'parent-sub', 'own');
    const child = asset(CHILD, 2, 'child-asset');
    const named = asset(PARENT, 2, 'child-asset', 'notes');
    const store = await storeWith(...own.quads, ...child.quads, ...named.quads);
    const cache = exportCache(store, keeps);
    const missing = { code: 'SYNC_EXACT_ASSET_MISSING' };
    await expect(cache.acquireEncoded({ contextGraphId: PARENT, assetUal: named.ual })).rejects.toMatchObject(missing);
    for (const [contextGraphId, { ual }] of [[PARENT, own], [CHILD, child]] as const) {
      const outcome = await cache.acquireEncoded({ contextGraphId, assetUal: ual }).then(lease => { lease!.release(); return lease!.plainBytes; });
      expect(outcome).toBeGreaterThan(0);
    }
  });

  it('ends an export when its graph belongs to a context graph that the node keeps by now', async () => {
    const named = asset(PARENT, 2, 'child-asset', 'notes');
    let keepsChild = false;
    const cache = exportCache(await storeWith(...named.quads), id => id === PARENT || (keepsChild && id === CHILD));
    const lease = (await cache.acquireEncoded({ contextGraphId: PARENT, assetUal: named.ual }))!;
    await lease.assertCurrent();
    keepsChild = true;
    await expect(lease.assertCurrent()).rejects.toMatchObject({ code: 'SYNC_EXACT_EXPORT_CHANGED' });
    lease.release();
  });

  it('lists changes, removals included, for its own names only', async () => {
    const changes: ChangeRecord[] = [
      { seq: 1, graph: `${P}/own`, op: 'upsert' }, { seq: 2, graph: C, op: 'upsert' }, { seq: 3, graph: `${C}/gone`, op: 'drop' },
    ];
    const reader: ChangelogReader = { changelogHead: async () => ({ era: 'E1', seq: 3 }), readChanges: async () => changes };
    const store = await storeWith(...rootLayout);
    const read = (contextGraphId: string) => readChangelogDeltaPage({
      reader, store, contextGraphId, sinceSeq: 0, requesterEra: 'E1', limit: 100, keepsContextGraphId: keeps });
    expect(await read(PARENT)).toMatchObject({ kind: 'delta', nextSeq: 3, records: [{ graph: `${P}/own` }] });
    expect((await read(CHILD) as { records: Array<{ graph: string }> }).records.map(({ graph }) => graph)).toEqual([C, `${C}/gone`]);
  });
});

describe('the metadata of a context graph lists its own assets', () => {
  const own = asset(PARENT, 1, 'parent-sub', 'own');
  const named = asset(PARENT, 2, 'parent-notes', 'notes');
  const metaRow = (subject: string, predicate: string, object: string): Quad => ({ graph: `${P}/_meta`, subject, predicate, object });
  /** A promoted assertion: its lifecycle record, and the rows its name and its graph admit. */
  const promoted = (name: string, graph: string) => [
    metaRow(`urn:lifecycle:${name}`, `${DKG_NS}memoryLayer`, '"VM"'),
    metaRow(`urn:lifecycle:${name}`, `${DKG_NS}assertionGraph`, graph),
    metaRow(`urn:lifecycle:${name}`, `${DKG_NS}assertionName`, JSON.stringify(name)),
    metaRow(`${graph}/assertion/${OWNER}/${name}`, `${DKG_NS}label`, JSON.stringify(`named ${name}`)),
  ];
  const contents = [...own.quads, ...named.quads, ...subGraphRegistrationQuads(PARENT, 'own'), ...subGraphRegistrationQuads(PARENT, 'notes'),
    ...promoted('first', `${P}/own`), ...promoted('second', C)];
  const ofChild = [`<${named.ual}>`, `<${C}>`, 'urn:lifecycle:second', 'named second'];
  const ofParent = [`<${own.ual}>`, `<${P}/own>`, 'urn:lifecycle:first', 'named first'];

  async function pull(sync: ReturnType<typeof registerTestSyncHandler>, phase: 'data' | 'meta') {
    let text = '';
    for (let offset = 0; ;) {
      const part = await sync.invoke({ ...page(PARENT, phase, false), offset, limit: 7, syncSessionId: `pull-${phase}`, pageMode: 'byte-budget-v1' } as never);
      if (!part.trim()) return { text, quads: parseAndFilterNQuads(text, phase === 'meta' ? `${P}/_meta` : P, PARENT).quads };
      text += `${part}\n`;
      offset += part.split('\n').filter(line => line.trim()).length;
    }
  }

  // One row is the most a snapshot may hold in the second lane, so its pages come from the plan.
  it.each([['a session snapshot', undefined], ['a plan of a large graph', { maxRows: 1_000_000,
    maxBytesEstimate: Number.MAX_SAFE_INTEGER, maxSnapshotRows: 1, maxSnapshotBytesEstimate: Number.MAX_SAFE_INTEGER }]] as const,
  )('and a pull verifies all it lists, from %s', async (_lane, snapshotBudget) => {
    const store = await storeWith(...contents);
    const query = vi.spyOn(store, 'query');
    const sync = registerTestSyncHandler(store, { keepsContextGraphId: keeps, keptIdsInside, snapshotBudget });
    const meta = await pull(sync, 'meta');
    expect(query.mock.calls.some(([, options]) => options?.source === 'sync.responder.readDurableMetaPlanSubjects')).toBe(snapshotBudget !== undefined);
    for (const text of ofParent) expect(meta.text).toContain(text);
    for (const text of ofChild) expect(meta.text).not.toContain(text);
    const data = await pull(sync, 'data');
    expect(createGraphScopedDurableManifestPlan(meta.quads, PARENT)!.descriptors.map(({ ual }) => ual)).toEqual([own.ual]);
    const result = processDurableBatchForWire(data.quads, meta.quads, false);
    expect(result).toMatchObject({ rejectedKcs: 0, dataRejectedMissingMeta: 0, verifiedGraphScopedDataGraphs: [own.graph] });
    expect(result.verifiedDataIndexes).toHaveLength(data.quads.length);
  });

  it.each([undefined, { maxRows: 1_000_000, maxBytesEstimate: Number.MAX_SAFE_INTEGER, maxSnapshotRows: 1,
    maxSnapshotBytesEstimate: Number.MAX_SAFE_INTEGER }])('and those of every sub-graph while no other graph has its name', async (snapshotBudget) => {
    const sync = registerTestSyncHandler(await storeWith(...contents), { keepsContextGraphId: id => id === PARENT, keptIdsInside: () => [], snapshotBudget });
    const { text } = await pull(sync, 'meta');
    for (const part of [...ofParent, ...ofChild]) expect(text).toContain(part);
  });

  it('for a chosen asset too', async () => {
    const sync = registerTestSyncHandler(await storeWith(...contents), { keepsContextGraphId: keeps, keptIdsInside });
    expect(await sync.invoke(page(PARENT, 'meta', false, [own.ual]))).toContain(own.ual);
    expect(await sync.invoke(page(PARENT, 'meta', false, [named.ual]))).toBe('');
  });

  it('in the list of changes too', async () => {
    const reader: ChangelogReader = { changelogHead: async () => ({ era: 'E1', seq: 1 }),
      readChanges: async () => [{ seq: 1, graph: `${P}/_meta`, op: 'upsert' }] };
    const store = await storeWith(...contents);
    const read = async (keepsContextGraphId: typeof keeps) => {
      const delta = await readChangelogDeltaPage({ reader, store, contextGraphId: PARENT, sinceSeq: 0, requesterEra: 'E1', limit: 100, keepsContextGraphId });
      return (delta as { records: Array<{ quads: string }> }).records[0]!.quads;
    };
    const quads = await read(keeps);
    for (const text of ofParent) expect(quads).toContain(text);
    for (const text of ofChild) expect(quads).not.toContain(text);
    expect(await read(id => id === PARENT)).toContain(named.ual);
  });
});

describe('a shared-memory snapshot is served for a context graph that it belongs to', () => {
  const contents = (value: string): Quad[] => [{ ...row('', value) }];
  const digestRow = (metaGraph: string, digest: string, predicate = 'publicQuadsDigest'): Quad =>
    ({ graph: metaGraph, subject: `urn:dkg:share:${digest}`, predicate: `${DKG_NS}${predicate}`, object: JSON.stringify(digest) });
  const [own, sub, child, loose] = ['parent-root', 'parent-sub', 'child-root', 'unnamed'].map(value => {
    const quads = contents(value);
    return { value, quads, digest: workspacePublicQuadsDigest(quads) };
  });
  const bare = (digest: string) => digest.replace(/^sha256:/, '');

  async function responder() {
    const files = new Map([own, sub, child, loose].map(({ digest, quads }) => [bare(digest), quads]));
    const getSnapshot = vi.fn(async (ref: string) => files.get(bare(ref)) ?? null);
    const publicSnapshotStore: WorkspacePublicSnapshotStore = {
      putSnapshot: async ({ digest }) => ({ ref: digest, byteLength: 0 }), getSnapshot };
    const store = await storeWith(
      digestRow(`${P}/_shared_memory_meta`, own.digest), digestRow(`${P}/own/_shared_memory_meta`, sub.digest),
      digestRow(`${C}/_shared_memory_meta`, child.digest),
      ...subGraphRegistrationQuads(PARENT, 'own'), ...subGraphRegistrationQuads(PARENT, 'notes'));
    const query = vi.spyOn(store, 'query');
    const sync = registerTestSyncHandler(store, { publicSnapshotStore, keepsContextGraphId: keeps });
    return { store, query, getSnapshot, sync, ask: (contextGraphId: string, snapshotRef: string, offset = 0) => sync.invoke({
      contextGraphId, snapshotRef, offset, limit: 500, phase: 'snapshot', includeSharedMemory: true }) };
  }

  it('answers for the root and the sub-graphs of the named graph, without an earlier metadata page', async () => {
    const { ask } = await responder();
    expect(await ask(PARENT, own.digest)).toContain('parent-root');
    expect(await ask(PARENT, sub.digest)).toContain('parent-sub');
    expect(await ask(CHILD, child.digest)).toContain('child-root');
    expect(await ask(PARENT, bare(own.digest))).toContain('parent-root');
  });

  it('gives the answer for an absent snapshot when the digest belongs to another graph or to none', async () => {
    const { ask, getSnapshot } = await responder();
    const absent = await ask(PARENT, `sha256:${'0'.repeat(64)}`);
    expect(absent).toBe('');
    for (const [id, digest] of [[PARENT, child.digest], [CHILD, own.digest], ['other', child.digest], [PARENT, loose.digest]] as const) {
      expect(await ask(id, digest)).toBe(absent);
      expect(await ask(id, digest, 1)).toBe(absent);
    }
    expect(getSnapshot).not.toHaveBeenCalled();
  });

  it('reads nothing for the digests its metadata pages named, also after the asset is published', async () => {
    const { ask, query, store, sync } = await responder();
    const metadata = await sync.invoke(page(PARENT, 'meta', true));
    expect(metadata).toContain(own.digest);
    expect(metadata).not.toContain(child.digest);
    await store.dropGraph(`${P}/_shared_memory_meta`);
    query.mockClear();
    expect(await ask(PARENT, own.digest)).toContain('parent-root');
    expect(await ask(PARENT, sub.digest)).toContain('parent-sub');
    expect(query).not.toHaveBeenCalled();
    expect(await ask(CHILD, own.digest)).toBe('');
  });

  it('keeps today\'s error for a reference that is no digest', async () => {
    const { ask, getSnapshot } = await responder();
    getSnapshot.mockRejectedValueOnce(new Error('Invalid shared-memory public snapshot ref x'));
    await expect(ask(PARENT, 'x')).rejects.toThrow('Invalid shared-memory public snapshot ref');
  });

  it('remembers a digest for one session, within its bound, and finds explicit references of older rows', async () => {
    let now = 0;
    const store = await storeWith(digestRow(`${P}/s60/_shared_memory_meta`, bare(own.digest), 'publicSnapshotRef'));
    const query = vi.spyOn(store, 'query');
    const membership = createSnapshotMembership(store, { ttlMs: 10, maxEntries: 1, now: () => now });
    const subGraphs = async () => Array.from({ length: 61 }, (_, index) => `s${index}`);
    expect(await membership.belongsTo(PARENT, own.digest, subGraphs)).toBe(true);
    expect(query).toHaveBeenCalledTimes(2);
    expect(await membership.belongsTo(PARENT, own.digest, subGraphs)).toBe(true);
    expect(query).toHaveBeenCalledTimes(2);
    now = 11;
    expect(await membership.belongsTo(PARENT, own.digest, async () => [])).toBe(false);
    for (const { digest } of [own, sub]) membership.noteServedMetadata(PARENT, [{ p: `${DKG_NS}publicQuadsDigest`, o: JSON.stringify(digest) }]);
    membership.noteServedMetadata(PARENT, [{ p: 'urn:other', o: JSON.stringify(own.digest) }]);
    expect(await membership.belongsTo(PARENT, sub.digest, async () => [])).toBe(true);
    expect(await membership.belongsTo(PARENT, own.digest, async () => [])).toBe(false);
  });
});

describe('a query from another node is decided by the graph that owns the name', () => {
  function handler(policy: 'public' | 'deny', entries: Record<string, 'public' | 'deny'> = {}, kept = [PARENT, CHILD]) {
    const query = vi.fn(async () => ({ bindings: [{ entity: 'urn:row:1' }] }));
    const agent = {
      queryEngine: { query }, store: { query: async (sparql: string) => /\bASK\b/.test(sparql) ? { type: 'boolean', value: false } : { type: 'bindings', bindings: [] } },
      subscribedContextGraphs: new Map(kept.map(id => [id, { subscribed: true }])),
      contextGraphServingWithheld: () => false, isContextGraphPublicOnChain: async (id: string) => id === PARENT,
    };
    const contextGraphs = Object.fromEntries(Object.entries(entries).map(([id, value]) => [id, { policy: value }]));
    const remote = createRemoteQueryHandler(agent as never, { defaultPolicy: policy, contextGraphs } as never);
    return (contextGraphId: string) => remote.handle(
      { operationId: 'op', lookupType: 'ENTITIES_BY_TYPE', contextGraphId, rdfType: 'urn:type' } as never, 'peer');
  }

  it('answers a graph by its own policy, and an id outside every kept graph too', async () => {
    const ask = handler('public', { [CHILD]: 'deny' });
    expect((await ask(PARENT)).status).toBe('OK');
    expect((await ask('elsewhere/graph')).status).toBe('OK');
    expect((await ask(CHILD)).status).toBe('ACCESS_DENIED');
  });

  it('answers a sub-graph by the policy of its owner, naming only what was asked', async () => {
    const ask = handler('public', { [PARENT]: 'deny' });
    expect(await ask(`${PARENT}/own`)).toMatchObject({
      status: 'ACCESS_DENIED', error: `Context graph '${PARENT}/own' is not queryable` });
    expect((await handler('deny')(`${PARENT}/own`)).status).toBe('OK');
  });

  it('refuses a partition of a kept graph, and lets an operator\'s own entry for an id decide', async () => {
    expect((await handler('public')(`${PARENT}/_private`)).status).toBe('ACCESS_DENIED');
    expect((await handler('deny', { [PARENT]: 'deny', [`${PARENT}/own`]: 'public' })(`${PARENT}/own`)).status).toBe('OK');
  });
});
