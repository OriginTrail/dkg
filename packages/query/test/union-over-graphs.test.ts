// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { contextGraphLayerUri, MemoryLayer, TrustLevel } from '@origintrail-official/dkg-core';
import { BlazegraphStore, OxigraphStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { DKGQueryEngine } from '../src/dkg-query-engine.js';
import type { QueryOptions } from '../src/query-engine.js';

// CI's tornado-blazegraph lane runs this file on a live server; elsewhere it runs on Oxigraph.
const endpoint = process.env.BLAZEGRAPH_TEST_URL;
if (process.env.DKG_REQUIRE_BLAZEGRAPH === '1' && !endpoint) throw new Error('Blazegraph CI endpoint is required');

const ID = `union-${randomUUID()}`;
const MIRROR = `${ID}-mirror`;
/** Its published and its shared part hold the same blank node. */
const NODES = `${ID}-nodes`;
/** Its root graph holds nothing. */
const ROOTLESS = `${ID}-rootless`;
const AGENT = '0x1111111111111111111111111111111111111111';
const uri = (id: string) => `did:dkg:context-graph:${id}`;
const [NAME, KIND, NEXT, HAS, SECRET] = ['urn:p:name', 'urn:p:kind', 'urn:p:next', 'urn:p:has', 'urn:p:secret'];
const quad = (subject: string, predicate: string, object: string, graph: string): Quad => ({ subject, predicate, object, graph });

const PUBLISHED = [uri(ID), `${uri(ID)}/_verifiable_memory/a/1`, `${uri(ID)}/_verifiable_memory/a/2`];
const SHARED = [`${uri(ID)}/_shared_memory/a/1`, `${uri(ID)}/_shared_memory/a/2`];
const PRIVATE = [1, 2].map(n => contextGraphLayerUri(ID, MemoryLayer.WorkingMemory, AGENT, n));
const OUTSIDE = [`${uri(`${ID}-other`)}/_verifiable_memory/a/1`, `urn:unlisted:${ID}`, `${uri(ID)}/_shared_memory_meta`];

/** What each graph holds: two items in a chain, one with a kind, one with two hidden parts. */
const items = (graph: string, prefix: string): Quad[] => [
  quad(`urn:${prefix}:1`, NAME, `"${prefix}-1"`, graph), quad(`urn:${prefix}:2`, NAME, `"${prefix}-2"`, graph),
  quad(`urn:${prefix}:1`, KIND, 'urn:kind:x', graph), quad(`urn:${prefix}:1`, NEXT, `urn:${prefix}:2`, graph),
  quad(`urn:${prefix}:2`, HAS, `urn:${prefix}:part1`, graph), quad(`urn:${prefix}:2`, HAS, `urn:${prefix}:part2`, graph),
];
/** A chain that goes back and forth between the first two graphs of a route: a path may follow it inside one graph only. */
const chain = ([first, second]: readonly string[], prefix: string): Quad[] => [
  [first, 1, NEXT, 2], [second, 2, HAS, 3], [first, 3, NEXT, 4], [second, 4, HAS, 5], [first, 5, NEXT, 6], [second, 6, NEXT, 7], [second, 7, HAS, 8],
].map(([graph, from, predicate, to]) => quad(`urn:${prefix}:chain${from}`, predicate as string, `urn:${prefix}:chain${to}`, graph as string));
/** Per layer, one item in the first graph and two in the second. Item 3 is published and shared. A path leads from each item to the next. */
const COUNTS = `${ID}-counts`;
const [SIZE, AFTER, LABEL] = ['urn:p:size', 'urn:p:after', 'urn:p:label'];
const counted = ([first, second]: readonly string[], from: number): Quad[] => [[first, from], [second, from + 1], [second, from + 2]].flatMap(([graph, n]) => [
  quad(`urn:count:${n}`, SIZE, `"${n}"`, graph as string), quad(`urn:count:${n}`, KIND, 'urn:kind:x', graph as string),
  quad(`urn:count:${n}`, AFTER, `urn:count:${Number(n) + 1}`, graph as string), quad(`urn:count:${n}`, LABEL, `"item ${n}"@en`, graph as string),
]);
const data: Quad[] = [
  ...counted([uri(COUNTS), `${uri(COUNTS)}/_verifiable_memory/a/1`], 1), ...counted([1, 2].map(n => `${uri(COUNTS)}/_shared_memory/a/${n}`), 3),
  ...counted([1, 2].map(n => contextGraphLayerUri(COUNTS, MemoryLayer.WorkingMemory, AGENT, n)), 1),
  ...chain(PUBLISHED, 'published'), ...chain(SHARED, 'shared'), ...chain(PRIVATE, 'private'),
  ...PUBLISHED.flatMap((graph, n) => items(graph, `published${n}`)),
  ...SHARED.flatMap((graph, n) => items(graph, `shared${n}`)),
  ...PRIVATE.flatMap((graph, n) => items(graph, `private${n}`)),
  ...OUTSIDE.flatMap((graph, n) => [...items(graph, `outside${n}`), quad(`urn:outside${n}:1`, SECRET, '"outside"', graph),
    // Statements of other graphs about an item in scope.
    quad('urn:published0:1', SECRET, '"outside"', graph), quad('urn:published0:2', NEXT, `urn:outside${n}:1`, graph)]),
  // One statement in the root graph and in the asset's own graph.
  ...[uri(MIRROR), `${uri(MIRROR)}/_verifiable_memory/a/1`].map(graph => quad('urn:both', NAME, '"both"', graph)),
  quad('urn:rootless', NAME, '"rootless"', `${uri(ROOTLESS)}/_verifiable_memory/a/1`),
  ...['_verifiable_memory', '_shared_memory'].map(layer => quad(`urn:node:${layer}`, NEXT, '_:stored', `${uri(NODES)}/${layer}/a/1`)),
];

const ROUTES: readonly { name: string; graphs: readonly string[]; options: QueryOptions }[] = [
  { name: 'no view', graphs: PUBLISHED, options: {} },
  { name: 'shared memory without a view', graphs: SHARED, options: { graphSuffix: '_shared_memory' } },
  { name: 'the verifiable-memory view', graphs: PUBLISHED, options: { view: 'verifiable-memory' } },
  { name: 'the shared-working-memory view', graphs: SHARED, options: { view: 'shared-working-memory' } },
  { name: 'the working-memory view', graphs: PRIVATE, options: { view: 'working-memory', agentAddress: AGENT } },
];
const TOGETHER = { name: 'published and shared data', graphs: [...PUBLISHED, ...SHARED], options: { includeSharedMemory: true } as QueryOptions };

const [A, B] = [`{ ?s <${NAME}> ?o }`, `{ ?s <${KIND}> ?o }`];
const PATTERNS: readonly (readonly [name: string, pattern: string])[] = [
  ['two branches', `${A} UNION ${B}`],
  ['three branches', `${A} UNION ${B} UNION { ?s <${NEXT}> ?o }`],
  ['branches that match the same', `${A} UNION ${A}`],
  ['more braces', `{ ${A} UNION ${B} }`],
  ['still more braces', `{ { ${A} UNION ${B} } }`],
  ['two UNIONs in a row', `${A} UNION ${B} { ?s <${NAME}> ?x } UNION { ?s <${HAS}> ?x }`],
  ['a triple beside it', `?s <${NEXT}> ?n . ${A} UNION ${B}`],
  ['a triple after it', `${A} UNION ${B} ?s <${NEXT}> ?n`],
  ['OPTIONAL beside it', `${A} UNION ${B} OPTIONAL { ?s <${NEXT}> ?n }`],
  ['OPTIONAL in a branch', `{ ?s <${NAME}> ?o OPTIONAL { ?s <${NEXT}> ?n } } UNION ${B}`],
  ['FILTER beside it', `${A} UNION ${B} FILTER(ISIRI(?o) || CONTAINS(?o, "-2"))`],
  ['FILTER in a branch', `{ ?s <${NAME}> ?o FILTER(CONTAINS(?o, "-2")) } UNION ${B}`],
  ['FILTER NOT EXISTS in a branch', `{ ?s <${NAME}> ?o FILTER NOT EXISTS { ?s <${NEXT}> ?n } } UNION ${B}`],
  ['BIND in a branch', `{ ?s <${NAME}> ?o BIND("name" AS ?from) } UNION { ?s <${KIND}> ?o BIND("kind" AS ?from) }`],
  ['MINUS in a branch', `{ ?s <${NAME}> ?o MINUS { ?s <${KIND}> ?k } } UNION ${B}`],
  ['MINUS beside it', `${A} UNION ${B} MINUS { ?s <${HAS}> ?h }`],
  ['VALUES in a branch', `{ VALUES ?p { <${NAME}> <${NEXT}> } ?s ?p ?o } UNION ${B}`],
  ['a nested SELECT in a branch', `{ SELECT ?s ?o WHERE { ?s <${NAME}> ?o } } UNION ${B}`],
  ['an anonymous blank node in a branch', `{ ?s <${HAS}> [] } UNION ${B}`],
  ['a named blank node in each branch', `{ ?s <${HAS}> _:a } UNION { ?s <${KIND}> _:b }`],
  ['a sequence path in a branch', `{ ?s <${NEXT}>/<${HAS}> ?o } UNION ${B}`],
  ['an alternative path in a branch', `{ ?s <${NAME}>|<${NEXT}> ?o } UNION ${B}`],
  ['a repeated path in a branch', `{ ?s <${NEXT}>+ ?o } UNION ${B}`],
  ['only an alternative path', `?s <${NAME}>|<${KIND}> ?o`],
  ['only an alternative path in parentheses', `?s (<${NAME}>|<${KIND}>) ?o`],
  ['only an alternative path with a repeated part', `?s <${KIND}>|<${NEXT}>+ ?o`],
  // A step that may be left out makes a path a UNION for Blazegraph. Alone it matches every term of a graph
  // with itself, also a term that several graphs hold: the FILTER leaves those rows out.
  ...([
    ['a repeated step', `<${NEXT}>*`], ['an optional step', `<${NEXT}>?`],
    ['a repeated step before another', `<${NEXT}>*/<${NAME}>`], ['an optional step before another', `<${NEXT}>?/<${NAME}>`],
    ['a repeated step between two others', `<${NEXT}>/<${NEXT}>*/<${HAS}>`], ['an optional step between two others', `<${NEXT}>/<${NEXT}>?/<${HAS}>`],
    ['a repeated step after another', `<${NEXT}>/<${HAS}>*`], ['an optional step after another', `<${NEXT}>/<${HAS}>?`],
    ['a repeated inverse step', `^<${NEXT}>*`], ['an optional inverse step', `^<${NEXT}>?`],
    ['a repeated inverse step before another', `(^<${NEXT}>)*/<${NAME}>`],
    ['an optional group', `(<${NEXT}>/<${HAS}>)?`], ['an optional group before another step', `(<${NEXT}>/<${NEXT}>)?/<${NAME}>`],
    ['a repeated group', `(<${NEXT}>/<${HAS}>)*`], ['a repeated group that takes a step', `(<${NEXT}>/<${HAS}>)+`], ['a repeated group with an optional step', `(<${NEXT}>?/<${HAS}>)+`],
    ['a repeated group with a repeated step', `(<${NEXT}>*/<${HAS}>)*`],
    ['a repeated choice', `(<${NEXT}>|<${HAS}>)*`], ['a repeated choice that takes a step', `(<${NEXT}>|<${HAS}>)+`],
    ['an optional choice before another step', `(<${NEXT}>|<${HAS}>)?/<${NAME}>`], ['a choice with a repeated step', `<${KIND}>|<${NEXT}>*`],
    ['a repeated negation', `(!<${NAME}>)*`],
  ] as const).map(([name, steps]) => [`only ${name}`, `?s ${steps} ?o FILTER(!sameTerm(?s, ?o))`] as const),
  ['an optional step without a FILTER', `?s <${NEXT}>?/<${HAS}> ?o`],
  ['a repeated group in a branch', `{ ?s (<${NEXT}>/<${HAS}>)+ ?o } UNION ${B}`],
  ['a repeated choice in a branch', `{ ?s (<${NEXT}>|<${HAS}>)+ ?o } UNION ${B}`],
  ['a UNION inside EXISTS', `?s <${NAME}> ?o FILTER EXISTS { { ?s <${KIND}> ?k } UNION { ?s <${SECRET}> ?k } }`],
  ['a branch that nothing in scope matches', `${A} UNION { ?s <${SECRET}> ?o }`],
];

type Row = Record<string, string>;
const bag = (rows: readonly Row[]) => rows.map(row => JSON.stringify(Object.fromEntries(Object.entries(row).sort()))).sort();
const value = (term: string | undefined) => /^"([^"]*)"/.exec(term ?? '')?.[1] ?? term;
/** The store, answering as it does and named as another: the engine then sends it that one's query text. */
const named = (store: TripleStore, engine: 'blazegraph' | undefined) => new Proxy(store, { get(target, key) {
  if (key === 'sparqlEngine') return engine;
  const found = Reflect.get(target, key, target);
  return typeof found === 'function' ? found.bind(target) : found;
} });
const asBlazegraph = (store: TripleStore) => named(store, 'blazegraph');

let store: TripleStore;
beforeAll(async () => {
  store = endpoint ? new BlazegraphStore(endpoint, { timeout: 20_000 }) : new OxigraphStore();
  await store.insert(data);
}, 30_000);
afterAll(async () => {
  for (const graph of new Set(data.map(({ graph }) => graph))) await store?.dropGraph(graph).catch(() => {});
  await store?.close().catch(() => {});
}, 30_000);

/** The answer that the store gives for each graph alone, put together. */
async function graphByGraph(graphs: readonly string[], pattern: string): Promise<Row[]> {
  const rows: Row[] = [];
  for (const graph of graphs) {
    const answer = await store.query(`SELECT * FROM <${graph}> FROM NAMED <${graph}> WHERE { GRAPH <${graph}> { ${pattern} } }`);
    if (answer.type === 'bindings') rows.push(...answer.bindings);
  }
  return rows;
}

/** The texts that read content, as the store got them. */
async function textsSent(run: () => Promise<unknown>): Promise<string[]> {
  const sent = vi.spyOn(store, 'query');
  try {
    await run();
    return sent.mock.calls.map(([text]) => text).filter(text => text.includes('urn:p:'));
  } finally { sent.mockRestore(); }
}

describe.each(endpoint ? ['Blazegraph'] : ['Oxigraph', 'Blazegraph query text'])('a UNION over several graphs (%s)', (kind) => {
  const query = (sparql: string, options: QueryOptions) => new DKGQueryEngine(kind === 'Blazegraph query text' ? asBlazegraph(store) : store)
    .query(sparql, { contextGraphId: ID, ...options });
  const select = async (sparql: string, options: QueryOptions) => (await query(sparql, options)).bindings;
  const count = async (pattern: string, options: QueryOptions) => value((await select(`SELECT (COUNT(*) AS ?n) WHERE { ${pattern} }`, options))[0]?.n);

  describe.each(ROUTES)('$name', ({ graphs, options }) => {
    // Shared memory without a view is read in a plain branch for each graph where the store can.
    const plainPaths = kind === 'Oxigraph' && options.graphSuffix !== undefined;

    it.each(PATTERNS)('reads every graph for %s', async (_name, pattern) => {
      const expected = await graphByGraph(graphs, pattern);
      expect(expected.length).toBeGreaterThan(0);
      const found = await select(`SELECT * WHERE { ${pattern} }`, options);
      expect(bag(found)).toEqual(bag(expected));
      expect(JSON.stringify(found)).not.toContain('outside');
      expect(await count(pattern, options)).toBe(String(expected.length));
    });

    it('applies DISTINCT, ORDER BY, LIMIT, OFFSET and GROUP BY to the whole answer', async () => {
      const union = `${A} UNION ${B}`;
      const rows = await graphByGraph(graphs, union);
      const objects = [...new Set(rows.map(row => row.o!))].filter(o => o.startsWith('"')).sort();
      const literals = `${union} FILTER(ISLITERAL(?o))`;
      expect((await select(`SELECT ?o WHERE { ${literals} } ORDER BY ?o`, options)).map(row => row.o)).toEqual(objects);
      expect((await select(`SELECT ?o WHERE { ${literals} } ORDER BY ?o LIMIT 2 OFFSET 1`, options)).map(row => row.o)).toEqual(objects.slice(1, 3));
      expect(await select(`SELECT ?s WHERE { ${union} } LIMIT 3`, options)).toHaveLength(3);
      // Each graph holds the same kind.
      expect(await select(`SELECT DISTINCT ?o WHERE { ${A} UNION ${B} FILTER(ISIRI(?o)) }`, options)).toEqual([{ o: 'urn:kind:x' }]);
      const groups = await select(`SELECT ?o (COUNT(?s) AS ?n) WHERE { ${union} } GROUP BY ?o HAVING(COUNT(?s) > 1)`, options);
      expect(groups.map(row => [row.o, value(row.n)])).toEqual([['urn:kind:x', String(graphs.length)]]);
    });

    it('builds CONSTRUCT, ASK and DESCRIBE from every graph', async () => {
      const subjects = [...new Set((await graphByGraph(graphs, `${A} UNION ${B}`)).map(row => row.s!))].sort();
      const built = await query(`CONSTRUCT { ?s <urn:out> ?o } WHERE { ${A} UNION ${B} }`, options);
      expect([...new Set(built.quads?.map(({ subject }) => subject))].sort()).toEqual(subjects);
      expect(built.bindings).toEqual([]);
      const last = subjects.at(-1)!;
      expect((await query(`ASK { { <${last}> <${NAME}> ?o } UNION { <${last}> <${SECRET}> ?o } }`, options)).bindings).toEqual([{ result: 'true' }]);
      expect((await query(`ASK { { <urn:outside0:1> <${NAME}> ?o } UNION { ?s <${SECRET}> ?o } }`, options)).bindings).toEqual([{ result: 'false' }]);
      const described = (await query(`DESCRIBE ?s WHERE { ${A} UNION { ?s <${SECRET}> ?o } }`, options)).quads ?? [];
      expect(JSON.stringify(described)).not.toContain('outside');
      expect([...new Set(described.map(({ subject }) => subject))].sort()).toEqual(subjects);
    });

    it('answers a UNION without variables', async () => {
      const last = graphs.at(-1)!;
      const [subject, object] = data.filter(q => q.graph === last && q.predicate === KIND).map(q => [q.subject, q.object])[0]!;
      const union = `{ <${subject}> <${KIND}> <${object}> } UNION { <${subject}> <${NEXT}> <urn:nothing> }`;
      const other = `{ <${subject}> <${SECRET}> "outside" } UNION { <urn:outside0:1> <${KIND}> <${object}> }`;
      expect((await query(`ASK { ${union} }`, options)).bindings).toEqual([{ result: 'true' }]);
      expect((await query(`ASK { ${other} }`, options)).bindings).toEqual([{ result: 'false' }]);
      expect(await count(union, options)).toBe('1');
      expect(await count(other, options)).toBe('0');
      for (const row of await select(`SELECT * WHERE { ${union} }`, options)) expect(row).toEqual({});
    });

    it('gives one row for a count without a match', async () => {
      expect(await count(`{ ?s <${SECRET}> ?o } UNION { <urn:outside0:1> <${NAME}> ?o }`, options)).toBe('0');
    });

    it('sends one query, over exactly the graphs of its scope', async () => {
      for (const sparql of [`SELECT * WHERE { ${A} UNION ${B} }`, `SELECT DISTINCT ?s WHERE { ${A} UNION ${B} } ORDER BY ?s LIMIT 5`, `ASK { ${A} UNION ${B} }`,
        // Blazegraph fails on these in a branch per graph.
        `SELECT DISTINCT ?s WHERE { { { ${A} UNION ${B} } } }`, `SELECT ?s ?o WHERE { ?s <${NAME}>|<${KIND}> ?o }`]) {
        const texts = await textsSent(() => query(sparql, options));
        expect(texts, sparql).toHaveLength(1);
        const listed = (clause: RegExp) => [...texts[0]!.matchAll(clause)].map(([, graph]) => graph).sort();
        // A view lists its base graph also when that holds nothing.
        const allowed = listed(/FROM NAMED <([^>]+)>/g);
        expect(allowed.filter(graph => graph !== `${uri(ID)}/_shared_memory`)).toEqual([...graphs].sort());
        expect(listed(/FROM <([^>]+)>/g)).toEqual(kind === 'Oxigraph' ? [] : allowed);
        expect(texts[0]!.includes('GRAPH <')).toBe(plainPaths && !sparql.includes('UNION'));
      }
    });

    it.each(['*', '?'])('writes a path with a step that may be left out as a plain branch for Oxigraph only (%s)', async (operator) => {
      for (const path of [`<${NEXT}>${operator}/<${NAME}>`, `<${NEXT}>/<${HAS}>${operator}`, `^<${NEXT}>${operator}`]) {
        const [text] = await textsSent(() => query(`SELECT ?s ?o WHERE { ?s ${path} ?o }`, options));
        expect(/UNION\s*\{\s*GRAPH </.test(text!)).toBe(plainPaths);
      }
    });

    it('reads a repeated group with one query and constant graphs on Blazegraph', async () => {
      const texts = await textsSent(() => query(`SELECT * WHERE { { ?s (<${NEXT}>/<${HAS}>)+ ?o } UNION ${B} }`, options));
      expect(texts).toHaveLength(1);
      const branches = [...texts[0]!.matchAll(/\{ SELECT \?s \?o WHERE \{ GRAPH <([^>]+)> \{/g)].map(([, graph]) => graph)
        .filter(graph => graph !== `${uri(ID)}/_shared_memory`);
      expect(branches.sort()).toEqual(kind === 'Oxigraph' ? [] : [...graphs].sort());
    });

    it('keeps a GRAPH in one branch inside the scope', async () => {
      await expect(query(`SELECT * WHERE { ${A} UNION { GRAPH <${OUTSIDE[0]}> { ?s <${KIND}> ?o } } }`, options)).rejects.toThrow(/outside the allowed graph set/);
      await expect(query(`SELECT * WHERE { ${A} UNION { GRAPH ?g { ?s <${KIND}> ?o } } }`, options)).rejects.toThrow(/GRAPH variables must appear at the top level/);
      const named = await select(`SELECT ?g ?s ?o WHERE { GRAPH ?g { { ?s <${SECRET}> ?o } UNION ${B} } }`, options);
      // Without a view, a caller's own GRAPH may also read the metadata graph.
      expect(named.map(row => row.g).filter(graph => options.view || graph !== OUTSIDE[2]).sort()).toEqual([...graphs].sort());
    });
  });

  describe(TOGETHER.name, () => {
    const { graphs, options } = TOGETHER;
    it.each(PATTERNS)('counts %s over both parts', async (_name, pattern) => {
      expect(await count(pattern, options)).toBe(String((await graphByGraph(graphs, pattern)).length));
    });

    it('groups over both parts in one query, and leaves other questions to one query for each part', async () => {
      const groups = `SELECT ?o (COUNT(?s) AS ?n) WHERE { ${A} UNION ${B} } GROUP BY ?o ORDER BY DESC(?n) LIMIT 1`;
      expect((await select(groups, options)).map(row => [row.o, value(row.n)])).toEqual([['urn:kind:x', String(graphs.length)]]);
      expect(await textsSent(() => query(groups, options))).toHaveLength(1);
      const plain = `SELECT ?s ?o WHERE { ${A} UNION ${B} }`;
      expect(bag(await select(plain, options))).toEqual(bag(await graphByGraph(graphs, `${A} UNION ${B}`)));
      expect(await textsSent(() => query(plain, options))).toHaveLength(2);
    });
  });

  it('gives a statement once for each graph that holds it, with and without more braces', async () => {
    for (const pattern of [`${A} UNION ${B}`, `{ ${A} UNION ${B} }`]) {
      for (const options of [{ contextGraphId: MIRROR }, { contextGraphId: MIRROR, view: 'verifiable-memory' as const }]) {
        const row = { s: 'urn:both', o: '"both"' };
        expect(await select(`SELECT ?s ?o WHERE { ${pattern} }`, options)).toEqual([row, row]);
        expect(await select(`SELECT DISTINCT ?s ?o WHERE { ${pattern} }`, options)).toEqual([row]);
      }
    }
  });

  it('answers nothing for a UNION that asks for a trust level, as before', async () => {
    expect(await select(`SELECT * WHERE { ${A} UNION ${B} }`, { view: 'verifiable-memory', minTrust: TrustLevel.ConsensusVerified })).toEqual([]);
  });
});

/** Short forms whose text a scoped read has to change before the store can answer them. */
describe.each(endpoint ? ['Blazegraph'] : ['Oxigraph', 'Blazegraph query text'])('short forms over several graphs (%s)', (kind) => {
  const query = (sparql: string, options: QueryOptions) => new DKGQueryEngine(kind === 'Blazegraph query text' ? asBlazegraph(store) : store)
    .query(sparql, { contextGraphId: ID, ...options });
  const select = async (sparql: string, options: QueryOptions) => (await query(sparql, options)).bindings;
  const triples = async (sparql: string, options: QueryOptions) =>
    ((await query(sparql, options)).quads ?? []).map(({ subject, predicate, object }) => `${subject} ${predicate} ${object}`).sort();
  /** A statement that one graph holds, without a variable. */
  const statementOf = (graph: string) => data.filter(q => q.graph === graph && q.predicate === KIND).map(q => `<${q.subject}> <${KIND}> <${q.object}>`)[0]!;

  describe.each([...ROUTES, TOGETHER])('$name', ({ graphs, options }) => {
    const statement = statementOf(graphs.at(-1)!);
    const elsewhere = statementOf(OUTSIDE[0]);

    it('builds the short CONSTRUCT from every graph', async () => {
      const names = (await graphByGraph(graphs, `?s <${NAME}> ?o`)).map(row => `${row.s} ${NAME} ${row.o}`).sort();
      expect(names).toHaveLength(2 * graphs.length);
      expect(await triples(`CONSTRUCT WHERE { ?s <${NAME}> ?o }`, options)).toEqual(names);
      expect(await triples(`CONSTRUCT WHERE { ?s <${NAME}> ?o . # every name\n }`, options)).toEqual(names);
      const onePart = { ...options, includeSharedMemory: undefined };
      const inOrder = (await graphByGraph(options.includeSharedMemory ? PUBLISHED : graphs, `?s <${NAME}> ?o`))
        .sort((a, b) => (a.o! < b.o! ? -1 : 1)).map(row => `${row.s} ${NAME} ${row.o}`);
      for (const [order, triple] of [['?o', inOrder[0]], ['DESC(?o)', inOrder.at(-1)]]) {
        expect(await triples(`PREFIX p: <urn:p:> construct where { ?s p:name ?o } ORDER BY ${order} LIMIT 1`, onePart), order).toEqual([triple]);
      }
      expect(await triples(`CONSTRUCT WHERE { ${statement} }`, options)).toEqual([statement.replace(/[<>]/g, '')]);
      expect(await triples(`CONSTRUCT WHERE { ${elsewhere} }`, options)).toEqual([]);
    });

    const [NAMED, UNNAMED] = ['_:item', '[]'].map(node => `{ ${node} <${NAME}> ?name ; <${NEXT}> ?next }`);
    it.each([
      ['a CONSTRUCT', `CONSTRUCT ${NAMED} WHERE { ?s <${NAME}> ?name ; <${NEXT}> ?next }`],
      ['a short CONSTRUCT', `CONSTRUCT WHERE ${NAMED}`], ['a short CONSTRUCT with []', `CONSTRUCT WHERE ${UNNAMED}`],
    ])('makes a node of its own for each match of %s', async (_what, sparql) => {
      const built = new Map<string, string[]>();
      for (const triple of await triples(sparql, options)) {
        const [subject, ...rest] = triple.split(' ');
        expect(subject).toMatch(/^_:/);
        built.set(subject!, [...(built.get(subject!) ?? []), rest.join(' ')]);
      }
      const items = await graphByGraph(graphs, `?s <${NAME}> ?name ; <${NEXT}> ?next`);
      expect(items).toHaveLength(graphs.length);
      const inAnyOrder = (nodes: readonly string[][]) => nodes.map(node => [...node].sort().join()).sort();
      expect(inAnyOrder([...built.values()])).toEqual(inAnyOrder(items.map(row => [`${NAME} ${row.name}`, `${NEXT} ${row.next}`])));
    });

    it('makes a node of its own for each match when the query names its graphs itself', async () => {
      const match = `?s <${NAME}> ?name ; <${NEXT}> ?next`;
      for (const own of [`GRAPH <${graphs[0]}> { ${match} }`, `GRAPH ?g { ${match} } FILTER(?g = <${graphs[0]}>)`]) {
        expect(await triples(`CONSTRUCT ${UNNAMED} WHERE { ${own} }`, options), own).toHaveLength(2);
      }
    });

    it('counts a match that binds no variable', async () => {
      const count = async (pattern: string, counted = 'COUNT(*)') => (await select(`SELECT (${counted} AS ?n) WHERE { ${pattern} }`, options)).map(row => value(row.n));
      expect(await count(statement)).toEqual(['1']);
      expect(await count(`${statement} OPTIONAL { ?x <${SECRET}> ?y }`)).toEqual(['1']);
      expect(await count(`SELECT ?y WHERE { ${statement} OPTIONAL { ?x <${SECRET}> ?y } }`)).toEqual(['1']);
      expect(await count(`${statement} FILTER(1 = 1)`, 'COUNT(*) + 1')).toEqual(['2']);
      expect(await count(elsewhere)).toEqual(['0']);
      // Two matches without variables are two rows.
      if (!options.includeSharedMemory) expect(await count(`{ ${statement} } UNION { ${statement} }`)).toEqual(['2']);
      expect(await count(`${statement} FILTER(1 = 2)`)).toEqual(['0']);
    });

    it('names the graphs that hold something', async () => {
      // Without a view, a caller's own GRAPH may also read the metadata graph.
      const inScope = (rows: readonly Row[]) => rows.map(row => row.g!).filter(graph => options.view || graph !== OUTSIDE[2]);
      const found = await select('SELECT ?g WHERE { GRAPH ?g {} }', options);
      expect(inScope(found).sort()).toEqual([...graphs].sort());
      expect(found.every(row => Object.keys(row).join() === 'g')).toBe(true);
      const byGraph = (rows: readonly Row[]) => [...rows].sort((a, b) => a.g!.localeCompare(b.g!));
      expect(byGraph(await select('SELECT * WHERE { GRAPH ?g { } }', options))).toEqual(byGraph(found));
      expect(inScope(await select(`SELECT ?g ?s WHERE { GRAPH ?g {} . GRAPH ?g { ?s <${KIND}> ?o } }`, options)).sort()).toEqual([...graphs].sort());
      expect(await select('SELECT ?g WHERE { GRAPH ?g {} FILTER(?g = <urn:nothing>) }', options)).toEqual([]);
      const first = `GRAPH <${graphs[0]}>`;
      expect(await select(`SELECT * WHERE { ${first} {} }`, options)).toEqual([{}]);
      expect(await select(`SELECT ?s WHERE { ${first} {} ${first} { ?s <${KIND}> ?o } }`, options)).toHaveLength(1);
      expect(await select(`ASK { ${first} {} }`, options)).toEqual([{ result: 'true' }]);
      const either = `${first} { ?s <${KIND}> ?o } FILTER(?s = <urn:nothing> || EXISTS { ${first} {} })`;
      expect(await select(`SELECT ?s WHERE { ${either} }`, options)).toHaveLength(1);
      expect(await select(`ASK { ${either} }`, options)).toEqual([{ result: 'true' }]);
      // The first graph holds several statements, and the block gives one row for it.
      const counted = (n: number) => `EXISTS { { SELECT (COUNT(*) AS ?n) WHERE { ${first} {} } } FILTER(?n = ${n}) }`;
      expect(await select(`ASK { FILTER ${counted(1)} }`, options)).toEqual([{ result: 'true' }]);
      expect(await select(`ASK { FILTER(1 = 2 || ${counted(1)}) FILTER(!${counted(2)}) }`, options)).toEqual([{ result: 'true' }]);
      expect(await select(`SELECT ?s WHERE { ${first} { ?s <${KIND}> ?o } FILTER ${counted(1)} }`, options)).toHaveLength(1);
    });

    it('names the graphs for what stands before the list that a query brings itself', async () => {
      const [one, two] = graphs.map(graph => `<${graph}>`);
      // The first graph is listed twice, in two spellings.
      const again = `u:${graphs[0]!.at(-1)}`;
      const asked = async (between: string, list = `${one} ${two} ${again}`) => (await select(
        `PREFIX u: <${graphs[0]!.slice(0, -1)}> SELECT ?g ?more WHERE { GRAPH ?g {} ${between} VALUES ?g { ${list} } }`, options,
      )).map(row => `${row.g} ${row.more ?? '-'}`).sort();
      // The answers for the published and the shared part are put together without repeats.
      const rows = (first: string, second: string) =>
        [`${graphs[0]} ${first}`, ...(options.includeSharedMemory ? [] : [`${graphs[0]} ${first}`]), `${graphs[1]} ${second}`].sort();
      expect(await asked('BIND(?g AS ?more)')).toEqual(rows(graphs[0]!, graphs[1]!));
      expect(await asked(`OPTIONAL { VALUES (?g ?more) { (${two} <urn:more>) } }`)).toEqual(rows('-', 'urn:more'));
      expect(await asked(`MINUS { VALUES ?g { ${one} } }`)).toEqual([`${graphs[1]} -`]);
      // A list in the SELECT line is another one.
      const listed = await select(`SELECT ?g (EXISTS { VALUES ?g { ${one} } } AS ?listed) WHERE { GRAPH ?g {} MINUS { VALUES ?g { ${one} } } VALUES ?g { ${one} ${two} } }`, options);
      expect(listed.map(row => row.g)).toEqual([graphs[1]]);
      // A list that also names a graph of another context graph.
      expect(await asked('BIND(?g AS ?more)', `<${OUTSIDE[0]}> ${two}`)).toEqual([`${graphs[1]} ${graphs[1]}`]);
    });
  });

  it.each<readonly [nothing: string, beside: string, options: QueryOptions]>([
    [uri(ROOTLESS), `${uri(ROOTLESS)}/_verifiable_memory/a/1`, { contextGraphId: ROOTLESS }],
    [uri(ROOTLESS), `${uri(ROOTLESS)}/_verifiable_memory/a/1`, { contextGraphId: ROOTLESS, view: 'verifiable-memory' }],
    [`${uri(ID)}/_shared_memory`, SHARED[0]!, { view: 'shared-working-memory' }], [`${uri(ID)}/_shared_memory`, SHARED[0]!, TOGETHER.options],
  ])('finds nothing in a graph that holds nothing (%#)', async (nothing, beside, options) => {
    const row = `GRAPH <${beside}> { ?s <${NAME}> ?o }`;
    expect(await select(`SELECT ?s WHERE { ${row} }`, options)).not.toEqual([]);
    expect(await select(`SELECT * WHERE { GRAPH <${nothing}> {} }`, options)).toEqual([]);
    expect(await select(`SELECT ?s WHERE { GRAPH <${nothing}> {} ${row} }`, options)).toEqual([]);
    // A caller's own list may name such a graph, too.
    const listed = `SELECT ?g ?copy WHERE { GRAPH ?g {} BIND(?g AS ?copy) VALUES ?g { <${nothing}> <${beside}> } }`;
    expect(new Set((await select(listed, options)).map(({ g, copy }) => `${g} ${copy}`))).toEqual(new Set([`${beside} ${beside}`]));
    // To Oxigraph, a graph that the query's own dataset lists is there.
    if (kind !== 'Blazegraph query text') expect(await select(`ASK { GRAPH <${nothing}> {} }`, options)).toEqual([{ result: 'false' }]);
  });

  it('keeps a stored blank node the same in both parts, beside a new one for each match', async () => {
    const options = { ...TOGETHER.options, contextGraphId: NODES };
    const found = await select(`SELECT ?s ?o WHERE { ?s <${NEXT}> ?o }`, options);
    expect(found).toHaveLength(2);
    const [stored, ...others] = new Set(found.map(row => row.o));
    expect(others).toEqual([]);
    expect(stored).toMatch(/^_:/);
    const { quads: made = [] } = await query(`CONSTRUCT { _:item <${HAS}> _:child . _:child <${NEXT}> ?o } WHERE { ?s <${NEXT}> ?o }`, options);
    const [items, children] = [HAS, NEXT].map(predicate => made.filter(row => row.predicate === predicate));
    expect(children!.map(({ object }) => object)).toEqual([stored, stored]);
    // Each match has an item and a child of its own, and these two still belong together.
    expect(items!.map(({ object }) => object).sort()).toEqual(children!.map(({ subject }) => subject).sort());
    for (const { subject } of made) expect(subject).toMatch(/^_:/);
    expect(new Set([stored, ...made.map(({ subject }) => subject)]).size).toBe(5);
  });

  it('sends a count without a context graph as it stands', async () => {
    const asked = new DKGQueryEngine(kind === 'Blazegraph query text' ? asBlazegraph(store) : store);
    for (const sparql of [`SELECT (COUNT(*) AS ?n) WHERE { { ?s <${SIZE}> ?o } }`, `SELECT (COUNT(*) AS ?n) WHERE { <urn:count:1> <${SIZE}> "1" }`]) {
      expect(await textsSent(() => asked.query(sparql))).toEqual([sparql]);
      // In a context graph the same count is written in another way for Blazegraph.
      const scoped = await textsSent(() => asked.query(sparql, { contextGraphId: ID }));
      expect(scoped.some(text => text.includes('COUNT(1)'))).toBe(kind.startsWith('Blazegraph'));
    }
  });
});

describe.each(endpoint ? ['Blazegraph', 'no engine named'] : ['Oxigraph', 'Blazegraph query text', 'no engine named'])('arithmetic and repeated groups beside a count (%s)', (kind) => {
  const ITEMS = `?s <${SIZE}> ?o OPTIONAL { ?s <${KIND}> ?k }`;
  const BRANCHES = `{ ?s <${SIZE}> ?o } UNION { ?s <${KIND}> ?o }`;
  const REPEATED = `?s (<${AFTER}>|<${HAS}>)+ ?x`;
  const inner = (variables: string, select: string) => `SELECT ${variables} WHERE { { ${select} } }`;
  const numbers = (...list: number[]) => list.map(n => ({ y: String(n) }));
  const items = (...list: number[]) => list.map(n => ({ s: `urn:count:${n}` }));
  const kinds = (...list: number[]) => list.map(n => ({ k: 'urn:kind:x', y: String(n) }));
  // A pair that a repeated group finds in two graphs, and that isn't joined to anything, comes once from a live Blazegraph.
  const pairs = endpoint ? 7 : 8;

  // The answer on each route with published or private data and on the shared view; over both parts; on shared memory
  // without a view, which answers a nested SELECT once per share.
  const QUESTIONS: readonly (readonly [name: string, sparql: string, layer: Row[], both: Row[], shared: Row[], sharedView?: Row[]])[] = [
    ['COUNT(*) + 1', `SELECT (COUNT(*) + 1 AS ?y) WHERE { ${ITEMS} }`, numbers(4), numbers(6), numbers(4)],
    ['COUNT(*) * 2', `SELECT (COUNT(*) * 2 AS ?y) WHERE { ${ITEMS} }`, numbers(6), numbers(10), numbers(6)],
    ['COUNT(*) * 2 of a UNION', `SELECT (COUNT(*) * 2 AS ?y) WHERE { ${BRANCHES} }`, numbers(12), numbers(20), numbers(12)],
    ['HAVING(COUNT(*) * 2 > 3)', `SELECT ?s WHERE { ${ITEMS} } GROUP BY ?s HAVING(COUNT(*) * 2 > 3)`, [], [], []],
    ['HAVING(COUNT(*) + 1 > 3)', `SELECT ?k (COUNT(*) AS ?y) WHERE { ${ITEMS} } GROUP BY ?k HAVING(COUNT(*) + 1 > 3)`, kinds(3), kinds(5), kinds(3)],
    ['ORDER BY DESC(COUNT(*) + 1)', `SELECT ?k (COUNT(*) AS ?y) WHERE { ${ITEMS} } GROUP BY ?k ORDER BY DESC(COUNT(*) + 1)`, kinds(3), kinds(5), kinds(3)],
    ['ORDER BY DESC(COUNT(*) * 2)', `SELECT ?k (COUNT(*) AS ?y) WHERE { ${ITEMS} } GROUP BY ?k ORDER BY DESC(COUNT(*) * 2)`, kinds(3), kinds(5), kinds(3)],
    // A nested count covers every graph of the scope, and a statement that both parts hold for each of them.
    ['a nested COUNT(*) + 1', inner('?y', `SELECT (COUNT(*) + 1 AS ?y) WHERE { ${ITEMS} }`), numbers(4), numbers(7), numbers(2, 3)],
    ['a nested COUNT(*) * 2', inner('?y', `SELECT (COUNT(*) * 2 AS ?y) WHERE { ${ITEMS} }`), numbers(6), numbers(12), numbers(2, 4)],
    ['a nested COUNT(*) + 1 of a UNION', inner('?y', `SELECT (COUNT(*) + 1 AS ?y) WHERE { ${BRANCHES} }`), numbers(7), numbers(13), numbers(7)],
    ['a nested COUNT(*) * 2 of a UNION', inner('?y', `SELECT (COUNT(*) * 2 AS ?y) WHERE { ${BRANCHES} }`), numbers(12), numbers(24), numbers(12)],
    ['a nested HAVING(COUNT(*) * 2 > 3)', inner('?k ?y', `SELECT ?k (COUNT(*) AS ?y) WHERE { ${ITEMS} } GROUP BY ?k HAVING(COUNT(*) * 2 > 3)`), kinds(3), kinds(6), kinds(2)],
    ['a nested ORDER BY DESC(COUNT(*) + 1)', inner('?k ?y', `SELECT ?k (COUNT(*) AS ?y) WHERE { ${ITEMS} } GROUP BY ?k ORDER BY DESC(COUNT(*) + 1)`), kinds(3), kinds(6), kinds(1, 2)],
    ['a nested count of a repeated group', inner('?y', `SELECT (COUNT(*) AS ?y) WHERE { ${REPEATED} }`), numbers(4), numbers(pairs), numbers(1, 3)],
    ['a nested DISTINCT over a repeated group', inner('?k', `SELECT DISTINCT ?k WHERE { ${REPEATED} . ?s <${KIND}> ?k }`),
      [{ k: 'urn:kind:x' }], [{ k: 'urn:kind:x' }], [{ k: 'urn:kind:x' }, { k: 'urn:kind:x' }]],
    ['a nested GROUP BY over a repeated group', inner('?k ?y', `SELECT ?k (COUNT(*) AS ?y) WHERE { ${REPEATED} . ?s <${KIND}> ?k } GROUP BY ?k`), kinds(4), kinds(8), kinds(1, 3)],
    ['a nested LIMIT over a repeated group', inner('?s', `SELECT ?s WHERE { ${REPEATED} } ORDER BY ?s LIMIT 1`), items(1), items(1, 3, 4), items(3, 4), items(3)],
    ['a repeated group between two fixed terms', `SELECT (COUNT(*) AS ?y) WHERE { <urn:count:3> (<${AFTER}>|<${HAS}>)+ <urn:count:4> }`, numbers(1), numbers(2), numbers(1)],
    ['a repeated group from a literal', `SELECT (COUNT(*) AS ?y) WHERE { "item 3"@en (^<${LABEL}>/<${AFTER}>)+ ?x }`, numbers(1), numbers(1), numbers(1)],
  ];
  const ask = async (sparql: string, options: QueryOptions) => {
    const asked = kind === 'no engine named' ? named(store, undefined) : kind === 'Blazegraph query text' ? asBlazegraph(store) : store;
    const { bindings } = await new DKGQueryEngine(asked).query(sparql, { contextGraphId: COUNTS, ...options });
    return bag(bindings.map(row => Object.fromEntries(Object.entries(row).map(([key, term]) => [key, value(term)!]))));
  };

  describe.each(ROUTES)('$name', ({ name, options }) => {
    it.each(QUESTIONS)('answers %s', async (_name, sparql, layer, _both, shared, sharedView = layer) => {
      const expected = name === 'shared memory without a view' ? shared : name === 'the shared-working-memory view' ? sharedView : layer;
      expect(await ask(sparql, options)).toEqual(bag(expected));
    });
  });
  it.each(QUESTIONS)('answers %s over published and shared data together', async (_name, sparql, _layer, both) => {
    expect(await ask(sparql, { includeSharedMemory: true })).toEqual(bag(both));
  });
});
