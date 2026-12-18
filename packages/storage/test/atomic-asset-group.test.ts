import { renderScopedAtomicModify } from '../src/atomic-update-rendering.js';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';
import { describe, expect, it, vi } from 'vitest';
import { OxigraphStore } from '../src/adapters/oxigraph.js';
import { buildAtomicAssetGroupUpdate, type AtomicAssetReplacement } from '../src/atomic-asset-group.js';
import { buildBulkAssetGroupPlan } from '../src/adapters/bulk-asset-group.js';
import { ChangelogStore } from '../src/changelog-store.js';
import { GraphSetIndexStore } from '../src/graph-set-index-store.js';
import { SparqlHttpStore } from '../src/adapters/sparql-http.js';
import { SharedMemoryLiteralBlobStore } from '../src/shared-memory-literal-blob-store.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const asset = (id: number, value: string): AtomicAssetReplacement => ({ graphUri: `urn:data:${id}`,
  graphQuads: [{ graph: `urn:data:${id}`, subject: `urn:entity:${id}`, predicate: 'urn:p', object: JSON.stringify(value) }],
  metaGraphUri: 'urn:meta', metadataSubject: `urn:asset:${id}`,
  metadataQuads: [{ graph: 'urn:meta', subject: `urn:asset:${id}`, predicate: 'urn:version', object: '"2"' }] });

const destinations = 'SELECT ?s ?p ?o ?g WHERE { GRAPH ?g { ?s ?p ?o } FILTER(?g IN (<urn:data:1>, <urn:data:2>, <urn:meta>)) } ORDER BY ?g ?s ?p ?o';
const unrelated = { graph: 'urn:meta', subject: 'urn:unrelated', predicate: 'urn:p', object: '"retained"' };
const oldMembers = () => [asset(1, 'old-first'), asset(2, 'old-second')].flatMap(a => [
  ...a.graphQuads, ...a.metadataQuads.map(q => ({ ...q, object: '"1"' })),
]);
async function expectedDestinations(members: AtomicAssetReplacement[]) {
  const expected = new OxigraphStore();
  try {
    await expected.insert([...members.flatMap(a => [...a.graphQuads, ...a.metadataQuads]), unrelated]);
    return await expected.query(destinations);
  } finally { await expected.close(); }
}

describe('atomic asset group', () => {
  it('forwards one group through production decorators and records every touched graph', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'group-decorators-'));
    const store = new OxigraphStore(), log = new ChangelogStore(store);
    const index = new GraphSetIndexStore(log);
    const outer = new SharedMemoryLiteralBlobStore(index, { blobDir: dir, thresholdBytes: 65536 });
    try {
      await index.listGraphs();
      await outer.replaceAssetGroup([asset(1, 'first'), asset(2, 'second')]);
      expect(await index.listGraphs()).toEqual(expect.arrayContaining(['urn:data:1', 'urn:data:2', 'urn:meta']));
      const changes = await log.readChanges(0, 20);
      expect(changes.map(c => c.graph)).toEqual(expect.arrayContaining(['urn:data:1', 'urn:data:2', 'urn:meta']));
      expect(log.needsReconcile).toBe(false);
    } finally { await outer.close(); await rm(dir, { recursive: true, force: true }); }
  });
  it('refuses a non-atomic SPARQL endpoint before making any HTTP request', async () => {
    const store = new SparqlHttpStore({ queryEndpoint: 'http://127.0.0.1:1/sparql' });
    await expect(store.replaceAssetGroup([asset(1, 'x')])).rejects.toMatchObject({ outcome: 'not_started', capability: 'replaceAssetGroup' });
    await store.close();
  });
  it('publishes distinct assertions and subjects together while retaining unrelated metadata', async () => {
    const store = new OxigraphStore();
    const members = [asset(1, 'new'), asset(2, 'second')];
    await store.insert([...oldMembers(), unrelated]);
    const expected = await expectedDestinations(members);
    await store.replaceAssetGroup(members);
    expect(await store.query(destinations)).toEqual(expected);
    await store.replaceAssetGroup(members);
    expect(await store.query(destinations)).toEqual(expected);
    await store.close();
  });
  it('rejects duplicate, overlapping and invalid members before touching any destination', async () => {
    const store = new OxigraphStore(); await store.insert(asset(1,'old').graphQuads);
    for (const members of [[asset(1,'new'),asset(1,'duplicate')],
      [asset(1,'new'), {...asset(2,'bad'), graphUri:'urn:meta'}],
      [asset(1,'new'), {...asset(2,'bad'), metadataQuads: asset(3,'wrong').metadataQuads}]]) {
      await expect(store.replaceAssetGroup(members)).rejects.toThrow();
      expect(await store.query('ASK { GRAPH <urn:data:1> { ?s ?p "old" } }')).toEqual({type:'boolean', value:true});
    }
    await store.close();
  });
  it('guards native staging inside the publication transaction and exposes no receipt on a missing member', async () => {
    const store = new OxigraphStore(), members = [asset(1,'new'),asset(2,'other')];
    await store.insert([...oldMembers(), unrelated]);
    const before = await store.query(destinations);
    const expected = await expectedDestinations(members);
    const plan = buildBulkAssetGroupPlan(members)!;
    await store.update(plan.update);
    expect(await store.query(plan.receiptQuery)).toEqual({type:'boolean',value:false});
    expect(await store.query(destinations)).toEqual(before);
    // Load the same serialized native payload via INSERT DATA for this embedded fixture.
    const { parseNQuadsTextTolerant: parseNQuads } = await import('../src/nquads-text.js');
    await store.insert(parseNQuads(plan.nquads));
    await store.update(plan.update);
    expect(await store.query(plan.receiptQuery)).toEqual({type:'boolean',value:true});
    expect(await store.query(destinations)).toEqual(expected);
    await store.update(plan.cleanup);
    const replay = buildBulkAssetGroupPlan(members)!;
    await store.insert(parseNQuads(replay.nquads));
    await store.update(replay.update);
    expect(await store.query(replay.receiptQuery)).toEqual({type:'boolean',value:true});
    expect(await store.query(destinations)).toEqual(expected);
    await store.update(replay.cleanup); await store.close();
  });
  it('rolls back a failed whole-update transaction without staging cleanup', async () => {
    const store = new OxigraphStore();
    try {
      await store.insert([...oldMembers(), unrelated]);
      const before = await store.query(destinations);
      const plan = buildAtomicAssetGroupUpdate([asset(1, 'new'), asset(2, 'new')]);
      expect(plan.update).not.toContain('urn:dkg:internal:atomic-graph-replace:');
      // CREATE fails because the existing metadata graph already exists, after
      // all replacement statements have been submitted in the same request.
      await expect(store.update(`${plan.update}; CREATE GRAPH <urn:meta>`)).rejects.toThrow();
      expect(await store.query(destinations)).toEqual(before);
    } finally { await store.close(); }
  });
  it('bounds transaction size and asset count independently from a 100 MB transfer', () => {
    expect(() => buildAtomicAssetGroupUpdate([])).toThrow();
    expect(() => buildAtomicAssetGroupUpdate(Array.from({length:9},(_,i)=>asset(i,'x')))).toThrow();
  });
  it.each([0, 1, 2, 3].flatMap(index => ['absent', 'partial'].map(mode => ({ index, mode }))))(
    'preserves every destination when staging member $index is $mode', async ({ index, mode }) => {
    const store = new OxigraphStore();
    try {
      const members = [asset(1, 'new'), asset(2, 'new')].map(a => ({ ...a,
        graphQuads: [...a.graphQuads, { ...a.graphQuads[0]!, predicate: 'urn:second' }],
        metadataQuads: [...a.metadataQuads, { ...a.metadataQuads[0]!, predicate: 'urn:second' }],
      }));
      await store.insert([...[asset(1, 'old'), asset(2, 'old')].flatMap(a => [...a.graphQuads, ...a.metadataQuads]),
        { graph: 'urn:meta', subject: 'urn:other', predicate: 'urn:p', object: '"keep"' }]);
      const select = 'SELECT ?s ?p ?o ?g WHERE { GRAPH ?g { ?s ?p ?o } FILTER(?g IN (<urn:data:1>, <urn:data:2>, <urn:meta>)) } ORDER BY ?g ?s ?p ?o';
      const before = await store.query(select);
      const plan = buildBulkAssetGroupPlan(members)!;
      const { parseNQuadsTextTolerant: parseNQuads } = await import('../src/nquads-text.js');
      const staged = parseNQuads(plan.nquads);
      const graphs = [...new Set(staged.map(q => q.graph))];
      expect(graphs).toHaveLength(4);
      const omitted = staged.find(q => q.graph === graphs[index])!;
      const uploaded = staged.filter(q => mode === 'absent' ? q.graph !== graphs[index] : q !== omitted);
      expect(uploaded.filter(q => q.graph === graphs[index])).toHaveLength(mode === 'partial' ? 1 : 0);
      await store.insert(uploaded);
      await store.update(plan.update);
      expect(await store.query(plan.receiptQuery)).toEqual({ type: 'boolean', value: false });
      expect(await store.query(select)).toEqual(before);
    } finally { await store.close(); }
  });
});

it.each(['oxigraph','blazegraph','sparql-http'] as const)('rejects invalid groups before dispatch on %s', async backend => {
  const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
  const store = backend === 'oxigraph' ? new OxigraphStore() : backend === 'blazegraph'
    ? new BlazegraphStore('http://fixture.invalid/sparql')
    : new SparqlHttpStore({queryEndpoint:'http://fixture.invalid/sparql', consistencyProfile:'atomic-update'});
  try {
    const valid = asset(1,'valid');
    const invalid = [
      [valid, valid],
      [{...valid, graphQuads:[{...valid.graphQuads[0]!,graph:'urn:other'}]}],
      [{...valid, metadataQuads:[{...valid.metadataQuads[0]!,subject:'urn:other'}]}],
      [{...valid, graphQuads:[{...valid.graphQuads[0]!,object:JSON.stringify('x'.repeat(65536))}]}],
    ];
    for (const members of invalid) await expect(store.replaceAssetGroup(members)).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
    if (backend === 'oxigraph') expect(await store.countQuads()).toBe(0);
  } finally { await store.close(); vi.unstubAllGlobals(); }
});

it('renders a scoped single MODIFY and tracks insert-only and delete-only graphs', async () => {
  const store = new OxigraphStore();
  try {
    const quads = asset(1, 'new').graphQuads;
    const insert = [quads];
    for (const graph of ['', 'urn:other']) {
      const mismatch = { ...quads[0]!, graph };
      expect(() => renderScopedAtomicModify([{ graph: 'urn:meta' }], [[...quads, mismatch]])).toThrow(/one named graph/);
    }
    expect(() => renderScopedAtomicModify([{ graph: 'urn:meta' }], [[{ ...quads[0]!, graph: '' }]])).toThrow(/one named graph/);
    const plan = renderScopedAtomicModify([
      { graph: 'urn:meta', subjects: ['urn:asset:1'], predicates: ['urn:version'] },
    ], insert)!;
    expect(plan.writtenGraphs).toEqual(['urn:meta', 'urn:data:1']);
    await store.update(plan.update);
    expect(await store.query(destinations)).toMatchObject({ bindings: [{ o: '"new"' }] });
    const survivors = [
      unrelated,
      { ...unrelated, subject: 'urn:asset:1', object: '"other predicate"' },
      { ...unrelated, predicate: 'urn:version', object: '"other subject"' },
    ];
    await store.insert([...survivors, ...asset(1, 'old').metadataQuads]);
    await store.update(plan.update);
    const result = await store.query(destinations);
    if (result.type !== 'bindings') throw new Error('Expected bindings');
    expect(result.bindings).toHaveLength(4);
    expect(result.bindings).toEqual(expect.arrayContaining([...survivors, ...quads].map(
      ({ graph: g, subject: s, predicate: p, object: o }) => ({ g, s, p, o }),
    )));
    expect(() => renderScopedAtomicModify([{ graph: 'urn:meta', subjects: [] }], insert)).toThrow(/selector/);
    expect(() => renderScopedAtomicModify([], insert)).toThrow(/requires/);
    const clear = renderScopedAtomicModify([{ graph: 'urn:data:1', subjects: ['urn:entity:1'] }], [])!;
    expect(clear.writtenGraphs).toEqual(['urn:data:1']);
    await store.update(clear.update);
    expect(await store.query(destinations)).toMatchObject({ bindings: expect.arrayContaining(survivors.map(
      ({ graph: g, subject: s, predicate: p, object: o }) => ({ g, s, p, o }),
    )) });
    expect(await store.query('ASK { GRAPH <urn:data:1> { <urn:entity:1> ?p ?o } }')).toMatchObject({ value: false });
  } finally { await store.close(); }
});

it('gates both deletes and inserts on the exact metadata subject, including absence', async () => {
  const store = new OxigraphStore();
  const graph = 'urn:meta';
  const subject = 'urn:asset:1';
  const version = { p: 'urn:version', o: '"2"' };
  const extra = { p: 'urn:state', o: 'urn:ready' };
  const apply = (bindings: typeof version[], value: string) => {
    const plan = renderScopedAtomicModify([{ graph: 'urn:data:1' }], [asset(1, value).graphQuads],
      [{ kind: 'subject', graph, subject, bindings }])!;
    return store.update(plan.update);
  };
  const read = () => store.query('SELECT ?o WHERE { GRAPH <urn:data:1> { ?s ?p ?o } }');
  try {
    await store.insert([unrelated]);
    await apply([], 'first');
    await store.insert([version, extra].map(({ p, o }) => ({ graph, subject, predicate: p, object: o })));
    await apply([], 'late');
    await apply([version], 'extra fact');
    await apply([version, extra, { p: 'urn:missing', o: '"expected"' }], 'missing fact');
    expect(await read()).toMatchObject({ bindings: [{ o: '"first"' }] });
    await apply([extra, version], 'winner');
    expect(await read()).toMatchObject({ bindings: [{ o: '"winner"' }] });
  } finally { await store.close(); }
});

it('checks payload changes independently of the lifecycle subject in a scoped MODIFY', async () => {
  const store = new OxigraphStore();
  const graph = 'urn:data:1';
  const current = asset(1, 'before').graphQuads;
  const append = asset(1, 'after').graphQuads;
  const read = () => store.query('SELECT ?o WHERE { GRAPH <urn:data:1> { ?s ?p ?o } } ORDER BY ?o');
  const replace = (quads: typeof current) => store.update(renderScopedAtomicModify([{ graph }], [asset(1, 'winner').graphQuads],
    [{ kind: 'graph', graph, quads }])!.update);
  try {
    await store.insert([...current, ...append]);
    await replace([]);
    await replace(current);
    expect(await read()).toMatchObject({ bindings: [{ o: '"after"' }, { o: '"before"' }] });
    await store.delete(append);
    await replace([...current, ...append]);
    expect(await read()).toMatchObject({ bindings: [{ o: '"before"' }] });
    await replace(current);
    expect(await read()).toMatchObject({ bindings: [{ o: '"winner"' }] });
  } finally { await store.close(); }
});

it('guards just the selected predicates on each subject, including a missing seal', async () => {
  const store = new OxigraphStore();
  const graph = 'urn:meta';
  const subject = 'urn:assertion';
  const seal = { graph, subject, predicate: 'urn:seal', object: '"new"' };
  const read = () => store.query('ASK { GRAPH <urn:data:1> { ?s ?p ?o } }');
  const commit = (bindings: { p: string; o: string }[]) => store.update(renderScopedAtomicModify(
    [{ graph: 'urn:data:1' }], [asset(1, 'winner').graphQuads],
    [{ kind: 'subject', graph, subject, predicates: [seal.predicate], bindings }],
  )!.update);
  try {
    await store.insert([seal, { ...seal, predicate: 'urn:note' }]);
    await commit([]);
    await commit([{ p: seal.predicate, o: '"old"' }]);
    expect(await read()).toMatchObject({ value: false });
    await commit([{ p: seal.predicate, o: seal.object }]);
    expect(await read()).toMatchObject({ value: true });
  } finally { await store.close(); }
});

it.each(['urn:reserved', '"did:dkg:chain/writer/7"'])('atomically excludes a different owner of %s', async target => {
  const store = new OxigraphStore();
  const graph = 'urn:meta';
  const owner = { graph, subject: 'urn:other', predicate: 'urn:reservation', object: target };
  const ka = { ...owner, predicate: 'urn:id', object: '"7"' };
  const read = () => store.query('ASK { GRAPH <urn:data:1> { ?s ?p ?o } }');
  const commit = () => store.update(renderScopedAtomicModify(
    [{ graph: 'urn:data:1' }], [asset(1, 'winner').graphQuads],
    [{ kind: 'exclusive-reference', graph, subject: 'urn:draft', predicate: owner.predicate, target, ownerPredicate: ka.predicate }],
  )!.update);
  try {
    await store.insert([owner, ka]);
    await commit();
    expect(await read()).toMatchObject({ value: false });
    await store.delete([ka]);
    await store.insert([owner, ka].map(row => ({ ...row, subject: 'urn:draft' })));
    await commit();
    expect(await read()).toMatchObject({ value: true });
  } finally { await store.close(); }
});
