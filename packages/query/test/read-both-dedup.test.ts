import { describe, expect, it } from 'vitest';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { DKGQueryEngine } from '../src/dkg-query-engine.js';

const CG = 'finalization-chain-e2e';
const ROOT = `did:dkg:context-graph:${CG}`;
const PER_CGID = `${ROOT}/context/7`;
const VM = `${ROOT}/_verifiable_memory/0xAA/1`;
const ENTITY = 'urn:finalization-chain:entity:1';
const NAME = 'http://schema.org/name';
const TYPE = 'http://schema.org/additionalType';

function q(subject: string, predicate: string, object: string, graph: string): Quad {
  return { subject, predicate, object, graph };
}

const NAME_QUERY = `SELECT ?name WHERE { <${ENTITY}> <${NAME}> ?name }`;

describe('verifiable-memory read-both deduplicates mirrored triples (#1270)', () => {
  it('collapses an identical triple mirrored between root and per-KA VM', async () => {
    const store = new OxigraphStore();
    const engine = new DKGQueryEngine(store);
    const triple = q(ENTITY, NAME, '"Finalization Chain Draft"', ROOT);
    await store.insert([triple, { ...triple, graph: VM }]);

    const result = await engine.query(NAME_QUERY, { contextGraphId: CG });

    expect(result.bindings).toEqual([{ name: '"Finalization Chain Draft"' }]);
  });

  it('preserves SELECT bag multiplicity for distinct triples with the same projection', async () => {
    const store = new OxigraphStore();
    const engine = new DKGQueryEngine(store);
    const name = q(ENTITY, NAME, '"Finalization Chain Draft"', ROOT);
    await store.insert([
      name,
      q(ENTITY, TYPE, '"Document"', ROOT),
      { ...name, graph: VM },
    ]);

    const result = await engine.query(
      `SELECT ?s WHERE { ?s ?p ?o . FILTER(?s = <${ENTITY}>) }`,
      { contextGraphId: CG },
    );

    expect(result.bindings).toEqual([{ s: ENTITY }, { s: ENTITY }]);
  });

  it('preserves mappings that differ by an OPTIONAL binding in a later VM graph', async () => {
    const store = new OxigraphStore();
    const engine = new DKGQueryEngine(store);
    const name = q(ENTITY, NAME, '"Finalization Chain Draft"', ROOT);
    await store.insert([
      name,
      { ...name, graph: VM },
      q(ENTITY, TYPE, '"Document"', VM),
    ]);

    const result = await engine.query(
      `SELECT ?name ?type WHERE {
        <${ENTITY}> <${NAME}> ?name .
        OPTIONAL { <${ENTITY}> <${TYPE}> ?type }
      }`,
      { contextGraphId: CG, view: 'verifiable-memory' },
    );

    expect(result.bindings).toHaveLength(2);
    expect(result.bindings.filter((binding) => binding['type'] === undefined)).toHaveLength(1);
    expect(result.bindings.filter((binding) => binding['type'] === '"Document"')).toHaveLength(1);
  });

  it('actually reads and deduplicates the per-cgId graph in VM view routing', async () => {
    const store = new OxigraphStore();
    const engine = new DKGQueryEngine(store);
    const triple = q(ENTITY, NAME, '"Finalization Chain Draft"', ROOT);
    await store.insert([triple, { ...triple, graph: PER_CGID }]);

    const result = await engine.query(NAME_QUERY, {
      contextGraphId: CG,
      view: 'verifiable-memory',
    });

    expect(result.bindings).toEqual([{ name: '"Finalization Chain Draft"' }]);
  });

  it('deduplicates a per-cgId and per-KA mirror when the root graph is empty', async () => {
    const store = new OxigraphStore();
    const engine = new DKGQueryEngine(store);
    const triple = q(ENTITY, NAME, '"Finalization Chain Draft"', PER_CGID);
    await store.insert([triple, { ...triple, graph: VM }]);

    const result = await engine.query(NAME_QUERY, {
      contextGraphId: CG,
      view: 'verifiable-memory',
    });

    expect(result.bindings).toEqual([{ name: '"Finalization Chain Draft"' }]);
  });

  it('keeps a published and a shared row that hold one value in different columns', async () => {
    const store = new OxigraphStore();
    await store.insert([q(ENTITY, NAME, '"same"', ROOT), q(ENTITY, TYPE, '"same"', `${ROOT}/_shared_memory`)]);

    const { bindings } = await new DKGQueryEngine(store).query(
      `SELECT ?name ?type WHERE { { ?s <${NAME}> ?name } UNION { ?s <${TYPE}> ?type } }`,
      { contextGraphId: CG, includeSharedMemory: true },
    );

    expect(bindings).toHaveLength(2);
    expect(bindings).toEqual(expect.arrayContaining([{ name: '"same"' }, { type: '"same"' }]));
  });
});

describe('CONSTRUCT and DESCRIBE answer with every statement once', () => {
  const KIND = 'http://schema.org/category';
  const SECOND = `${ROOT}/_verifiable_memory/0xAA/2`;
  const SHARED = `${ROOT}/_shared_memory`;
  const entity = (index: number) => `urn:finalization-chain:entity:${index}`;

  /** Two assets of one owner that repeat each other's statements; every entity has two names. */
  async function engineWithTwoAssets(): Promise<DKGQueryEngine> {
    const store = new OxigraphStore();
    await store.insert([ROOT, VM, SECOND].flatMap(graph => [1, 2].flatMap(index => [
      q(entity(index), NAME, `"Name ${index}"`, graph),
      q(entity(index), NAME, `"Other name ${index}"`, graph),
      q(entity(index), KIND, '"kind"', graph),
    ])));
    await store.insert([q(entity(1), KIND, '"kind"', SHARED), q(entity(3), KIND, '"kind"', SHARED)]);
    return new DKGQueryEngine(store);
  }
  const lines = (quads: Quad[] | undefined) => (quads ?? []).map(quad => `${quad.subject} ${quad.predicate} ${quad.object}`).sort();
  const kinds = (...indexes: number[]) => indexes.map(index => `${entity(index)} ${KIND} "kind"`);
  const everything = [1, 2].flatMap(index => [
    `${entity(index)} ${KIND} "kind"`, `${entity(index)} ${NAME} "Name ${index}"`, `${entity(index)} ${NAME} "Other name ${index}"`,
  ]).sort();

  const NAMED = `?s <${NAME}> ?name`;
  const OF_KIND = `?s <${KIND}> ?kind`;
  const scopes = [
    ['the default read', { contextGraphId: CG }],
    ['the view', { contextGraphId: CG, view: 'verifiable-memory' as const }],
  ] as const;

  it.each(scopes)('for one pattern in several assets, through %s', async (_name, options) => {
    const engine = await engineWithTwoAssets();
    // Two names each: two matches build the same statement.
    const built = await engine.query(`CONSTRUCT { ?s <${KIND}> ?kind } WHERE { ${NAMED} . ${OF_KIND} }`, options);
    expect(lines(built.quads)).toEqual(kinds(1, 2));
    expect(built.bindings).toEqual([]);
    const described = await engine.query(`DESCRIBE ?s WHERE { ${NAMED} }`, options);
    expect(lines(described.quads)).toEqual(everything);
  });

  it.each(scopes)('for the branches of a UNION, through %s', async (_name, options) => {
    const engine = await engineWithTwoAssets();
    const union = `{ ${NAMED} } UNION { ${OF_KIND} }`;
    expect(lines((await engine.query(`CONSTRUCT { ?s <${KIND}> "kind" } WHERE { ${union} }`, options)).quads)).toEqual(kinds(1, 2));
    expect(lines((await engine.query(`DESCRIBE ?s WHERE { ${union} }`, options)).quads)).toEqual(everything);
  });

  it('for a variable graph, and for published and shared data together', async () => {
    const engine = await engineWithTwoAssets();
    const byGraph = await engine.query(`CONSTRUCT { ${OF_KIND} } WHERE { GRAPH ?g { ${OF_KIND} } }`, { contextGraphId: CG });
    expect(lines(byGraph.quads)).toEqual(kinds(1, 2));
    const both = await engine.query(`CONSTRUCT { ${OF_KIND} } WHERE { ${OF_KIND} }`, { contextGraphId: CG, includeSharedMemory: true });
    expect(lines(both.quads)).toEqual(kinds(1, 2, 3));
  });

  it('for a statement about a blank node that two assets hold', async () => {
    const store = new OxigraphStore();
    await store.insert([q('_:b', NAME, '"same"', VM), q('_:b', NAME, '"same"', SECOND)]);
    const { quads } = await new DKGQueryEngine(store).query(
      'CONSTRUCT { ?s ?p ?o } WHERE { GRAPH ?g { ?s ?p ?o } }', { contextGraphId: CG, view: 'verifiable-memory' },
    );
    expect(quads).toHaveLength(1);
    expect(quads![0]).toMatchObject({ subject: expect.stringMatching(/^_:/), predicate: NAME, object: '"same"' });
  });

  it('leaves the rows of a SELECT as they are', async () => {
    const engine = await engineWithTwoAssets();
    const { bindings } = await engine.query(`SELECT ?s WHERE { ${NAMED} }`, { contextGraphId: CG });
    expect(bindings.map(({ s }) => s).sort()).toEqual([1, 1, 2, 2].map(entity));
  });

  it('keeps blank nodes apart that the store tells apart', async () => {
    const store = new OxigraphStore();
    await store.insert([VM, SECOND].flatMap((graph, index) => [
      q('_:b0', NAME, '"same"', graph), q('_:b0', NAME, `"only ${index}"`, graph), q(`_:own${index}`, NAME, '"same"', graph),
    ]));
    const engine = new DKGQueryEngine(store);
    const options = { contextGraphId: CG, view: 'verifiable-memory' as const };

    // `_:b0` of both assets is one label in the answer, so its equal statement was twice the same line.
    const read = (await engine.query(`CONSTRUCT { ${NAMED} } WHERE { ${NAMED} }`, options)).quads ?? [];
    const labels = new Set(read.map(({ subject }) => subject));
    expect(labels.size).toBe(3);
    expect(read.filter(({ object }) => object === '"same"')).toHaveLength(3);
    expect(read.map(({ object }) => object).sort()).toEqual(['"only 0"', '"only 1"', '"same"', '"same"', '"same"']);

    // A blank node of the template is a new one for every match.
    const made = (await engine.query(`CONSTRUCT { [] <${KIND}> "row" } WHERE { ${NAMED} }`, options)).quads ?? [];
    const matches = await engine.query(`SELECT ?s ?name WHERE { ${NAMED} }`, options);
    expect(made).toHaveLength(matches.bindings.length);
    expect(new Set(made.map(({ subject }) => subject)).size).toBe(made.length);
  });
});
