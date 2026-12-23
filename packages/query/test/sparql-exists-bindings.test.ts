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
  it('declares logical variables in each group, including nested EXISTS, without values', () => {
    const scope = prepared(String.raw`SELECT * WHERE { ?s <urn:p> ?outside FILTER NOT EXISTS {
      ?s <urn:q> $inner FILTER($inner != ?out\u0073ide)
      FILTER EXISTS { ?s <urn:r> ?deep FILTER(?deep != $inner) }
    } }`);
    const fixed = preserveExistsBindings(scope);
    expect(fixed.source).toContain('VALUES (?inner ?outside) { (UNDEF UNDEF) }');
    expect(fixed.source).toContain('VALUES (?deep ?inner) { (UNDEF UNDEF) }');
    expect(fixed.queryVariables.map(variable => variable.logicalName).sort())
      .toEqual(scope.queryVariables.map(variable => variable.logicalName).sort());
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

  it.each(['empty', 'filter-bearing'])('processes 20,000 %s nested groups with linear assignment work', variant => {
    const depth = 20_000;
    const opening = variant === 'empty' ? '{' : '{ FILTER(?owner = 1)';
    const scope = prepared(`ASK WHERE { FILTER EXISTS { ${opening.repeat(depth)}${'}'.repeat(depth)} BIND(1 AS ?owner) } }`);
    // Count ownership-set visits instead of asserting wall time. Stop a
    // quadratic regression early rather than blocking the test runner.
    const iterate = Set.prototype[Symbol.iterator];
    let visits = 0;
    Set.prototype[Symbol.iterator] = function () {
      if (++visits > depth * 8) throw new Error('Assignment traversal exceeded its linear work budget');
      return iterate.call(this);
    };
    try {
      expect(preserveExistsBindings(scope)).toBe(scope);
    } finally {
      Set.prototype[Symbol.iterator] = iterate;
    }
  });

  it.each([
    '{ FILTER(!BOUND(?v)) } BIND(1 AS ?v)',
    'SELECT (1 AS ?v) WHERE { FILTER(!BOUND(?v)) }',
    'SELECT (1 AS ?v) WHERE { { FILTER(!BOUND(?v)) } }',
    '{ OPTIONAL { FILTER(!BOUND(?v)) } } BIND(1 AS ?v)',
  ])('preserves enclosing assignment ownership: %s', async inner => {
    const store = new OxigraphStore();
    const source = `ASK WHERE { FILTER EXISTS { ${inner} } }`;
    try {
      const expected = await store.query(source);
      expect(expected).toEqual({ type: 'boolean', value: true });
      expect(await store.query(materializePreparedSparql(preserveExistsBindings(prepared(source)).prepared)))
        .toEqual(expected);
    } finally { await store.close(); }
  });

  it.each([
    '{ SELECT * WHERE { VALUES ?seed { 1 } FILTER(!BOUND(?v)) } } BIND(1 AS ?v)',
    '{ SELECT DISTINCT * WHERE { VALUES ?seed { 1 } OPTIONAL { FILTER(!BOUND(?v)) } } } BIND(1 AS ?v)',
    'SELECT (1 AS ?v) WHERE { { SELECT REDUCED * WHERE { VALUES ?seed { 1 } FILTER(!BOUND(?v)) } } }',
  ])('does not export FILTER-only variables from a wildcard subquery: %s', async inner => {
    const store = new OxigraphStore();
    const source = `ASK WHERE { FILTER EXISTS { ${inner} } }`;
    try {
      const expected = { type: 'boolean', value: true };
      expect(await store.query(source)).toEqual(expected);
      const fixed = preserveExistsBindings(prepared(source));
      expect(await store.query(materializePreparedSparql(fixed.prepared))).toEqual(expected);
      expect(fixed.source).toBe(source);
    } finally { await store.close(); }
  });

  it('declares a GRAPH group last, so the group still begins with its triple pattern', () => {
    // Unscoped reads hide read-graph partitions first; that check refuses a GRAPH ?var group
    // that does not begin with a triple pattern, and the store receives this rewrite after it.
    const union = { defaultGraphIsGraphUnion: true } as const;
    const hidden = hideReadGraphPartitions(prepared(`SELECT ?x WHERE { GRAPH ?g { ?x <urn:val> ?v } FILTER NOT EXISTS {
      GRAPH ?h { <urn:s> <urn:p> ?o FILTER(?o = ?v) OPTIONAL { ?o <urn:q> ?w FILTER(?w != ?v) } } } }`), union);
    const fixed = preserveExistsBindings(hidden);
    expect(fixed.source).toContain('GRAPH ?h { <urn:s> <urn:p> ?o FILTER(?o = ?v) OPTIONAL { VALUES (?w ?v) { (UNDEF UNDEF) }');
    expect(fixed.source).toMatch(/FILTER\(\?w != \?v\) \}\s+VALUES \(\?o \?v\) \{ \(UNDEF UNDEF\) \}\s+\} FILTER\(!isIRI\(\?h\)/);
    expect(() => hideReadGraphPartitions(fixed, union)).not.toThrow();
    const constant = preserveExistsBindings(prepared(
      'ASK { ?x <urn:val> ?v FILTER EXISTS { GRAPH <urn:g> { <urn:s> <urn:p> ?o FILTER(?o = ?v) } } }')).source;
    expect(constant).toContain('GRAPH <urn:g> { <urn:s> <urn:p> ?o FILTER(?o = ?v)  VALUES (?o ?v) { (UNDEF UNDEF) } }');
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
  // GRAPH binds ?g for its whole group. Declared again in the inner group, ?g is unbound there.
  const query = 'ASK WHERE { FILTER EXISTS { GRAPH ?g { ?s ?p ?o { FILTER(?g = <urn:g>) } } } }';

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

  it('a SPARQL endpoint of an unknown engine gets the query as it is and keeps its answer', async () => {
    expect(await ask(endpoint => new SparqlHttpStore(endpoint))).toEqual({ bindings: [{ result: 'true' }], sent: [query] });
  });

  it('a store that says it is Blazegraph gets the rewritten query', async () => {
    const { sent } = await ask(endpoint => new BlazegraphStore(endpoint.queryEndpoint));
    expect(sent).toEqual([preserveExistsBindings(prepared(query)).source]);
    expect(sent[0]).toContain('{ VALUES (?g) { (UNDEF) }  FILTER(?g = <urn:g>) }');
  });
});
