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

  // The issue's shape: which tasks use only what their section allows?
  const TASK = '?task <urn:in> ?section', USES = '?task <urn:uses> ?x', ALLOWS = '?section <urn:allows> ?x';
  const NESTED = `FILTER NOT EXISTS { ${ALLOWS} }`, DECLARED = 'VALUES (?section) { (UNDEF) }';
  const declare = (source: string) => preserveExistsBindings(prepared(source)).source.replace(/\s+/g, ' ');

  it.each([
    [`${TASK} FILTER NOT EXISTS { ${USES} ${NESTED} }`,
      `${TASK} FILTER NOT EXISTS { ${DECLARED} ${USES} ${NESTED} }`],
    [`{ SELECT ?task WHERE { ${TASK} FILTER NOT EXISTS { ${NESTED} ${USES} } } }`,
      `{ SELECT ?task WHERE { ${TASK} FILTER NOT EXISTS { ${DECLARED} ${NESTED} ${USES} } } }`],
    [`${TASK} BIND(EXISTS { ${USES} BIND(EXISTS { ${ALLOWS} } AS ?in) FILTER(!?in) } AS ?out)`,
      `${TASK} BIND(EXISTS { ${DECLARED} ${USES} BIND(EXISTS { ${ALLOWS} } AS ?in) FILTER(!?in) } AS ?out)`],
    // A comparison at the innermost level needs a declaration there too.
    [`${TASK} FILTER EXISTS { ${USES} FILTER EXISTS { ?x <urn:of> ?y FILTER(?y != ?section) } }`,
      `${TASK} FILTER EXISTS { ${DECLARED} ${USES} FILTER EXISTS { ${DECLARED} ?x <urn:of> ?y FILTER(?y != ?section) } }`],
    // Every level in between hands the variable on.
    [`${TASK} FILTER EXISTS { ${USES} FILTER EXISTS { ?x <urn:of> ?y FILTER EXISTS { ?y <urn:of> ?z ${NESTED} } } }`,
      `${TASK} FILTER EXISTS { ${DECLARED} ${USES} FILTER EXISTS { ${DECLARED} ?x <urn:of> ?y`
        + ` FILTER EXISTS { VALUES (?section ?x) { (UNDEF UNDEF) } ?y <urn:of> ?z ${NESTED} } } }`],
    [`${TASK} FILTER EXISTS { ${USES} FILTER EXISTS { ?x <urn:of> ?section FILTER EXISTS { ?section <urn:of> ?y } } }`,
      `${TASK} FILTER EXISTS { ${DECLARED} ${USES} FILTER EXISTS { ?x <urn:of> ?section FILTER EXISTS { ?section <urn:of> ?y } } }`],
    // Only the group that holds the nested EXISTS declares it, a GRAPH group as its last pattern.
    [`${TASK} FILTER EXISTS { { ?task <urn:off> ?x } UNION { ${USES} ${NESTED} } }`,
      `${TASK} FILTER EXISTS { { ?task <urn:off> ?x } UNION { ${DECLARED} ${USES} ${NESTED} } }`],
    [`${TASK} FILTER EXISTS { { ${TASK} } UNION { ${USES} ${NESTED} } }`,
      `${TASK} FILTER EXISTS { { ${TASK} } UNION { ${DECLARED} ${USES} ${NESTED} } }`],
    [`${USES} FILTER EXISTS { ${USES} { ${TASK} } FILTER EXISTS { ?x <urn:of> ?y ${NESTED} } }`,
      `${USES} FILTER EXISTS { ${USES} { ${TASK} } FILTER EXISTS { ${DECLARED} ?x <urn:of> ?y ${NESTED} } }`],
    [`GRAPH ?g { ${TASK} } FILTER EXISTS { GRAPH ?h { ${USES} FILTER NOT EXISTS { GRAPH ?g { ${ALLOWS} } } } }`,
      `GRAPH ?g { ${TASK} } FILTER EXISTS { GRAPH ?h { ${USES} FILTER NOT EXISTS { GRAPH ?g { ${ALLOWS} } }`
        + ' VALUES (?g ?section) { (UNDEF UNDEF) } } }'],
  ])('declares in an EXISTS what a nested EXISTS needs from outside: %s', (body, expected) => {
    expect(declare(`ASK { ${body} }`)).toBe(`ASK { ${expected} }`);
  });

  it.each([
    // The middle EXISTS binds the variable, or the nested one does not ask for the outer value.
    `${TASK} FILTER NOT EXISTS { ?task <urn:in> ?section ; <urn:uses> ?x ${NESTED} }`,
    `${TASK} FILTER NOT EXISTS { ${USES} OPTIONAL { ?x <urn:for> ?section } ${NESTED} }`,
    `${TASK} FILTER NOT EXISTS { ${USES} BIND(<urn:s1> AS ?section) ${NESTED} }`,
    `${TASK} FILTER NOT EXISTS { ${USES} { ${USES} ${NESTED} } BIND(<urn:s1> AS ?section) }`,
    `${TASK} FILTER NOT EXISTS { ${USES} FILTER NOT EXISTS { BIND(<urn:s1> AS ?section) } }`,
    `${TASK} FILTER NOT EXISTS { ${USES} FILTER NOT EXISTS { { SELECT ?x WHERE { ${ALLOWS} } } } }`,
    `${TASK} FILTER NOT EXISTS { ${USES} FILTER NOT EXISTS { SELECT ?x WHERE { ${ALLOWS} } } }`,
    `${TASK} FILTER NOT EXISTS { ${USES} FILTER NOT EXISTS { ?x <urn:of> ?y MINUS { ${ALLOWS} } } }`,
    `${TASK} FILTER NOT EXISTS { ${USES} FILTER NOT EXISTS { ?x <urn:of> ?y OPTIONAL { ${ALLOWS} } } }`,
    // The group that holds the nested EXISTS keeps its names apart, or is an OPTIONAL.
    `${TASK} FILTER NOT EXISTS { ${USES} MINUS { ${USES} ${NESTED} } }`,
    `${TASK} FILTER NOT EXISTS { { SELECT ?x WHERE { ${USES} ${NESTED} } } }`,
    `${TASK} FILTER NOT EXISTS { SELECT ?x WHERE { ${USES} ${NESTED} } }`,
    `${TASK} FILTER NOT EXISTS { ${USES} OPTIONAL { ?x <urn:of> ?y ${NESTED} } }`,
    `${TASK} FILTER NOT EXISTS { ${USES} OPTIONAL { { ?x <urn:of> ?y ${NESTED} } } }`,
    // Not bound around the middle EXISTS, or not in every solution.
    `${USES} FILTER NOT EXISTS { ${USES} ${NESTED} }`,
    `${TASK} { ${USES} FILTER NOT EXISTS { ${USES} ${NESTED} } }`,
    `${TASK} MINUS { ${USES} FILTER NOT EXISTS { ${USES} ${NESTED} } }`,
    `${USES} FILTER NOT EXISTS { ${TASK} } FILTER NOT EXISTS { ${USES} ${NESTED} }`,
    `${USES} OPTIONAL { ${TASK} } FILTER NOT EXISTS { ${USES} ${NESTED} }`,
    `${USES} OPTIONAL { ${TASK} } FILTER EXISTS { ${USES} FILTER EXISTS { ?x <urn:of> ?y FILTER(?y != ?section) } }`,
  ])('hands nothing on to a nested EXISTS: %s', body => {
    const scope = prepared(`ASK { ${body} }`);
    expect(preserveExistsBindings(scope)).toBe(scope);
  });

  const VERSION = '?doc <urn:version> ?v', GONE = '?doc <urn:withdrawn> ?w', SAME = 'BIND(?v AS ?n) FILTER(?w = ?n)';
  const V = 'VALUES (?v) { (UNDEF) }';
  it.each([
    [`${VERSION} FILTER EXISTS { ${GONE} ${SAME} }`, `${VERSION} FILTER EXISTS { ${V} ${GONE} ${SAME} }`],
    [`{ SELECT ?doc WHERE { ${VERSION} FILTER NOT EXISTS { { ${GONE} BIND(?v + 1 AS ?n) } FILTER(?w = ?n) } } }`,
      `{ SELECT ?doc WHERE { ${VERSION} FILTER NOT EXISTS { { ${V} ${GONE} BIND(?v + 1 AS ?n) } FILTER(?w = ?n) } } }`],
    [`${VERSION} FILTER EXISTS { ${GONE} ${SAME} FILTER(?v > 1) }`, `${VERSION} FILTER EXISTS { ${V} ${GONE} ${SAME} FILTER(?v > 1) }`],
    [`${VERSION} FILTER EXISTS { ?doc <urn:next> ?next FILTER EXISTS { ${GONE} ${SAME} } }`,
      `${VERSION} FILTER EXISTS { ${V} ?doc <urn:next> ?next FILTER EXISTS { ${V} ${GONE} ${SAME} } }`],
  ])('declares what a BIND inside an EXISTS reads from outside: %s', (body, expected) => {
    expect(declare(`ASK { ${body} }`)).toBe(`ASK { ${expected} }`);
  });

  it.each([
    `${VERSION} FILTER EXISTS { ${GONE} ; <urn:version> ?v ${SAME} }`,
    `${VERSION} FILTER EXISTS { ${SAME} ${GONE} ; <urn:version> ?v }`,
    `${VERSION} FILTER EXISTS { ${GONE} BIND(1 AS ?v) ${SAME} }`,
    `${VERSION} FILTER EXISTS { ${GONE} OPTIONAL { ${SAME} } }`,
    `${VERSION} FILTER EXISTS { ${GONE} MINUS { ${GONE} ${SAME} } }`,
    `${VERSION} FILTER EXISTS { ${GONE} { SELECT ?w WHERE { ${GONE} ${SAME} } } }`,
    `${VERSION} FILTER EXISTS { SELECT ?w WHERE { ${GONE} ${SAME} } }`,
    `${GONE} FILTER EXISTS { ${GONE} ${SAME} }`,
    `${GONE} OPTIONAL { ${VERSION} } FILTER EXISTS { ${GONE} ${SAME} }`,
    `${GONE} BIND(1 AS ?v) FILTER EXISTS { ${GONE} ${SAME} }`,
    `${VERSION} ${SAME}`,
  ])('leaves the inputs of every other BIND as they are: %s', body => {
    const scope = prepared(`ASK { ${body} }`);
    expect(preserveExistsBindings(scope)).toBe(scope);
  });

  it('keeps the answers of nested EXISTS unchanged on the reference engine', async () => {
    const store = new OxigraphStore();
    const graph = 'urn:nested';
    const facts = (lines: string) => lines.trim().split(/\s*;\s*/).map(line => {
      const [subject, predicate, object] = line.split(' ').map(term => `urn:${term}`);
      return { graph, subject, predicate, object };
    });
    // t2 uses what only the other section allows, t3 what none does, t4 nothing, t5 has no section, t6 has both.
    await store.insert(facts(`
      t1 in s1; t2 in s1; t3 in s2; t4 in s2; t6 in s1; t6 in s2; s1 allows x1; s2 allows x2; s2 allows x1;
      t1 uses x1; t2 uses x1; t2 uses x2; t3 uses x3; t5 uses x2; t6 uses x2; t6 off x1; x1 of s1; x2 of s1; x2 of s2; s1 of s2`));
    const rows = async (source: string) => {
      const result = await store.query(source);
      return result.type === 'bindings' ? result.bindings.map(row => JSON.stringify(Object.entries(row).sort())).sort() : [];
    };
    try {
      const compared = '?x <urn:of> ?y FILTER(?y != ?section)';
      const sizes = new Set<number>();
      for (const outer of ['EXISTS', 'NOT EXISTS']) for (const inner of ['EXISTS', 'NOT EXISTS']) for (const middle of [
        `${USES} FILTER ${inner} { ${ALLOWS} }`,
        `${USES} FILTER ${inner} { ${compared} }`,
        `${USES} BIND(${inner} { ${ALLOWS} } AS ?in) FILTER(?in)`,
        `${USES} FILTER ${inner} { { ${ALLOWS} } UNION { ?task <urn:off> ?x } }`,
        `${USES} FILTER ${inner} { ${ALLOWS} MINUS { ?x <urn:of> ?section } }`,
        `${USES} FILTER ${inner} { ${ALLOWS} { SELECT ?x WHERE { ?x <urn:of> ?section } } }`,
        `${USES} FILTER ${inner} { ?section <urn:allows> [ <urn:of> ?section ] }`,
        `[] <urn:uses> ?x FILTER ${inner} { ${ALLOWS} } ?task <urn:uses> ?x`,
        `{ ?task <urn:off> ?x } UNION { ${USES} FILTER ${inner} { ${ALLOWS} } }`,
        `{ ${TASK} } UNION { ${USES} FILTER ${inner} { ${ALLOWS} } }`,
        `${USES} { ?x <urn:of> ?y FILTER ${inner} { ${ALLOWS} } } OPTIONAL { ?x <urn:of> ?section } MINUS { ?task <urn:off> ?x }`,
        `${USES} FILTER EXISTS { ?x <urn:of> ?y FILTER ${inner} { ${ALLOWS} } }`,
        `GRAPH ?h { ${USES} FILTER ${inner} { ${ALLOWS} } }`,
        `${USES} FILTER ${inner} { ?x <urn:of> ?y BIND(?section AS ?n) FILTER(?y = ?n) }`,
        `${USES} { ?x <urn:of> ?y BIND(STR(?section) AS ?n) } FILTER(STR(?y) = ?n) FILTER ${inner} { ${ALLOWS} }`,
      ]) for (const body of [
        `${TASK} FILTER ${outer} { ${middle} }`,
        `{ SELECT ?task ?section WHERE { ${TASK} FILTER ${outer} { ${middle} } } }`,
      ]) {
        const source = `SELECT * FROM <${graph}> FROM NAMED <${graph}> WHERE { ${body} }`;
        const fixed = preserveExistsBindings(prepared(source));
        expect(fixed.source, body).toContain('VALUES (?section');
        const expected = await rows(source);
        expect(await rows(materializePreparedSparql(fixed.prepared)), body).toEqual(expected);
        sizes.add(expected.length);
      }
      // The fixture tells the shapes apart: from no task at all to every task.
      expect([...sizes].sort()).toEqual([0, 1, 2, 3, 4, 5, 6]);
    } finally { await store.close(); }
  });

  it('hands names on through many levels without a much longer query', () => {
    const levels = 1_000, names = Array.from({ length: 1_000 }, (_, index) => `?v${index}`);
    const nest = (count: number, inner: string) => `${'FILTER EXISTS { ?s ?p ?o '.repeat(count)}${inner}${'}'.repeat(count)}`;
    const body = (count: number, used: string[]) =>
      `ASK { ?s <urn:p> ${used.join(', ')} ${nest(count, `FILTER EXISTS { ?s <urn:q> ${used.join(', ')} }`)} }`;
    expect(preserveExistsBindings(prepared(body(4, names.slice(0, 10)))).source.match(/UNDEF/g)).toHaveLength(40);
    const source = body(levels, names);
    expect(preserveExistsBindings(prepared(source)).source.length).toBeLessThan(source.length * 5);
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
