// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { materializePreparedSparql, prepareSparql, prepareSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import { BlazegraphStore, OxigraphStore, SparqlHttpStore, type TripleStore } from '@origintrail-official/dkg-storage';
import { startOxigraphSparqlEndpoint, type OxigraphSparqlEndpoint } from '../../storage/test/helpers/oxigraph-sparql-endpoint.js';
import { DKGQueryEngine } from '../src/dkg-query-engine.js';
import { preserveExistsBindings } from '../src/sparql-exists-bindings.js';
import { hideReadGraphPartitions } from '../src/unscoped-read-graph-scope.js';

function prepared(source: string) {
  const query = prepareSparql(source);
  if (query.status !== 'valid') throw new Error('Invalid fixture');
  return prepareSparqlQuery(query);
}

describe('correlated EXISTS binding declarations', () => {
  it('declares the logical variables each group reads from outside, including nested EXISTS, without values', () => {
    const scope = prepared(String.raw`SELECT * WHERE { ?s <urn:p> ?outside FILTER NOT EXISTS {
      ?s <urn:q> $inner FILTER($inner != ?out\u0073ide)
      FILTER EXISTS { ?s <urn:r> ?deep FILTER(?deep != $inner) }
    } }`);
    const fixed = preserveExistsBindings(scope);
    expect(fixed.source).toContain('VALUES (?outside) { (UNDEF) }');
    expect(fixed.source).toContain('VALUES (?inner) { (UNDEF) }');
    expect(fixed.queryVariables.map(variable => variable.logicalName).sort())
      .toEqual(scope.queryVariables.map(variable => variable.logicalName).sort());
  });

  const OUTER = '<urn:s> <urn:p> ?v', INNER = '{ ?a ?b ?c FILTER(?v > 0) }';
  it.each([
    `${OUTER} FILTER EXISTS { ${INNER} }`,
    `FILTER NOT EXISTS { ${INNER} } ${OUTER}`,
    `GRAPH ?v { ?s ?p ?o } FILTER EXISTS { ${INNER} }`,
    `GRAPH ?v { ?s ?p ?o FILTER EXISTS { ${INNER} } }`,
    `BIND(1 AS ?v) FILTER EXISTS { ${INNER} }`,
    `VALUES ?v { 1 } FILTER EXISTS { ${INNER} }`,
    `VALUES (?u ?v) { (1 2) } FILTER EXISTS { ${INNER} }`,
    `{ SELECT (?u AS ?v) WHERE { ?s ?p ?u } } FILTER EXISTS { ${INNER} }`,
    `OPTIONAL { ${OUTER} } FILTER EXISTS { ${INNER} }`,
    `{ SELECT ?v WHERE { OPTIONAL { ${OUTER} } FILTER EXISTS { ${INNER} } } ORDER BY ?v }`,
    `${OUTER} OPTIONAL { ?s ?p ?o FILTER EXISTS { ${INNER} } }`,
    `${OUTER} BIND(EXISTS { ${INNER} } AS ?h)`,
    `${OUTER} FILTER EXISTS { ?v ?p ?o FILTER EXISTS { ${INNER} } }`,
    `${OUTER} FILTER EXISTS { ?z <urn:p> ?v ${INNER} }`,
    `GRAPH <urn:g> { ${OUTER} } FILTER EXISTS { ?z <urn:p> ?v ${INNER} }`,
  ])('declares a name that is bound where the EXISTS is tested: %s', body => {
    expect(preserveExistsBindings(prepared(`ASK { ${body} }`)).source.match(/VALUES \([^)]*\) \{ \(UNDEF\) \}/g))
      .toEqual(['VALUES (?v) { (UNDEF) }']);
  });

  it.each([
    // Bound only inside the EXISTS, or around the group that tests it.
    `FILTER EXISTS { ${OUTER} ${INNER} }`,
    `{ SELECT ?s WHERE { ?s ?p ?o FILTER NOT EXISTS { GRAPH <urn:g> { ${OUTER} } ${INNER} } } }`,
    `FILTER EXISTS { GRAPH ?v { ?s ?p ?o ${INNER} } }`,
    `${OUTER} { ?s ?p ?o FILTER EXISTS { ${INNER} } }`,
    `${OUTER} OPTIONAL { { ?s ?p ?o FILTER EXISTS { ${INNER} } } }`,
    `${OUTER} MINUS { ?s ?p ?o FILTER EXISTS { ${INNER} } }`,
    // Only read there, bound in a sibling EXISTS or MINUS, or bound after the BIND.
    `?s ?p ?o FILTER(?v > 0) FILTER EXISTS { ${INNER} }`,
    `?s ?p ?o BIND(?v AS ?w) FILTER EXISTS { ${INNER} }`,
    `?s ?p ?o FILTER EXISTS { ${OUTER} } MINUS { ${OUTER} } FILTER EXISTS { ${INNER} }`,
    `?s ?p ?o BIND(EXISTS { ${INNER} } AS ?h) ${OUTER}`,
    // A solution can lack it, and the FILTER would read another group's value.
    `OPTIONAL { ${OUTER} } FILTER EXISTS { ?z <urn:p> ?v ${INNER} }`,
    `VALUES ?v { UNDEF } FILTER EXISTS { ?z <urn:p> ?v ${INNER} }`,
    `${OUTER} { OPTIONAL { ${OUTER} } FILTER EXISTS { ${INNER} } }`,
    `{ OPTIONAL { ${OUTER} } FILTER EXISTS { ${INNER} } } ${OUTER}`,
    // The group binds it itself, or keeps its names apart.
    `${OUTER} FILTER EXISTS { ?z <urn:p> ?v FILTER(?v > 0) }`,
    `${OUTER} FILTER EXISTS { ?a ?b ?c MINUS ${INNER} }`,
    `${OUTER} FILTER EXISTS { { SELECT ?a WHERE ${INNER} } }`,
    `${OUTER} FILTER EXISTS { ?v ?p ?o { SELECT ?z WHERE { ?z ?p ?o FILTER EXISTS { ?z <urn:p> ?v ${INNER} } } } }`,
  ])('leaves every other name as it is: %s', body => {
    const scope = prepared(`ASK { ${body} }`);
    expect(preserveExistsBindings(scope)).toBe(scope);
  });

  it.each([
    'SELECT ?s WHERE { ?s <urn:p> "FILTER EXISTS { ?fake }" } # EXISTS { ?comment }',
    'PREFIX EXISTS: <urn:> SELECT ?s WHERE { ?s EXISTS:p ?o }',
    'SELECT ?x WHERE { VALUES ?x { 1 } FILTER EXISTS { <urn:s> <urn:p> <urn:o> } }',
  ])('preserves identity when no EXISTS group declares a variable: %s', source => {
    const scope = prepared(source);
    expect(preserveExistsBindings(scope)).toBe(scope);
  });

  it('does not place VALUES before a direct SELECT', () => {
    const query = prepared('SELECT ?x WHERE { VALUES ?x { 1 } FILTER EXISTS { SELECT ?v WHERE { VALUES ?v { 1 } } } }');
    expect(preserveExistsBindings(query)).toBe(query);
  });

  it('declares correlated filter inputs without predeclaring local BIND targets', () => {
    const query = prepared('SELECT ?x WHERE { VALUES ?x { 1 } FILTER EXISTS { BIND(1 AS ?v) FILTER(?v = ?x) } }');
    const rewritten = preserveExistsBindings(query).source;
    expect(rewritten).toContain('VALUES (?x) { (UNDEF) }');
    expect(rewritten).not.toContain('VALUES (?v');
  });

  it.each([
    ['empty', '{', '}'],
    ['filter-bearing', '{ FILTER(?owner = 1)', '}'],
    ['EXISTS-bearing', '{ FILTER EXISTS { FILTER(?owner = 1)', '} }'],
  ])('processes 20,000 %s nested groups with linear work', (_kind, opening, closing) => {
    const depth = 20_000;
    const scope = prepared(`ASK WHERE { ?s ?p ?owner FILTER EXISTS { ${opening.repeat(depth)}${closing.repeat(depth)} BIND(1 AS ?owner) } }`);
    // Count walks over names instead of asserting wall time. Stop a
    // quadratic regression early rather than blocking the test runner.
    const [set, map] = [Set.prototype[Symbol.iterator], Map.prototype[Symbol.iterator]];
    let visits = 0;
    const visit = () => { if (++visits > depth * 8) throw new Error('Name traversal exceeded its linear work budget'); };
    Set.prototype[Symbol.iterator] = function () { visit(); return set.call(this); };
    Map.prototype[Symbol.iterator] = function () { visit(); return map.call(this); };
    try {
      expect(preserveExistsBindings(scope)).toBe(scope);
    } finally {
      Set.prototype[Symbol.iterator] = set;
      Map.prototype[Symbol.iterator] = map;
    }
  });

  it.each([
    '{ FILTER(!BOUND(?v)) } BIND(1 AS ?v)',
    'SELECT (1 AS ?v) WHERE { FILTER(!BOUND(?v)) }',
    'SELECT (1 AS ?v) WHERE { { FILTER(!BOUND(?v)) } }',
    '{ OPTIONAL { FILTER(!BOUND(?v)) } } BIND(1 AS ?v)',
  ])('preserves enclosing assignment ownership: %s', inner => {
    const scope = prepared(`ASK WHERE { ${OUTER} FILTER EXISTS { ${inner} } }`);
    expect(preserveExistsBindings(scope)).toBe(scope);
  });

  it.each([
    '{ SELECT * WHERE { VALUES ?seed { 1 } FILTER(!BOUND(?v)) } } BIND(1 AS ?v)',
    '{ SELECT DISTINCT * WHERE { VALUES ?seed { 1 } OPTIONAL { FILTER(!BOUND(?v)) } } } BIND(1 AS ?v)',
    'SELECT (1 AS ?v) WHERE { { SELECT REDUCED * WHERE { VALUES ?seed { 1 } FILTER(!BOUND(?v)) } } }',
  ])('does not export FILTER-only variables from a wildcard subquery: %s', inner => {
    const scope = prepared(`ASK WHERE { ${OUTER} FILTER EXISTS { ${inner} } }`);
    expect(preserveExistsBindings(scope)).toBe(scope);
  });

  it('declares a GRAPH group last, so the group still begins with its triple pattern', () => {
    // Unscoped reads hide read-graph partitions first; that check refuses a GRAPH ?var group
    // that does not begin with a triple pattern, and the store receives this rewrite after it.
    const union = { defaultGraphIsGraphUnion: true } as const;
    const hidden = hideReadGraphPartitions(prepared(`SELECT ?x WHERE { GRAPH ?g { ?x <urn:val> ?v } FILTER NOT EXISTS {
      GRAPH ?h { <urn:s> <urn:p> ?o FILTER(?o = ?v) OPTIONAL { ?o <urn:q> ?w FILTER(?w != ?v) } } } }`), union);
    const fixed = preserveExistsBindings(hidden);
    expect(fixed.source).toContain('GRAPH ?h { <urn:s> <urn:p> ?o FILTER(?o = ?v) OPTIONAL { VALUES (?v) { (UNDEF) }');
    expect(fixed.source).toMatch(/FILTER\(\?w != \?v\) \}\s+VALUES \(\?v\) \{ \(UNDEF\) \}\s+\} FILTER\(!isIRI\(\?h\)/);
    expect(() => hideReadGraphPartitions(fixed, union)).not.toThrow();
    const constant = preserveExistsBindings(prepared(
      'ASK { ?x <urn:val> ?v FILTER EXISTS { GRAPH <urn:g> { <urn:s> <urn:p> ?o FILTER(?o = ?v) } } }')).source;
    expect(constant).toContain('GRAPH <urn:g> { <urn:s> <urn:p> ?o FILTER(?o = ?v)  VALUES (?v) { (UNDEF) } }');
  });

  it('keeps GRAPH-group answers unchanged on the reference engine', async () => {
    const store = new OxigraphStore();
    await store.insert([
      { graph: 'urn:values', subject: 'urn:x1', predicate: 'urn:val', object: 'urn:o1' },
      { graph: 'urn:values', subject: 'urn:x2', predicate: 'urn:val', object: 'urn:o2' },
      { graph: 'urn:held', subject: 'urn:s', predicate: 'urn:p', object: 'urn:o1' },
    ]);
    try {
      for (const operator of ['EXISTS', 'NOT EXISTS']) {
        for (const body of [
          `GRAPH ?g { ?x <urn:val> ?v } FILTER ${operator} { GRAPH ?h { <urn:s> <urn:p> ?o FILTER(?o = ?v) } }`,
          `{ SELECT ?x ?v WHERE { GRAPH ?g { ?x <urn:val> ?v } FILTER ${operator} { GRAPH ?h { <urn:s> <urn:p> ?o FILTER(?o = ?v) } } } }`,
          `GRAPH ?g { ?x <urn:val> ?v } FILTER ${operator} { GRAPH ?h { <urn:s> <urn:p> ?o OPTIONAL { ?o ?q ?w FILTER(?w != ?v) } FILTER(?o = ?v) } }`,
        ]) {
          const source = `SELECT ?x WHERE { ${body} }`;
          const fixed = preserveExistsBindings(prepared(source));
          expect(fixed.source, body).not.toBe(source);
          const rows = async (sparql: string) => {
            const result = await store.query(sparql);
            return result.type === 'bindings' ? result.bindings.map(row => row.x).sort() : [];
          };
          const expected = await rows(source);
          expect(expected, body).toEqual(operator === 'EXISTS' ? ['urn:x1'] : ['urn:x2']);
          expect(await rows(materializePreparedSparql(fixed.prepared)), body).toEqual(expected);
        }
      }
    } finally { await store.close(); }
  });

  it('resumes correlation inside a nested EXISTS under SELECT *', () => {
    const query = prepared(`ASK WHERE { FILTER EXISTS {
      { SELECT * WHERE { VALUES ?seed { 1 } FILTER(!BOUND(?v)) FILTER EXISTS { FILTER(?seed = 1) } } }
      BIND(1 AS ?v)
    } }`);
    const fixed = preserveExistsBindings(query).source;
    expect(fixed).not.toContain('VALUES (?v)');
    expect(fixed).toContain('VALUES (?seed) { (UNDEF) }');
  });

  it('keeps solution bags, unbound variables and nested scope unchanged on the reference engine', async () => {
    const store = new OxigraphStore();
    const graph = 'urn:exists:reference';
    await store.insert([
      { graph, subject: 'urn:a', predicate: 'urn:p', object: 'urn:x' },
      { graph, subject: 'urn:b', predicate: 'urn:p', object: 'urn:x' },
      { graph, subject: 'urn:b', predicate: 'urn:p', object: 'urn:y' },
    ]);
    const exists = '?s <urn:p> ?other FILTER(?other != ?o)';
    try {
      for (const body of [
        ...['EXISTS', 'NOT EXISTS'].flatMap(operator => [
          `VALUES ?x { 1 } FILTER ${operator} { BIND(1 AS ?v) FILTER(?v = ?x) }`,
          `VALUES ?x { 1 } FILTER ${operator} { SELECT ?y WHERE { VALUES ?y { 1 } } }`,
          `VALUES ?x { 1 } FILTER ${operator} { SELECT ?y WHERE { VALUES ?y { 1 } FILTER EXISTS { BIND(1 AS ?v) FILTER(?v = ?y) } } }`,
          `VALUES ?x { 1 } FILTER ${operator} { { BIND(1 AS ?v) FILTER(?v = ?x) } FILTER(?v = ?x) }`,
        ]),
        `?s <urn:p> ?o FILTER EXISTS { ${exists} }`,
        `?s <urn:p> ?o FILTER NOT EXISTS { ${exists} }`,
        `?s <urn:p> ?o BIND(EXISTS { ${exists} } AS ?has)`,
        `?s <urn:p> ?o OPTIONAL { FILTER EXISTS { ${exists} } BIND(1 AS ?matched) }`,
        `?s <urn:p> ?o MINUS { ?s <urn:p> ?o FILTER EXISTS { ${exists} } }`,
        `?s <urn:p> ?o FILTER NOT EXISTS { ?s <urn:p> ?other FILTER(?other != ?unbound) }`,
        `{ SELECT ?s ?o WHERE { ?s <urn:p> ?o FILTER NOT EXISTS { ${exists} } } }`,
        `?s <urn:p> ?o FILTER EXISTS { ?s <urn:p> ?other FILTER NOT EXISTS { ?s <urn:p> ?nested FILTER(?nested != ?o) } }`,
      ]) {
        const source = `SELECT * FROM <${graph}> WHERE { ${body} }`;
        const expected = await store.query(source);
        const actual = await store.query(materializePreparedSparql(preserveExistsBindings(prepared(source)).prepared));
        const bag = (value: typeof expected) => value.type === 'bindings'
          ? value.bindings.map(row => JSON.stringify(Object.entries(row).sort())).sort() : value;
        expect(bag(actual), body).toEqual(bag(expected));
      }
    } finally { await store.close(); }
  });
});

describe('the stores whose queries get the declarations', () => {
  const query = 'ASK WHERE { GRAPH ?g { ?s ?p ?o FILTER EXISTS { ?s ?p ?o { FILTER(?g = <urn:g>) } } } }';

  async function ask(open: (endpoint: OxigraphSparqlEndpoint) => TripleStore) {
    const endpoint = await startOxigraphSparqlEndpoint();
    const store = open(endpoint);
    const sent = vi.spyOn(store, 'query');
    try {
      await store.insert([{ graph: 'urn:g', subject: 'urn:s', predicate: 'urn:p', object: '"1"' }]);
      const { bindings } = await new DKGQueryEngine(store).query(query);
      return { bindings, sent: sent.mock.calls.map(([sparql]) => sparql) };
    } finally { await store.close(); await endpoint.close(); }
  }

  it.each<[string, (endpoint: OxigraphSparqlEndpoint) => TripleStore]>([
    ['a SPARQL endpoint of an unknown engine', endpoint => new SparqlHttpStore(endpoint)],
    ['a store that says it is Oxigraph', () => new OxigraphStore()],
  ])('%s gets the query as it is', async (_store, open) => {
    expect(await ask(open)).toEqual({ bindings: [{ result: 'true' }], sent: [query] });
  });

  it('a store that says it is Blazegraph gets the rewritten query', async () => {
    const { sent } = await ask(endpoint => new BlazegraphStore(endpoint.queryEndpoint));
    expect(sent).toEqual([preserveExistsBindings(prepared(query)).source]);
    expect(sent[0]).toContain('{ VALUES (?g) { (UNDEF) }  FILTER(?g = <urn:g>) }');
  });
});
