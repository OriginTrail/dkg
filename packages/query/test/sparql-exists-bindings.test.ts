// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { materializePreparedSparql, prepareSparql, prepareSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { preserveExistsBindings } from '../src/sparql-exists-bindings.js';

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
