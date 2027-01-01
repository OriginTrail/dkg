// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { BlazegraphStore, OxigraphStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { DKGQueryEngine } from '../src/dkg-query-engine.js';
import type { QueryOptions } from '../src/query-engine.js';

// CI's tornado-blazegraph lane runs this file on a live server; elsewhere it runs on Oxigraph.
const endpoint = process.env.BLAZEGRAPH_TEST_URL;
if (process.env.DKG_REQUIRE_BLAZEGRAPH === '1' && !endpoint) throw new Error('Blazegraph CI endpoint is required');

const ID = `combined-${randomUUID()}`;
const ONLY_SHARED = `${ID}-only-shared`;
const EVEN = `${ID}-even`;
const HIDDEN = `${ID}-hidden`;
const BUSY = `${ID}-busy`;
const PAGE_VALUES = `${ID}-page-values`;
const CORRELATED = `${ID}-correlated`;
const PROJECTED = `${ID}-projected`;
const uri = (id: string) => `did:dkg:context-graph:${id}`;
const VM = `${uri(ID)}/_verifiable_memory/a/1`;
const SWM = `${uri(ID)}/_shared_memory/a`;
const [NAME, KIND, NEXT, SIZE, NOTE] = ['urn:p:name', 'urn:p:kind', 'urn:p:next', 'urn:p:size', 'urn:p:note'];
const quad = (subject: string, predicate: string, object: string, graph: string): Quad => ({ subject, predicate, object, graph });
const [HAS, VIA, TO, LIST] = ['urn:p:has', 'urn:p:via', 'urn:p:to', 'urn:p:list'];
const RDF = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#';
const integer = (n: number) => `"${n}"^^<http://www.w3.org/2001/XMLSchema#integer>`;
const item = (name: string, kind: string, graph: string) => [
  quad(`urn:item:${name}`, NAME, `"${name}"`, graph), quad(`urn:item:${name}`, KIND, `urn:kind:${kind}`, graph),
];

const data: Quad[] = [
  // An unrestricted LIMIT 1 would choose urn:a before the shared candidate.
  quad('urn:a', VIA, '"published"', uri(PAGE_VALUES)),
  quad('urn:both', VIA, '"published"', uri(PAGE_VALUES)),
  quad('urn:both', VIA, '"shared"', `${uri(PAGE_VALUES)}/_shared_memory/a/1`),
  quad('urn:both', NOTE, '"sibling"', `${uri(PAGE_VALUES)}/_shared_memory/a/1`),
  // Published: a, c, e. Shared: b, d, f, and e once more. Sorted, the two parts alternate.
  ...item('a', 'x', uri(ID)), ...item('c', 'y', VM), ...item('e', 'x', VM),
  ...item('b', 'x', `${SWM}/2`), ...item('d', 'y', `${SWM}/2`), ...item('f', 'z', `${SWM}/3`), ...item('e', 'x', `${SWM}/3`),
  quad('urn:item:a', SIZE, integer(1), uri(ID)), quad('urn:item:b', SIZE, integer(10), `${SWM}/2`),
  // One half of a chain in each part.
  quad('urn:item:a', NEXT, 'urn:item:b', VM), quad('urn:item:b', NOTE, '"end"', `${SWM}/2`),
  // Never in scope.
  ...item('0', 'x', `${uri(ID)}/_shared_memory_meta`), ...item('00', 'x', uri(`${ID}-other`)),
  ...item('out', 'x', `${uri(ID)}/_shared_memory_meta`), ...item('out2', 'x', uri(`${ID}-other`)),
  ...Array.from({ length: 15 }, (_, n) => quad(`urn:s:${n}`, NAME, `"${n}"`, `${uri(ONLY_SHARED)}/_shared_memory/a/1`)),
  // The same number of different statements in each part.
  ...[0, 1, 2].map(n => quad(`urn:vm:${n}`, NAME, `"${n}"`, uri(EVEN))),
  ...[0, 1, 2].map(n => quad(`urn:swm:${n}`, NAME, `"${n}"`, `${uri(EVEN)}/_shared_memory/a/1`)),
  // One published graph in which three different matches look the same without their hidden terms.
  ...[1, 2, 3].flatMap(n => [
    quad('urn:h', HAS, `urn:hidden:${n}`, uri(HIDDEN)),
    quad('urn:h', VIA, `urn:hop:${n}`, uri(HIDDEN)), quad(`urn:hop:${n}`, TO, 'urn:end', uri(HIDDEN)),
    quad('urn:h', LIST, `urn:cell:${n}`, uri(HIDDEN)),
    quad(`urn:cell:${n}`, `${RDF}first`, 'urn:end', uri(HIDDEN)), quad(`urn:cell:${n}`, `${RDF}rest`, `${RDF}nil`, uri(HIDDEN)),
  ]),
  quad('urn:h', NAME, '"same"', uri(HIDDEN)), quad('urn:h', KIND, '"same"', uri(HIDDEN)),
  quad('urn:elsewhere', SIZE, integer(1), `${uri(HIDDEN)}/_shared_memory/a/1`),
  // Different subjects in different layers can project to one binding.
  quad('urn:a', NAME, '"published"', uri(PROJECTED)),
  quad('urn:b', NAME, '"published"', `${uri(PROJECTED)}/_shared_memory/a/1`),
  quad('urn:c', NAME, '"shared"', `${uri(PROJECTED)}/_shared_memory/a/1`),
  // One projected subject is present in both layers, only one qualifies.
  quad('urn:both', VIA, '"published"', uri(PROJECTED)),
  quad('urn:both', VIA, '"shared"', `${uri(PROJECTED)}/_shared_memory/a/1`),
  quad('urn:both', NOTE, '"sibling"', `${uri(PROJECTED)}/_shared_memory/a/1`),
  quad('urn:a', VIA, '"published"', uri(CORRELATED)),
  quad('urn:a', VIA, '"shared"', `${uri(CORRELATED)}/_shared_memory/a/1`),
  quad('urn:b', VIA, '"shared"', `${uri(CORRELATED)}/_shared_memory/a/1`),
  quad('urn:a', NOTE, '"sibling"', `${uri(CORRELATED)}/_shared_memory/a/1`),
  // More published than shared.
  ...Array.from({ length: 12 }, (_, n) => quad(`urn:busy:${n}`, NAME, '"published"', uri(BUSY))),
  quad('urn:busy:shared', NAME, '"shared"', `${uri(BUSY)}/_shared_memory/a/1`),
];

const value = (term: string | undefined) => /^"([^"]*)"/.exec(term ?? '')?.[1] ?? term;
/** The store, answering as it does and named as Blazegraph: the engine then sends it Blazegraph's query text. */
const asBlazegraph = (store: TripleStore) => new Proxy(store, { get(target, key) {
  if (key === 'sparqlEngine') return 'blazegraph';
  const found = Reflect.get(target, key, target);
  return typeof found === 'function' ? found.bind(target) : found;
} });

let store: TripleStore;
beforeAll(async () => {
  store = endpoint ? new BlazegraphStore(endpoint, { timeout: 20_000 }) : new OxigraphStore();
  await store.insert(data);
}, 30_000);
afterAll(async () => {
  for (const graph of new Set(data.map(({ graph }) => graph))) await store?.dropGraph(graph).catch(() => {});
  await store?.close().catch(() => {});
}, 30_000);

function suiteQueries(kind: string) {
  const query = (sparql: string, options: QueryOptions = {}) => new DKGQueryEngine(kind === 'Blazegraph query text' ? asBlazegraph(store) : store)
    .query(sparql, { contextGraphId: ID, includeSharedMemory: true, ...options });
  const rows = async (sparql: string, options?: QueryOptions) => (await query(sparql, options)).bindings
    .map(row => Object.fromEntries(Object.entries(row).map(([key, term]) => [key, value(term)])));
  const names = async (sparql: string) => (await rows(sparql)).map(row => row.name);

  return { query, rows, names };
}

function graphLocalJoins({ rows, names }: ReturnType<typeof suiteQueries>) {
  it('pages a fixed pattern once, then restores both graphs for a sibling join', async () => {
    const fixed = (slice: string) => names(`SELECT ?name WHERE {
      { SELECT * WHERE { <urn:item:e> <${NAME}> "e" } ${slice} }
      ?s <${NAME}> ?name
    } ORDER BY ?name`);
    expect(await fixed('OFFSET 1')).toEqual([]);
    expect(await fixed('LIMIT 1')).toEqual(['c', 'e', 'f']);
  });

  it('deduplicates inside the nested page before an overlap can displace the next subject', async () => {
    // e occurs in both layers and f occurs only in shared memory.
    const page = (slice: string) => rows(`SELECT ?s WHERE { { SELECT ?s WHERE {
      ?s <${NAME}> [] FILTER(?s IN (<urn:item:e>, <urn:item:f>))
    } ORDER BY ?s ${slice} } } ORDER BY ?s`);
    expect(await page('LIMIT 2')).toEqual([{ s: 'urn:item:e' }, { s: 'urn:item:f' }]);
    expect(await page('LIMIT 1 OFFSET 1')).toEqual([{ s: 'urn:item:f' }]);
  });

  it('deduplicates different subjects with equal projections inside a nested page', async () => {
    const text = `SELECT ?name WHERE { {
      SELECT ?name WHERE { ?s <${NAME}> ?name } ORDER BY ?name LIMIT 1 OFFSET 1
    } }`;
    expect(await rows(text, { contextGraphId: PROJECTED })).toEqual([{ name: 'shared' }]);
  });

  it('allows an outer BIND to reuse variables hidden by EXISTS or a child projection', async () => {
    for (const pattern of [
      `?s <${NAME}> ?name FILTER EXISTS { ?s <${KIND}> ?tag }`,
      `{ SELECT ?s ?name WHERE { ?s <${NAME}> ?name ; <${KIND}> ?tag } }`,
    ]) {
      const text = `SELECT ?s ?tag WHERE {
        { SELECT * WHERE { ${pattern} } }
        BIND("outer" AS ?tag)
      } ORDER BY ?s LIMIT 1`;
      expect(await rows(text)).toEqual([{ s: 'urn:item:a', tag: 'outer' }]);
    }
  });

  it.each(['', 'ORDER BY ?s LIMIT 1'])('keeps disjoint MINUS projections and removes only same-graph matches (%s)', async slice => {
    const minus = (name: string, predicate: string) => rows(`SELECT ?s WHERE {
      { SELECT ?s WHERE { ?s <${NAME}> ?name } ${slice} }
      MINUS { SELECT ${name} WHERE { ${name} <${predicate}> ?other } }
    } ORDER BY ?s LIMIT 1`);
    expect(await minus('?t', KIND)).toEqual([{ s: 'urn:item:a' }]);
    expect(await minus('?s', KIND)).toEqual([]);
    // The NEXT statement for a belongs to a different graph from its NAME.
    expect(await minus('?s', NEXT)).toEqual([{ s: 'urn:item:a' }]);
  });

  it('excludes earlier metadata and unrelated context rows before limiting a nested page', async () => {
    const pattern = `?s <${NAME}> ?name`;
    for (const inner of [pattern, `{ SELECT ?s WHERE { ${pattern} } }`]) {
      expect(await rows(`SELECT ?s ?kind WHERE {
        { SELECT ?s WHERE { ${inner} } ORDER BY ?s LIMIT 1 }
        ?s <${KIND}> ?kind
      } ORDER BY ?s`)).toEqual([{ s: 'urn:item:a', kind: 'urn:kind:x' }]);
    }
  });

  it('removes the separator of a variable-free MINUS between two triples', async () => {
    const text = (minus: string) => `SELECT ?s WHERE {
      ?s <${NAME}> ?name . ${minus} ?s <${KIND}> ?kind
    } ORDER BY ?s`;
    const expected = await rows(text(''));
    expect(expected.length).toBeGreaterThan(0);
    expect(await rows(text('MINUS { SELECT * WHERE { <urn:a> <urn:b> <urn:c> } } .'))).toEqual(expected);
  });

  it.each(['published', 'shared'])('evaluates projected EXISTS in the origin of each %s page row', async layer => {
    const query = `SELECT ?s ?hit ?miss ?side WHERE {
      { SELECT ?s (IF(EXISTS { ?s <${NOTE}> ?note }, "yes", "no") AS ?hit)
          (IF(NOT EXISTS { ?s <${NOTE}> ?other }, "yes", "no") AS ?miss)
        WHERE { ?s <${VIA}> "${layer}" } LIMIT 1 }
      ?s <${VIA}> ?side
    } ORDER BY ?s`;
    expect(await rows(query, { contextGraphId: PROJECTED })).toEqual([{
      s: 'urn:both', side: layer, hit: layer === 'shared' ? 'yes' : 'no', miss: layer === 'shared' ? 'no' : 'yes',
    }]);
  });

  it.each([
    'DESC(EXISTS { ?s <urn:p:note> "end" })',
    'DESC(EXISTS { ?s <urn:p:note> ?note })',
    'DESC(IF(EXISTS { ?s <urn:p:note> "end" }, 1, 0))',
    'DESC(EXISTS { <urn:item:b> <urn:p:note> "end" })',
    'ASC(NOT EXISTS { ?s <urn:p:note> "end" })',
    'NOT EXISTS { ?s <urn:p:note> "end" }',
  ])('ranks the page inside the contributing graph for %s', async order => {
    const text = `SELECT ?s ?size WHERE {
      { SELECT ?s WHERE { ?s <${SIZE}> ?value } ORDER BY ${order} ?s LIMIT 1 }
      ?s <${SIZE}> ?size
    }`;
    expect(await rows(text)).toEqual([{ s: 'urn:item:b', size: '10' }]);
  });

  it('binds the alias before a graph-local sort check and keeps its private variable local', async () => {
    const text = `SELECT ?s ?size WHERE {
      { SELECT (?subject AS ?s) WHERE { ?subject <${SIZE}> ?value }
        ORDER BY DESC(EXISTS { ?s <${NOTE}> ?note }) ?s LIMIT 1 }
      ?s <${SIZE}> ?size
    }`;
    expect(await rows(text)).toEqual([{ s: 'urn:item:b', size: '10' }]);
  });

  it('binds a chain of projection aliases before sorting a nested page by EXISTS', async () => {
    const text = `SELECT ?s ?size WHERE {
      { SELECT (?subject AS ?first) (?first AS ?second) (?second AS ?s) WHERE { ?subject <${SIZE}> ?value }
        ORDER BY DESC(EXISTS { ?s <${NOTE}> ?note }) ?s LIMIT 1 }
      ?s <${SIZE}> ?size
    }`;
    expect(await rows(text)).toEqual([{ s: 'urn:item:b', size: '10' }]);
  });

  it('correlates projected EXISTS with the subject inside a single graph', async () => {
    const text = `SELECT ?s ?hit ?miss ?side WHERE {
      { SELECT ?s (IF(EXISTS { ?s <${NOTE}> ?note }, "yes", "no") AS ?hit)
          (IF(NOT EXISTS { ?s <${NOTE}> ?other }, "yes", "no") AS ?miss)
        WHERE { ?s <${VIA}> "shared" } ORDER BY ?s LIMIT 2 }
      ?s <${VIA}> ?side
    } ORDER BY ?s`;
    expect(await rows(text, { contextGraphId: CORRELATED })).toEqual([
      { s: 'urn:a', side: 'shared', hit: 'yes', miss: 'no' },
      { s: 'urn:b', side: 'shared', hit: 'no', miss: 'yes' },
    ]);
  });

  it.each(['a', 'b'])('joins trailing VALUES before testing projected EXISTS for %s', async subject => {
    const text = `SELECT ?hit ?miss WHERE {
      { SELECT (IF(EXISTS { ?s <${NAME}> "a" }, "yes", "no") AS ?hit)
          (IF(NOT EXISTS { ?s <${NAME}> "a" }, "yes", "no") AS ?miss)
        WHERE { <urn:item:a> <${NAME}> "a" } LIMIT 1 VALUES ?s { <urn:item:${subject}> } }
      BIND(1 AS ?other)
    } ORDER BY ?hit`;
    expect(await rows(text)).toEqual([{ hit: subject === 'a' ? 'yes' : 'no', miss: subject === 'a' ? 'no' : 'yes' }]);
  });

  it('checks the public domain of a mixed MINUS group, including its BIND outputs', async () => {
    const minus = (target: string) => rows(`SELECT ?s WHERE {
      { SELECT ?s WHERE { ?s <${NAME}> "a" } }
      MINUS { { SELECT ?t WHERE { ?t <${NAME}> "a" } } BIND(?t AS ${target}) }
    } ORDER BY ?s`);
    expect(await minus('?flag')).toEqual([{ s: 'urn:item:a' }]);
    expect(await minus('?s')).toEqual([]);
  });

  it('restores OPTIONAL only from the winning graph and retains an unmatched winner', async () => {
    const page = (layer: string) => rows(`SELECT ?s ?note WHERE {
      { SELECT ?s WHERE { ?s <${VIA}> "${layer}" } LIMIT 1 }
      OPTIONAL { ?s <${NOTE}> ?note }
    }`, { contextGraphId: PROJECTED });
    expect(await page('published')).toEqual([{ s: 'urn:both' }]);
    expect(await page('shared')).toEqual([{ s: 'urn:both', note: 'sibling' }]);
  });

  it('excludes only the global winner of a sliced right-hand MINUS', async () => {
    const text = `SELECT ?s WHERE {
      ?s <${NAME}> ?name
      MINUS { SELECT ?s WHERE { ?s <${KIND}> ?kind } ORDER BY ?s LIMIT 1 }
    } ORDER BY ?s`;
    expect(await rows(text)).toEqual(['b', 'c', 'd', 'e', 'f'].map(id => ({ s: `urn:item:${id}` })));
  });

  it('requires a shared bound name on each side of a nested MINUS', async () => {
    const page = `SELECT ?s WHERE {
      { SELECT ?s ?absent WHERE { ?s <${NAME}> ?name } ORDER BY ?s LIMIT 1 }
      MINUS { { SELECT ?t ?absent WHERE { ?t <${KIND}> ?absent } } }
    } ORDER BY ?s`;
    expect(await rows(page)).toEqual([{ s: 'urn:item:a' }]);
    expect(await rows(page.replaceAll('?t', '?s'))).toEqual([]);
    expect(await rows(page.replace('?t ?absent', '?t ?s'))).toEqual([{ s: 'urn:item:a' }]);
  });

  it('keeps sibling SELECT joins local when sorting and slicing their combined answers', async () => {
    const siblings = `SELECT ?a ?c WHERE {
      { SELECT ?a ?b WHERE { ?a <${NEXT}> ?b } }
      { SELECT ?b ?c WHERE { ?b <${NOTE}> ?c } }
    }`;
    expect(await rows(siblings)).toEqual([]);
    expect(await rows(siblings + ' ORDER BY ?a')).toEqual([]);
    expect(await rows(siblings + ' ORDER BY ?a LIMIT 1')).toEqual([]);
    expect(await rows(siblings.replace('SELECT ?a ?b', 'SELECT *') + ' ORDER BY ?a')).toEqual([]);
    const joined = `SELECT * WHERE {
      { SELECT * WHERE { ?s <${NAME}> ?name } }
      { SELECT DISTINCT ?s ?kind WHERE { ?s <${KIND}> ?kind } }
    } ORDER BY ?name LIMIT 2`;
    expect(await rows(joined)).toEqual([
      { s: 'urn:item:a', name: 'a', kind: 'urn:kind:x' },
      { s: 'urn:item:b', name: 'b', kind: 'urn:kind:x' },
    ]);
  });

  it('keeps a nested wildcard local so the outer BIND can introduce its own variable', async () => {
    expect(await rows(`SELECT ?name ?tag WHERE {
      { SELECT * WHERE { ?s <${NAME}> ?name } }
      BIND("outer" AS ?tag)
    } ORDER BY ?name LIMIT 1`)).toEqual([{ name: 'a', tag: 'outer' }]);
  });

  it.each([true, false])('keeps a single global winner local to its sibling (first=%s)', async first => {
    const join = (page: string, other: string) => rows(`SELECT ?s WHERE {
      ${first ? page + other : other + page}
    } ORDER BY ?s`);
    const split = `{ SELECT ?s ?b WHERE { ?s <${NEXT}> ?b } ORDER BY ?s LIMIT 1 }`;
    expect(await join(split, `{ SELECT REDUCED * WHERE { ?b <${NOTE}> ?c } }`)).toEqual([]);
    const winner = `{ SELECT ?s WHERE { ?s <${NAME}> ?name } ORDER BY ?s LIMIT 1 }`;
    const runner = `{ SELECT ?s WHERE { ?s <${NOTE}> ?note } }`;
    expect(await join(winner, runner)).toEqual([]);
    expect(await join(winner.replace('LIMIT 1', 'LIMIT 1 OFFSET 1'), runner)).toEqual([{ s: 'urn:item:b' }]);
    const page = `{ SELECT ?s WHERE { ?s <${NAME}> ?name } ORDER BY ?s LIMIT 1 OFFSET 1 }`;
    const kind = `{ SELECT REDUCED * WHERE { ?s <${KIND}> ?kind } }`;
    expect(await join(page, kind)).toEqual([{ s: 'urn:item:b' }]);
    expect(await join(page.replace('OFFSET 1', 'OFFSET 5'), kind)).toEqual([{ s: 'urn:item:f' }]);
  });

  it('keeps the ordinary left row when the OPTIONAL page wins in another graph', async () => {
    const optional = (predicate: string) => rows(`SELECT ?s ?t WHERE {
      ?s <${NEXT}> ?v OPTIONAL { SELECT ?t WHERE { ?t <${predicate}> ?w } LIMIT 1 }
    } ORDER BY ?s`);
    expect(await optional(NOTE)).toEqual([{ s: 'urn:item:a' }]);
    expect(await optional(NEXT)).toEqual([{ s: 'urn:item:a', t: 'urn:item:a' }]);
  });

  it('does not bind an unbound page winner from a losing sibling graph', async () => {
    const page = `SELECT ?x ?y WHERE {
      { SELECT ?x WHERE { { ?x <${NEXT}> ?v } UNION { ?s <${NOTE}> ?v } } ORDER BY ?x LIMIT 1 }
      { SELECT ?y WHERE { ?y <${NEXT}> ?z } }
    } ORDER BY ?y`;
    expect(await rows(page)).toEqual([]);
    expect(await rows(page.replace(`?y <${NEXT}>`, `?y <${NOTE}>`))).toEqual([{ y: 'urn:item:b' }]);
    const replay = page.replace('SELECT ?x WHERE {', 'SELECT ?x WHERE { { SELECT ?x WHERE {')
      .replace('} ORDER BY ?x', '} } } ORDER BY ?x');
    expect(await rows(replay)).toEqual([]);
    expect(await rows(replay.replace('LIMIT 1', 'LIMIT 1 OFFSET 1')))
      .toEqual([{ x: 'urn:item:a', y: 'urn:item:a' }]);
    const wildcard = replay.replace('SELECT ?x ?y', 'SELECT *').replace(`?y <${NEXT}>`, `?y <${NOTE}>`);
    expect(await rows(wildcard)).toEqual([{ y: 'urn:item:b' }]);
    expect(await rows(page.replace('LIMIT 1', 'LIMIT 1 OFFSET 1')))
      .toEqual([{ x: 'urn:item:a', y: 'urn:item:a' }]);
  });
}

function orderedPages({ rows }: ReturnType<typeof suiteQueries>) {
  it.each(['', 'ORDER BY ?s LIMIT 3'])('renders nested pages from complete child spans (%s)', async slice => {
    const text = `SELECT ?s WHERE {
      { SELECT ?s WHERE { { SELECT ?s WHERE { ?s <${NAME}> ?n } ${slice} } } ORDER BY ?s LIMIT 1 OFFSET 1 }
      { SELECT ?s WHERE { ?s <${NOTE}> ?v } }
    } ORDER BY ?s`;
    expect(await rows(text)).toEqual([{ s: 'urn:item:b' }]);
    expect(await rows(text.replace('OFFSET 1', 'OFFSET 0'))).toEqual([]);
  });

  it.each(['', 'ORDER BY ?kind'])('keeps a replayed child winner stable through a tied page (%s)', async order => {
    const sent = vi.spyOn(store, 'query');
    try {
      const result = await rows(`SELECT ?s WHERE {
        { SELECT ?s WHERE {
          { SELECT ?s WHERE { ?s <${KIND}> ?kind FILTER(?kind = <urn:kind:x>) } ${order} LIMIT 1 }
        } LIMIT 1 }
        ?s <${NAME}> ?name
      }`);
      expect(result).toEqual([{ s: 'urn:item:a' }]);
      const text = sent.mock.calls.find(([query]) => query.includes(KIND))![0];
      const expected = order ? /ORDER BY\s+\?kind\s+ASC\(\?s\)/gi : /ORDER BY\s+ASC\(\?s\)/gi;
      expect(text.match(expected)).toHaveLength(2);
    } finally { sent.mockRestore(); }
  });

  it('applies a replayed child tie-breaker before its slice and trailing VALUES', async () => {
    const text = `SELECT ?s WHERE {
      { SELECT ?s WHERE {
        { SELECT REDUCED ?s WHERE { ?s <${NAME}> ?n } LIMIT 1 # choose the eligible row
          VALUES ?n { "b" } }
      } LIMIT 1 }
      ?s <${NOTE}> ?note
    }`;
    expect(await rows(text)).toEqual([{ s: 'urn:item:b' }]);
  });

  it('evaluates a deterministic leaf once and restores both matching graphs', async () => {
    const sent = vi.spyOn(store, 'query');
    try {
      const text = `SELECT ?s ?side WHERE {
        { SELECT ?s WHERE { ?s <${VIA}> ?input } LIMIT 1 }
        ?s <${VIA}> ?side
      } ORDER BY ?side`;
      expect(await rows(text, { contextGraphId: PROJECTED })).toEqual([
        { s: 'urn:both', side: 'published' }, { s: 'urn:both', side: 'shared' },
      ]);
      const read = sent.mock.calls.find(([source]) => source.includes(VIA))![0];
      expect(read.split(`<${VIA}> ?input`)).toHaveLength(2);
    } finally { sent.mockRestore(); }
  });

  it('does not restore a child result excluded before the parent offset', async () => {
    const nested = (slice: string) => rows(`SELECT ?s WHERE {
      { SELECT ?s WHERE { { SELECT ?s WHERE { ?s <${NAME}> ?n } ORDER BY ?s ${slice} } }
        ORDER BY ?s LIMIT 1 OFFSET 1 }
      { SELECT ?s WHERE { ?s <${NOTE}> ?v } }
    } ORDER BY ?s`);
    expect(await nested('LIMIT 1')).toEqual([]);
    expect(await nested('')).toEqual([{ s: 'urn:item:b' }]);
  });

  it('groups sibling branches of a UNION and keeps query variables local', async () => {
    const queryText = `SELECT ?s WHERE {
      { { SELECT * WHERE { ?s <${NEXT}> ?other } } { SELECT ?other WHERE { ?other <${NOTE}> ?o } } }
      UNION { SELECT ?s WHERE { ?s <${NAME}> "b" } }
    } ORDER BY ?s`;
    expect(await rows(queryText)).toEqual([{ s: 'urn:item:b' }]);
    const single = `SELECT ?s WHERE { { SELECT * WHERE { $s <${NAME}> ?n . ?s <${NAME}> ?n } } }
      ORDER BY ?s LIMIT 1`;
    expect(await rows(single, { contextGraphId: ONLY_SHARED })).toEqual([{ s: 'urn:s:0' }]);
    expect(await rows(single.replace('$s', String.raw`?\u0073`))).toEqual([{ s: 'urn:item:a' }]);
  });

  it.each([['ASC', 'a'], ['DESC', 'b']])('sorts a computed projection by a hidden input (%s)', async (order, name) => {
    const text = `SELECT ?key WHERE {
      { SELECT (STR(?s) AS ?key) WHERE { ?s <${SIZE}> ?size } ORDER BY ${order}(?size) LIMIT 1 }
      { SELECT ?key WHERE { ?t <${NAME}> ?n BIND(STR(?t) AS ?key) } }
    }`;
    expect(await rows(text)).toEqual([{ key: `urn:item:${name}` }]);
  });

  it.each([['ASC', 'b', 0], ['DESC', 'a-long-projected-key', 0], ['ASC', 'a-long-projected-key', 1]] as const)(
    'binds a projected alias before ranking it with a hidden input (%s, %s, offset %i)', async (order, key, offset) => {
      // Length reverses the order that ?size alone would give.
      const text = `SELECT ?key WHERE {
        { SELECT (IF(?s = <urn:item:a>, "a-long-projected-key", "b") AS ?key) WHERE { ?s <${SIZE}> ?size }
          ORDER BY ${order}(STRLEN(?key) + ?size) LIMIT 1 OFFSET ${offset} }
        { SELECT ?key WHERE { VALUES ?key { "a-long-projected-key" "b" } } }
      }`;
      expect(await rows(text)).toEqual([{ key }]);
    },
  );

  it.each([`?s <${NAME}> ?v`, `{ SELECT ?s WHERE { ?s <${NAME}> ?v } }`])(
    'keeps generated braces outside a page comment in %s', async body => {
      const text = `SELECT ?s WHERE {
        { SELECT ?s WHERE { ${body} } ORDER BY ?s LIMIT 1 # first row
        }
        ?s <${KIND}> ?kind
      }`;
      expect(await rows(text)).toEqual([{ s: 'urn:item:a' }]);
    },
  );

  it('slices computed aliases before restoring their matching graphs', async () => {
    const text = `SELECT ?key WHERE {
      { SELECT (STR(?s) AS ?key) WHERE { ?s <${NAME}> ?n } ORDER BY ?s LIMIT 1 OFFSET 5 }
      { SELECT ?key WHERE { ?t <${KIND}> ?kind BIND(STR(?t) AS ?key) } }
    } ORDER BY ?key`;
    expect(await rows(text)).toEqual([{ key: 'urn:item:f' }]);
  });

  it('retains child graph identity when a sliced parent hides the child sort key', async () => {
    const text = `SELECT ?s WHERE {
      { SELECT ?s WHERE {
        { SELECT ?s ?v WHERE { ?s <${VIA}> ?v } ORDER BY ?v LIMIT 1 }
      } LIMIT 1 }
      { SELECT ?s WHERE { ?s <${NOTE}> ?note } }
    } ORDER BY ?s`;
    const scope = { contextGraphId: PROJECTED };
    expect(await rows(text, scope)).toEqual([]);
    expect(await rows(text.replace('ORDER BY ?v', 'ORDER BY DESC(?v)'), scope)).toEqual([{ s: 'urn:both' }]);
  });

  it('bounds the number of child replays for deeply nested pages', async () => {
    let read = `?s <${NAME}> ?n`;
    for (let i = 0; i < 9; i++) read = `{ SELECT ?s WHERE { ${read} } LIMIT 1 }`;
    await expect(rows(`SELECT ?s WHERE { ${read} }`)).rejects.toThrow(/graph rewrite branch limit/);
  });

  it.each([true, false])('keeps ordinary neighbors of a single sliced subquery in its graph (page first = %s)', async first => {
    const page = `{ SELECT ?s WHERE { ?s <${VIA}> "published" } ORDER BY ?s LIMIT 1 }`;
    const sibling = `?s <${NOTE}> ?note .`;
    const text = `SELECT ?s WHERE { ${first ? page + ' ' + sibling : sibling + ' ' + page} }`;
    const scope = { contextGraphId: PROJECTED };
    expect(await rows(text, scope)).toEqual([]);
    expect(await rows(text.replace('"published"', '"shared"'), scope)).toEqual([{ s: 'urn:both' }]);
  });

  it('applies trailing VALUES to the winner and to its matching graph', async () => {
    const text = `SELECT ?s WHERE {
      { SELECT ?s WHERE { ?s <${VIA}> ?v } ORDER BY ?s LIMIT 1 VALUES ?v { "shared" } }
      { SELECT ?s WHERE { ?s <${NOTE}> ?b } }
    } ORDER BY ?s`;
    const scope = { contextGraphId: PAGE_VALUES };
    expect(await rows(text, scope)).toEqual([{ s: 'urn:both' }]);
    expect(await rows(text.replace('VALUES ?v { "shared" }', ''), scope)).toEqual([]);
    // Force urn:both to win on the published side. Replaying both graphs
    // would incorrectly let the shared sibling through.
    const published = text.replace('"shared"', '"published"').replace('BY ?s LIMIT', 'BY DESC(?s) LIMIT');
    expect(await rows(published, scope)).toEqual([]);
  });

  it('projects variables introduced only in trailing VALUES through a sliced wildcard join', async () => {
    const text = `SELECT ?s ?via WHERE {
      { SELECT * WHERE { ?s <${VIA}> "shared" } ORDER BY ?s LIMIT 1 VALUES ?via { "extra" } }
      { SELECT ?s WHERE { ?s <${NOTE}> ?note } }
    } ORDER BY ?s`;
    const scope = { contextGraphId: PROJECTED };
    expect(await rows(text, scope)).toEqual([{ s: 'urn:both', via: 'extra' }]);
    expect(await rows(text.replace('"shared"', '"published"'), scope)).toEqual([]);
  });
}

function generatedIdentifiers({ rows }: ReturnType<typeof suiteQueries>) {
  it.each(['?s (UUID() AS ?id)', '?s ?id', '*'])('keeps a volatile projection bound across sibling joins (%s)', async projection => {
    const bind = projection.includes('UUID()') ? '' : 'BIND(UUID() AS ?id)';
    const text = `SELECT ?s ?id WHERE {
      { SELECT ${projection} WHERE { ?s <${NAME}> ?n ${bind} } ORDER BY ?s LIMIT 1 OFFSET 0 }
      { SELECT ?s WHERE { ?s <${NOTE}> ?v } }
    } ORDER BY ?s`;
    expect(await rows(text)).toEqual([]);
    expect(await rows(text.replace('OFFSET 0', 'OFFSET 1')))
      .toEqual([{ s: 'urn:item:b', id: expect.stringMatching(/^urn:uuid:/) }]);
    const overlap = text.replace(`<${NOTE}>`, `<${KIND}>`).replace('OFFSET 0', 'OFFSET 5');
    expect(await rows(overlap)).toEqual([{ s: 'urn:item:f', id: expect.stringMatching(/^urn:uuid:/) }]);
  });

  it('orders the distinct page once when a volatile tie breaker follows the subject', async () => {
    const text = `SELECT ?s WHERE {
      { SELECT ?s WHERE { ?s <${NAME}> ?name } ORDER BY ?s RAND() LIMIT 1 OFFSET 5 }
      { SELECT ?s WHERE { ?s <${KIND}> ?kind } }
    }`;
    const sent = vi.spyOn(store, 'query');
    try {
      expect(await rows(text)).toEqual([{ s: 'urn:item:f' }]);
      const reads = sent.mock.calls.map(([queryText]) => queryText).filter(queryText => queryText.includes(NAME));
      expect(reads).toHaveLength(1);
      expect(reads[0]).toMatch(/ORDER BY\s+\?s\s+RAND\(\)\s+LIMIT 1 OFFSET 5/i);
      expect(reads[0]!.match(/\bRAND\s*\(/gi)).toHaveLength(1);
    } finally { sent.mockRestore(); }
    const filtered = text.replace('ORDER BY ?s RAND()', 'ORDER BY ?s').replace('?name }', '?name FILTER(RAND() >= 0) }');
    const single = vi.spyOn(store, 'query');
    try {
      const outcome = await rows(filtered);
      expect(outcome).toEqual([{ s: 'urn:item:f' }]);
      const read = single.mock.calls.find(([q]) => q.includes(NAME))![0];
      expect(read.match(/\bRAND\s*\(/gi)).toHaveLength(1);
      expect(await rows(filtered.replace('>= 0', '< 0'))).toEqual([]);
    } finally { single.mockRestore(); }
  });

  it.each([['ASC', 'a'], ['DESC', 'b']])('sorts by a hidden key after one volatile filter (%s)', async (order, name) => {
    expect(await rows(`SELECT ?s WHERE {
      { SELECT ?s WHERE { ?s <${SIZE}> ?size FILTER(RAND() >= 0) } ORDER BY ${order}(?size) LIMIT 1 }
      ?s <${NAME}> ?n
    }`)).toEqual([{ s: `urn:item:${name}` }]);
  });

  it('rejects two hidden sort keys on a volatile page but accepts one', async () => {
    const first = (order: string) => rows(`SELECT ?s WHERE {
      { SELECT DISTINCT ?s WHERE { ?s <${NAME}> ?name
        VALUES (?s ?primary ?secondary) { (<urn:item:a> 1 10) (<urn:item:b> 2 5) }
        FILTER(RAND() >= 0)
      } ORDER BY ${order} LIMIT 1 }
      ?s <${KIND}> ?kind
    }`);
    await expect(first('ASC(?primary) DESC(?secondary)')).rejects.toThrow(/unsupported compound hidden/);
    expect(await first('ASC(?primary)')).toEqual([{ s: 'urn:item:a' }]);
  });

  it.each([
    ['ASC', 'DESC', 0, 'a'], ['DESC', 'ASC', 0, 'b'],
    ['ASC', 'ASC', 0, 'b'], ['ASC', 'DESC', 1, 'b'],
  ] as const)('replays deterministic pages with two hidden keys (%s, %s, offset %i)', async (first, second, offset, winner) => {
    const result = await rows(`SELECT * WHERE {
      { SELECT DISTINCT ?s WHERE { ?s <${NAME}> ?name
        VALUES (?s ?primary ?secondary) { (<urn:item:a> 1 10) (<urn:item:b> 1 5) (<urn:item:b> 2 20) }
      } ORDER BY ${first}(?primary) ${second}(?secondary) LIMIT 1 OFFSET ${offset} }
      { SELECT ?side WHERE { ?side <${SIZE}> ?size } }
    }`);
    expect(result).toEqual([{ s: `urn:item:${winner}`, side: `urn:item:${winner}` }]);
  });

  it.each(['?rank', 'ASC(?rank)'])('pages the unbound occurrence first for %s', async order => {
    const read = (offset: number) => rows(`SELECT ?s WHERE {
      { SELECT DISTINCT ?s WHERE { ?s <${NAME}> ?n
        VALUES (?s ?rank) { (<urn:item:a> 10) (<urn:item:b> 5) (<urn:item:a> UNDEF) }
      } ORDER BY ${order} LIMIT 1 OFFSET ${offset} }
      ?s <${KIND}> ?kind
    }`);
    expect(await read(0)).toEqual([{ s: 'urn:item:a' }]);
    expect(await read(1)).toEqual([{ s: 'urn:item:b' }]);
  });

  it.each([[1, 10], [10, 1]])('orders groups in both directions with hidden keys %i then %i', async (a, b) => {
    const first = (direction: string) => rows(`SELECT ?s WHERE {
      { SELECT DISTINCT ?s WHERE { ?s <${NAME}> ?n
        VALUES (?s ?key) { (<urn:item:a> ${a}) (<urn:item:a> ${b}) (<urn:item:b> 5) }
        FILTER(RAND() >= 0)
      } ORDER BY ${direction}(?key) LIMIT 1 }
      ?s <${KIND}> ?kind
    }`);
    expect(await first('ASC')).toEqual([{ s: 'urn:item:a' }]);
    expect(await first('DESC')).toEqual([{ s: 'urn:item:a' }]);
  });

  it.each([
    ['STRLEN(?v)', 'a'], ['(STRLEN(?v))', 'a'], ['ASC(STRLEN(?v))', 'a'], ['DESC(STRLEN(?v))', 'b'],
    ['STR(?v)', 'b'], ['DESC(STR(?v))', 'a'],
  ])('computes hidden %s before grouping a volatile page', async (order, winner) => {
    expect(await rows(`SELECT ?s WHERE {
      { SELECT DISTINCT ?s WHERE { ?s <${NAME}> ?name
        VALUES (?s ?v) { (<urn:item:a> "zz") (<urn:item:b> "abc") (<urn:item:a> "y") }
        FILTER(RAND() >= 0)
      } ORDER BY ${order} LIMIT 1 }
      ?s <${KIND}> ?kind
    }`)).toEqual([{ s: `urn:item:${winner}` }]);
  });

  it('groups the actual projected value when a conditional skips a generated identifier', async () => {
    const page = (offset: number) => rows(`SELECT DISTINCT ?id WHERE {
      { SELECT DISTINCT (IF(true, "fixed", STR(UUID())) AS ?id) WHERE {
        ?s <${NAME}> ?name
      } OFFSET ${offset} LIMIT 1 }
      ?item <${KIND}> ?kind
    }`);
    expect(await page(0)).toEqual([{ id: 'fixed' }]);
    expect(await page(1)).toEqual([]);
  });

  it.each([
    `<urn:item:b> <${NAME}> "b" VALUES ?x { 1 1 }`,
    `{ <urn:item:b> <${NAME}> "b" } UNION { <urn:item:b> <${NAME}> "b" }`,
  ])('keeps identical occurrences distinct when each generates a fresh UUID (%s)', async pattern => {
    const page = (offset: number) => rows(`SELECT ?id WHERE {
      { SELECT DISTINCT (UUID() AS ?id) WHERE { ${pattern} } OFFSET ${offset} LIMIT 1 }
      <urn:item:b> <${NOTE}> ?note
    }`);
    expect(await page(1)).toEqual([{ id: expect.stringMatching(/^urn:uuid:/) }]);
    expect(await page(2)).toEqual([]);
  });

  it('scopes BNODE labels to the original solutions before paging and joining siblings', async () => {
    const page = (offset: number) => rows(`SELECT ?id ?side WHERE {
      { SELECT DISTINCT (BNODE(?label) AS ?id) WHERE {
        ?s <${SIZE}> ?size BIND("same" AS ?label)
      } ORDER BY ?size LIMIT 2 OFFSET ${offset} }
      { SELECT ?side WHERE { ?side <${SIZE}> ?v } }
    } ORDER BY ?side`);
    const both = await page(0);
    expect(both.map(row => row.side)).toEqual(['urn:item:a', 'urn:item:b']);
    const blank = expect.stringMatching(/^_:\S+$/);
    expect(both.map(row => row.id)).toEqual([blank, blank]);
    expect(new Set(both.map(row => row.id)).size).toBe(2);
    expect(await page(1)).toEqual([{ id: blank, side: 'urn:item:b' }]);
  });

  it('assigns a generated ID once when the only page key is the unit', async () => {
    const text = `SELECT ?id WHERE {
      { SELECT (UUID() AS ?id) WHERE { <urn:item:b> <${NAME}> "b" } LIMIT 1 }
      <urn:item:b> <${NOTE}> ?note
    }`;
    expect(await rows(text)).toEqual([{ id: expect.stringMatching(/^urn:uuid:/) }]);
    expect(await rows(text.replace('LIMIT 1', 'LIMIT 0'))).toEqual([]);
  });

  it('keeps a generated ID as the only output on a page with a sibling', async () => {
    const text = `SELECT ?id WHERE {
      { SELECT (UUID() AS ?id) WHERE { ?s <${NAME}> ?name } ORDER BY ?s OFFSET 1 LIMIT 1 }
      <urn:item:b> <${NOTE}> ?note
    }`;
    expect(await rows(text)).toEqual([{ id: expect.stringMatching(/^urn:uuid:/) }]);
    expect(await rows(text.replace('OFFSET 1', 'OFFSET 0'))).toEqual([]);
    for (const [expression, prefix] of [
      ['STR(UUID())', /^urn:uuid:/],
      ['CONCAT("key-", STR(UUID()))', /^key-urn:uuid:/],
    ] as const) {
      const wrapped = text.replace('UUID()', expression);
      expect(await rows(wrapped)).toEqual([{ id: expect.stringMatching(prefix) }]);
      expect(await rows(wrapped.replace('OFFSET 1', 'OFFSET 0'))).toEqual([]);
    }
  });

  it('preserves a generated ID for each distinct subject before paging', async () => {
    const page = await rows(`SELECT ?kind ?id WHERE {
      { SELECT DISTINCT ?kind (UUID() AS ?id) WHERE { ?s <${KIND}> ?kind FILTER(?kind = <urn:kind:x>) }
        ORDER BY ?s LIMIT 2 }
      ?item <${SIZE}> ?n
    }`);
    expect(page).toEqual(Array(2).fill({ kind: 'urn:kind:x', id: expect.stringMatching(/^urn:uuid:/) }));
    expect(new Set(page.map(row => row.id)).size).toBe(2);

    expect(await rows(`SELECT ?kind ?id WHERE {
      { SELECT DISTINCT ?kind (UUID() AS ?id) WHERE { ?s <${KIND}> ?kind FILTER(?kind = <urn:kind:x>) }
        ORDER BY ?s OFFSET 1 LIMIT 1 }
      <urn:item:b> <${NOTE}> ?note
    }`)).toEqual([{ kind: 'urn:kind:x', id: expect.stringMatching(/^urn:uuid:/) }]);
  });

  it('preserves primary sort precedence over the replay tie-breaker', async () => {
    expect(await rows(`SELECT ?s WHERE {
      { SELECT ?s WHERE {
        { SELECT ?s WHERE { ?s <${SIZE}> ?n } ORDER BY DESC(?n) LIMIT 1 }
      } LIMIT 1 }
      ?s <${NAME}> ?name
    }`)).toEqual([{ s: 'urn:item:b' }]);
  });

  it('keeps only the graphs passing a volatile filter for a sibling join', async () => {
    const read = (eligible: string) => rows(`SELECT ?s WHERE {
      { SELECT ?s WHERE { ?s <${VIA}> ?v FILTER(?v = "${eligible}" && RAND() >= 0) } LIMIT 1 }
      ?s <${NOTE}> ?note
    }`, { contextGraphId: PROJECTED });
    expect(await read('published')).toEqual([]);
    expect(await read('shared')).toEqual([{ s: 'urn:both' }]);
    expect(await rows(`SELECT ?value WHERE {
      { SELECT ?s WHERE { ?s <${VIA}> ?v FILTER(RAND() >= 0) } LIMIT 1 }
      ?s <${VIA}> ?value
    } ORDER BY ?value`, { contextGraphId: PROJECTED })).toEqual([{ value: 'published' }, { value: 'shared' }]);
  });

  it('refuses a parent replay that would reroll the child page', async () => {
    const page = `SELECT ?s WHERE { { SELECT ?s WHERE {
      { SELECT ?s WHERE { ?s <${NAME}> ?o } ORDER BY RAND() LIMIT 1 }
    } LIMIT 1 } }`;
    await expect(rows(page)).rejects.toThrow(/volatile expression/);
  });
}

function outerForms({ query, rows, names }: ReturnType<typeof suiteQueries>) {
  it('deduplicates a sliced SELECT inside CONSTRUCT before counting the page', async () => {
    // e occurs in both layers. Its second copy must not displace f.
    const built = await query(`CONSTRUCT { ?s <urn:result> ?s } WHERE {
      { SELECT ?s WHERE {
        ?s <${NAME}> ?name FILTER (?s IN (<urn:item:e>, <urn:item:f>))
      } ORDER BY ?s LIMIT 2 }
    }`);
    expect(built.quads?.map(q => q.subject).sort()).toEqual(['urn:item:e', 'urn:item:f']);
  });

  it('constructs only the requested page over the two layers', async () => {
    const built = await query(`CONSTRUCT { ?s <urn:result> ?name } WHERE { ?s <${NAME}> ?name }
      ORDER BY ?name LIMIT 2 OFFSET 1`);
    expect(built.quads?.map(({ subject, predicate, object }) => [subject, predicate, object]).sort()).toEqual([
      ['urn:item:b', 'urn:result', '"b"'], ['urn:item:c', 'urn:result', '"c"'],
    ]);
  });

  it('covers a UNION and a nested page over both parts', async () => {
    expect(await names(`SELECT ?name WHERE {
        { VALUES ?name { "a" "c" "e" } ?s <${NAME}> ?name }
        UNION { VALUES ?name { "b" "d" "f" } ?s <${NAME}> ?name }
      }
      ORDER BY DESC(?name) LIMIT 2 OFFSET 1`)).toEqual(['e', 'd']);
    expect(await names(`SELECT ?name WHERE { { SELECT ?s ?name WHERE { ?s <${NAME}> ?name }
      ORDER BY ?name LIMIT 2 OFFSET 1 } }`).then(page => page.sort())).toEqual(['b', 'c']);
  });

  it.each([
    ['an anonymous blank node', `?s <${HAS}> [] OPTIONAL { ?s <${NOTE}> ?n }`, 3],
    ['a named blank node', `?s <${HAS}> _:b OPTIONAL { ?s <${NOTE}> ?n }`, 3],
    ['a property list', `?s <${VIA}> [ <${TO}> ?o ] OPTIONAL { ?s <${NOTE}> ?n }`, 3],
    ['a sequence path', `?s <${VIA}>/<${TO}> ?o OPTIONAL { ?s <${NOTE}> ?n }`, 3],
    ['an alternative path', `?s <${NAME}>|<${KIND}> ?o OPTIONAL { ?s <${NOTE}> ?n }`, null],
    ['a path inside OPTIONAL', `?s <${NAME}> ?name OPTIONAL { ?s <${VIA}>/<${TO}> ?o }`, 3],
    ['a collection', `?s <${LIST}> (?o) OPTIONAL { ?s <${NOTE}> ?n }`, 3],
    ['a UNION in one more pair of braces', `{ { ?s <${NAME}> ?o } UNION { ?s <${KIND}> ?o } }`, 2],
    ['a UNION beside a triple', `?s <${NAME}> ?name { { ?s <${NAME}> ?o } UNION { ?s <${KIND}> ?o } }`, 2],
    ['VALUES that repeat a row', `VALUES ?v { 1 1 } ?s <${NAME}> ?name`, 2],
    ['VALUES that repeat an IRI', `VALUES ?p { <${NAME}> p:name } ?s ?p ?o`, 2],
    ['VALUES that leave a row open', `VALUES ?p { UNDEF <${NAME}> } ?s ?p "same"`, 3],
    ['BIND of a random number', `?s <${HAS}> ?o BIND(RAND() AS ?r)`, 3],
    ['BIND of a new blank node', `?s <${HAS}> ?o BIND(BNODE() AS ?r)`, 3],
    ['EXISTS with a path', `?s <${HAS}> ?o FILTER EXISTS { ?s <${VIA}>/<${TO}> ?end }`, 3],
  ] as const)('counts every match of %s in one graph', async (_name, pattern, expected) => {
    const prefix = 'PREFIX p: <urn:p:>';
    // The stores differ on whether equal matches of an alternative path count once or twice, so there the store's own count is the measure.
    const alone = expected === null
      ? await store.query(`${prefix} SELECT (COUNT(*) AS ?n) WHERE { GRAPH <${uri(HIDDEN)}> { ${pattern} } }`)
      : undefined;
    const n = alone?.type === 'bindings' ? value(alone.bindings[0]?.n) : String(expected);
    const all = await rows(`${prefix} SELECT (COUNT(*) AS ?n) WHERE { ${pattern} }`, { contextGraphId: HIDDEN });
    const grouped = await rows(`${prefix} SELECT ?s (COUNT(*) AS ?n) WHERE { ${pattern} } GROUP BY ?s`, { contextGraphId: HIDDEN });
    expect({ all, grouped }).toEqual({ all: [{ n }], grouped: [{ s: 'urn:h', n }] });
  });
}

describe.each(endpoint ? ['Blazegraph'] : ['Oxigraph', 'Blazegraph query text'])('published and shared data together (%s)', (kind) => {
  const queries = suiteQueries(kind);
  const { query, rows, names } = queries;
  graphLocalJoins(queries);
  orderedPages(queries);
  generatedIdentifiers(queries);
  outerForms(queries);
  it('excludes matching subjects in an ordered flat MINUS', async () => {
    expect(await rows(`SELECT ?s WHERE { ?s <${NAME}> ?n MINUS { ?s <${KIND}> ?value } } ORDER BY ?s LIMIT 20`)).toEqual([]);
  });

  it('retains every left row for a flat MINUS with disjoint domains', async () => {
    const subjectRows = await rows(`SELECT ?s WHERE { ?s <${NAME}> ?n MINUS { ?other <${NAME}> ?value } } ORDER BY ?s LIMIT 20`, { contextGraphId: BUSY });
    expect(subjectRows).toHaveLength(13);
  });

  it('counts what is only shared, and equal numbers in both parts', async () => {
    expect(await rows('SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }', { contextGraphId: ONLY_SHARED })).toEqual([{ n: '15' }]);
    expect(await rows('SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }', { contextGraphId: EVEN })).toEqual([{ n: '6' }]);
    expect(await rows('SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }', { contextGraphId: ONLY_SHARED, includeSharedMemory: undefined, includeWorkspace: true }))
      .toEqual([{ n: '15' }]);
  });

  it.each([
    ['a flat pattern', `?s <${NAME}> ?name`],
    ['a pattern with OPTIONAL', `?s <${NAME}> ?name OPTIONAL { ?s <${KIND}> ?kind }`],
    ['a pattern with VALUES', `VALUES ?p { <${NAME}> } ?s ?p ?name`],
  ])('counts a match that both parts hold once, in %s', async (_name, pattern) => {
    expect(await rows(`SELECT (COUNT(*) AS ?n) WHERE { ${pattern} }`)).toEqual([{ n: '6' }]);
    expect(await rows(`SELECT * WHERE { ${pattern} }`)).toHaveLength(6);
  });

  it('adds up and compares over both parts', async () => {
    expect(await rows(`SELECT (SUM(?n) AS ?sum) (MIN(?n) AS ?min) (MAX(?n) AS ?max) WHERE { ?s <${SIZE}> ?n }`)).toEqual([{ sum: '11', min: '1', max: '10' }]);
  });

  it('gives each group once', async () => {
    expect(await rows(`SELECT ?kind (COUNT(?s) AS ?n) WHERE { ?s <${KIND}> ?kind } GROUP BY ?kind ORDER BY ?kind`))
      .toEqual([{ kind: 'urn:kind:x', n: '3' }, { kind: 'urn:kind:y', n: '2' }, { kind: 'urn:kind:z', n: '1' }]);
    expect(await rows(`SELECT ?kind WHERE { ?s <${KIND}> ?kind } GROUP BY ?kind HAVING(COUNT(?s) > 2)`)).toEqual([{ kind: 'urn:kind:x' }]);
  });

  it('sorts, limits and skips groups over both parts', async () => {
    const groups = `SELECT ?kind (COUNT(?s) AS ?n) WHERE { ?s <${KIND}> ?kind } GROUP BY ?kind ORDER BY DESC(?n)`;
    const kinds = async (sparql: string) => (await rows(sparql)).map(row => row.kind);
    expect(await kinds(`${groups} LIMIT 2`)).toEqual(['urn:kind:x', 'urn:kind:y']);
    expect(await kinds(`${groups} LIMIT 1 OFFSET 1`)).toEqual(['urn:kind:y']);
  });

  it('sorts and pages once across published and shared matches', async () => {
    const ordered = `SELECT ?name WHERE { ?s <${NAME}> ?name } ORDER BY ?name`;
    expect(await names(ordered)).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(await names(`${ordered} LIMIT 1`)).toEqual(['a']);
    expect(await names(`${ordered} LIMIT 2 OFFSET 1`)).toEqual(['b', 'c']);
    expect(await names(`${ordered} OFFSET 4`)).toEqual(['e', 'f']);
    expect(await rows(`SELECT ?s ?name WHERE { ?s <${NAME}> ?name } LIMIT 5`, { contextGraphId: BUSY })).toHaveLength(5);
    expect(await rows(`SELECT ?s ?name WHERE { { SELECT ?s ?name WHERE { ?s <${NAME}> ?name } LIMIT 5 } }`,
      { contextGraphId: BUSY })).toHaveLength(5);
    const all = await rows(`SELECT ?s ?name WHERE { { SELECT ?s ?name WHERE { ?s <${NAME}> ?name } LIMIT 13 } }`,
      { contextGraphId: BUSY });
    expect(all).toHaveLength(13);
    expect(all.map(row => row.s)).toContain('urn:busy:shared');
    expect(await rows(`SELECT ?s ?name WHERE { ?s <${NAME}> ?name } LIMIT 5`,
      { contextGraphId: BUSY, graphSuffix: '_shared_memory', includeSharedMemory: false }))
      .toEqual([{ s: 'urn:busy:shared', name: 'shared' }]);
  });

  it('deduplicates projected bindings before sorting and paging', async () => {
    const scope = { contextGraphId: PROJECTED };
    const plain = `?name WHERE { ?s <${NAME}> ?name }`;
    const unique = (await rows(`SELECT ${plain}`, scope)).map(row => row.name).sort();
    expect(unique).toEqual(['published', 'shared']);
    for (const select of ['SELECT', 'SELECT DISTINCT', 'SELECT REDUCED']) {
      const ordered = `${select} ${plain} ORDER BY ?name`;
      expect((await rows(ordered, scope)).map(row => row.name)).toEqual(unique);
      expect(await rows(`${ordered} LIMIT 1 OFFSET 1`, scope)).toEqual([{ name: 'shared' }]);
    }
  });

  it('counts a match that both parts hold twice where equal rows can be different matches', async () => {
    // Only e is held by both.
    expect(await rows(`SELECT (COUNT(*) AS ?n) WHERE { ?s <${KIND}> [] OPTIONAL { ?s <${NOTE}> ?note } }`)).toEqual([{ n: '7' }]);
  });

  it('counts in a nested SELECT over both parts', async () => {
    expect(await rows('SELECT ?n WHERE { { SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o } } }', { contextGraphId: EVEN })).toEqual([{ n: '6' }]);
    // The nested SELECT hides ?s, and each of its rows still counts.
    expect(await rows('SELECT (COUNT(*) AS ?n) WHERE { { SELECT ?p WHERE { ?s ?p ?o } } }', { contextGraphId: EVEN })).toEqual([{ n: '6' }]);
  });

  it('counts a match present in two layers once before the ASK offset', async () => {
    const ask = (offset: number) => rows(`ASK WHERE { ?s <${NAME}> ?name } OFFSET ${offset}`);
    expect(await ask(5)).toEqual([{ result: 'true' }]);
    expect(await ask(6)).toEqual([{ result: 'false' }]);
  });

  it('answers grouped ASK after filtering, then slicing the surviving groups', async () => {
    const ask = (min: number, skip = 0) => rows(`ASK WHERE { ?s <${KIND}> ?__dkgAsk }
      GROUP BY ?__dkgAsk HAVING(COUNT(?s) > ${min}) LIMIT 1 OFFSET ${skip}`);
    expect(await ask(2)).toEqual([{ result: 'true' }]);
    expect(await ask(3)).toEqual([{ result: 'false' }]);
    expect(await ask(2, 1)).toEqual([{ result: 'false' }]);
  });

  it('applies ASK offsets once across both layers', async () => {
    const ask = async (skip: number) => (await query(
      `ASK WHERE { ?s <${NAME}> ?name } OFFSET ${skip}`, { contextGraphId: BUSY },
    )).bindings;
    expect(await ask(12)).toEqual([{ result: 'true' }]);
    expect(await ask(13)).toEqual([{ result: 'false' }]);
    const empty = await query(`ASK { ?s <${NAME}> ?name } ORDER BY ?s LIMIT 0 # empty page`, { contextGraphId: BUSY });
    expect(empty.bindings).toEqual([{ result: 'false' }]);
  });

  it('answers ASK and CONSTRUCT with a count over both parts', async () => {
    const holds = async (count: number) => (await query(
      `ASK { { SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o } } FILTER(?n = ${count}) }`, { contextGraphId: EVEN })).bindings;
    expect(await holds(6)).toEqual([{ result: 'true' }]);
    expect(await holds(3)).toEqual([{ result: 'false' }]);
    const built = await query(`CONSTRUCT { ?s <urn:p:total> ?n } WHERE { { SELECT ?s (COUNT(*) AS ?n) WHERE { ?s ?p ?o } GROUP BY ?s } }`, { contextGraphId: EVEN });
    expect(built.quads).toHaveLength(6);
    expect(built.bindings).toEqual([]);
  });

  // Six items, one of them in both parts. Each has a name and a kind.
  const [NAMES, KINDS] = [`{ ?s <${NAME}> ?o }`, `{ ?s <${KIND}> ?o }`];
  it.each([
    ['two branches', `${NAMES} UNION ${KINDS}`, 12],
    ['more braces', `{ ${NAMES} UNION ${KINDS} }`, 12],
    ['two branches that match the same', `${NAMES} UNION ${NAMES}`, 12],
    ['three branches', `${NAMES} UNION ${KINDS} UNION ${NAMES}`, 18],
    ['a UNION in a branch', `${NAMES} UNION { ${KINDS} UNION ${NAMES} }`, 18],
    ['two UNIONs in a row', `${NAMES} UNION ${KINDS} { ?s <${NAME}> ?x } UNION { ?s <${NAME}> ?x }`, 24],
    ['a triple beside it', `?s <${NAME}> ?name . ${NAMES} UNION ${KINDS}`, 12],
    ['a UNION in OPTIONAL', `?s <${NAME}> ?name OPTIONAL { ${NAMES} UNION ${KINDS} }`, 12],
    ['a UNION in OPTIONAL that matches some', `?s <${NAME}> ?name OPTIONAL { { ?s <${KIND}> <urn:kind:x> } UNION { ?s <${KIND}> <urn:kind:x> } }`, 9],
    ['a UNION in MINUS', `?s <${NAME}> ?o MINUS { { ?s <${KIND}> <urn:kind:x> } UNION { ?s <${KIND}> <urn:kind:y> } }`, 1],
    ['a UNION in EXISTS', `?s <${NAME}> ?o FILTER EXISTS { { ?s <${KIND}> <urn:kind:x> } UNION { ?s <${KIND}> <urn:kind:y> } }`, 5],
    ['a UNION beside MINUS and EXISTS', `${NAMES} UNION ${KINDS} MINUS { ?s <${KIND}> <urn:kind:y> } FILTER EXISTS { ?s <${NAME}> ?any }`, 8],
    ['FILTER, BIND and OPTIONAL in the branches', `{ ?s <${NAME}> ?o FILTER(?o != "a") } UNION { ?s <${KIND}> ?o BIND(STR(?o) AS ?kind) OPTIONAL { ?s <${NOTE}> ?note } }`, 11],
    ['VALUES with different IRIs in a branch', `{ VALUES ?o { <urn:kind:x> <urn:kind:y> } ?s <${KIND}> ?o } UNION ${NAMES}`, 11],
    ['a branch that ends with a dot and a comment', `{ ?s <${NAME}> ?o . # names\n } UNION { ?s <${KIND}> ?o ; }`, 12],
    ['branches without variables', `{ <urn:item:e> <${NAME}> "e" } UNION { <urn:item:e> <${KIND}> <urn:kind:x> } UNION { <urn:item:e> <${NAME}> "a" }`, 2],
    // Where equal rows can be different matches, e counts for each part that holds it.
    ['a blank node in a branch', `{ ?s <${KIND}> [] } UNION ${NAMES}`, 14],
    ['a path in a branch', `{ ?s <${NAME}>|<${KIND}> ?o } UNION ${NAMES}`, 21],
    ['a nested SELECT in a branch', `{ SELECT ?s WHERE { ?s <${KIND}> ?o } } UNION ${NAMES}`, 14],
    ['VALUES with a number in a branch', `{ VALUES ?v { 1 } ?s <${KIND}> ?o } UNION ${NAMES}`, 14],
  ])('counts a UNION as if both parts were one set: %s', async (_name, pattern, expected) => {
    expect(await rows(`SELECT (COUNT(*) AS ?n) WHERE { ${pattern} }`)).toEqual([{ n: String(expected) }]);
  });

  it('groups a UNION as if both parts were one set', async () => {
    for (const pattern of [`${NAMES} UNION ${KINDS}`, `{ ${NAMES} UNION ${KINDS} }`]) {
      expect(await rows(`SELECT ?s (COUNT(*) AS ?n) WHERE { ${pattern} } GROUP BY ?s ORDER BY ?s`))
        .toEqual(['a', 'b', 'c', 'd', 'e', 'f'].map(name => ({ s: `urn:item:${name}`, n: '2' })));
      expect(await rows(`SELECT (COUNT(?o) AS ?n) (COUNT(DISTINCT ?o) AS ?d) WHERE { ${pattern} }`)).toEqual([{ n: '12', d: '9' }]);
    }
  });

  it('keeps the numbers of the branches out of COUNT(DISTINCT *)', async () => {
    const union = `${NAMES} UNION ${NAMES}`;
    const distinct = (pattern: string) => `SELECT (COUNT(DISTINCT *) AS ?n) WHERE { ${pattern} }`;
    // Whatever this store makes of the question for the one graph that matches.
    const alone = await store.query(distinct(`GRAPH <${uri(HIDDEN)}> { ${union} }`)).then(found => 'bindings' in found ? value(found.bindings[0]?.n) : '', () => 'error');
    expect(await rows(distinct(union), { contextGraphId: HIDDEN }).then(([row]) => row?.n, () => 'error')).toBe(alone);
  });

  it('matches a pattern inside one graph at a time, with and without a count', async () => {
    const chain = `?a <${NEXT}> ?b . ?b <${NOTE}> ?c`;
    expect(await rows(`SELECT ?a ?c WHERE { ${chain} }`)).toEqual([]);
    expect(await rows(`SELECT (COUNT(*) AS ?n) WHERE { ${chain} }`)).toEqual([{ n: '0' }]);
  });

  it('uses one read for global modifiers and keeps the ordinary two-read scope', async () => {
    const sent = vi.spyOn(store, 'query');
    const graphsRead = async (sparql: string) => {
      sent.mockClear();
      await query(sparql);
      const texts = sent.mock.calls.map(([text]) => text).filter(text => text.includes(NAME));
      return { reads: texts.length, graphs: [...new Set(texts.flatMap(text => [...text.matchAll(/FROM NAMED <([^>]+)>/g)].map(([, graph]) => graph)))].sort() };
    };
    try {
      const plain = await graphsRead(`SELECT ?name WHERE { ?s <${NAME}> ?name }`);
      expect(plain).toEqual({ reads: 2, graphs: [uri(ID), VM, `${SWM}/2`, `${SWM}/3`].sort() });
      expect((await graphsRead(`SELECT DISTINCT ?name WHERE { ?s <${NAME}> ?name }`)).reads).toBe(2);
      expect((await graphsRead(`SELECT ?name WHERE { ?s <${NAME}> ?name FILTER(?name != "LIMIT") }`)).reads).toBe(2);
      for (const suffix of ['ORDER BY ?name', 'LIMIT 5', 'OFFSET 1']) {
        expect(await graphsRead(`SELECT ?name WHERE { ?s <${NAME}> ?name } ${suffix}`)).toEqual({ reads: 1, graphs: plain.graphs });
      }
      expect(await graphsRead(`SELECT (COUNT(*) AS ?n) WHERE { ?s <${NAME}> ?name }`)).toEqual({ reads: 1, graphs: plain.graphs });
    } finally { sent.mockRestore(); }
  });
});

it('lists the graphs of both parts once in a table for Blazegraph, not in a branch for each', async () => {
  const query = (sparql: string) => new DKGQueryEngine(asBlazegraph(store)).query(sparql, { contextGraphId: ID, includeSharedMemory: true });
  const sent = vi.spyOn(store, 'query');
  try {
    await query(`SELECT (COUNT(*) AS ?n) WHERE { ?s <${NAME}> ?name }`);
    await query(`SELECT (COUNT(*) AS ?n) WHERE { ?s <${NAME}> ?name OPTIONAL { ?s <${KIND}> ?kind } }`);
    const [flat, optional] = sent.mock.calls.map(([text]) => text).filter(text => text.includes(NAME)).map(text => text.replace(/\s+/g, ' ')
      // The store lists its graphs in no fixed order.
      .replace(/(VALUES \?\w+ \{ )([^}]*)( \})/, (_all, open: string, list: string, close: string) => `${open}${list.split(' ').sort().join(' ')}${close}`));
    const table = `{ ${[uri(ID), VM, `${SWM}/2`, `${SWM}/3`].map(graph => `<${graph}>`).sort().join(' ')} }`;
    expect(flat).toContain(`{ SELECT DISTINCT ?s ?name WHERE { VALUES ?__dkgDedupGraph ${table} GRAPH ?__dkgDedupGraph { ?s <${NAME}> ?name } } }`);
    expect(optional).toContain(`{ SELECT DISTINCT ?s ?name ?kind WHERE { VALUES ?__dkgViewGraph ${table} GRAPH ?__dkgViewGraph { ?s <${NAME}> ?name OPTIONAL { ?s <${KIND}> ?kind } } } }`);
  } finally { sent.mockRestore(); }
});

it('numbers the branches of a UNION inside the table, and hides the numbers', async () => {
  const sent = vi.spyOn(store, 'query');
  try {
    await new DKGQueryEngine(asBlazegraph(store)).query(
      `SELECT (COUNT(*) AS ?n) WHERE { { ?s <${NAME}> ?o } UNION { ?s <${KIND}> ?__dkgBranch } }`, { contextGraphId: ID, includeSharedMemory: true });
    const text = sent.mock.calls.map(([query]) => query).find(query => query.includes(NAME))!.replace(/\s+/g, ' ');
    expect(text).toContain('{ SELECT ?s ?o ?__dkgBranch WHERE { { SELECT DISTINCT ?s ?o ?__dkgBranch ?__dkgBranch0 WHERE { VALUES');
    expect(text).toContain(`{ ?s <${NAME}> ?o BIND(1 AS ?__dkgBranch0) } UNION { ?s <${KIND}> ?__dkgBranch BIND(2 AS ?__dkgBranch0) }`);
  } finally { sent.mockRestore(); }
});
