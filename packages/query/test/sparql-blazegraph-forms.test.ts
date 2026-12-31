// SPDX-License-Identifier: Apache-2.0
import { prepareSparql } from '@origintrail-official/dkg-rdf-utils/sparql';
import { describe, expect, it } from 'vitest';
import { countRowsWithoutBindings, readEmptyGraphBlocks, renameMadeBlankNodes } from '../src/sparql-blazegraph-forms.js';
import { prepareGraphScope } from '../src/sparql-graph-scope.js';
import { writeOutConstructTemplate } from '../src/sparql-short-construct.js';

// What is sent for these forms. union-over-graphs.test.ts asks both stores for the answers.
function scope(source: string) {
  const prepared = prepareSparql(source);
  if (prepared.status !== 'valid') throw new Error('Expected valid test input');
  return prepareGraphScope(prepared);
}
const FIXED = '<urn:s> <urn:p> "one"';

describe('countRowsWithoutBindings', () => {
  const counted = (source: string) => countRowsWithoutBindings(scope(source)).source;

  it.each([
    ['a triple pattern with a variable', 'SELECT (COUNT(*) AS ?n) WHERE { ?s <urn:p> <urn:o> }'],
    ['a variable beside what may stay unbound', `SELECT (COUNT(*) AS ?n) WHERE { OPTIONAL { ${FIXED} } ?s ?p ?o }`],
    ['a graph variable', `SELECT (COUNT(*) AS ?n) WHERE { GRAPH ?g { ${FIXED} } }`],
    ['a variable in the pattern of a named graph', 'PREFIX g: <urn:g:> SELECT (COUNT(*) AS ?n) WHERE { GRAPH g:a { ?s ?p ?o } }'],
    ['a variable in a property list', 'SELECT (COUNT(*) AS ?n) WHERE { <urn:s> <urn:p> [ <urn:q> ?o ] }'],
    ['DISTINCT', `SELECT (COUNT(DISTINCT *) AS ?n) WHERE { ${FIXED} }`],
    ['the count of a variable', `SELECT (COUNT(?x) AS ?n) WHERE { ${FIXED} }`],
    ['a text and a comment', `SELECT ?x WHERE { <urn:s> <urn:p> "COUNT(*)" } # COUNT(*)\n`],
    ['a query without SELECT', `ASK { ${FIXED} }`],
  ])('keeps the text with %s', (_name, source) => {
    expect(counted(source)).toBe(source);
  });

  it.each([
    ['no variable', FIXED],
    ['no variable in a named graph', `GRAPH <urn:g> { ${FIXED} }`],
    ['variables in an OPTIONAL only', `${FIXED} OPTIONAL { <urn:s> <urn:q> ?o }`],
    ['a variable in a FILTER only', `${FIXED} FILTER(!BOUND(?x)) FILTER NOT EXISTS { ?s <urn:q> ?o }`],
    ['a list that may leave its variable unbound', `VALUES ?x { UNDEF } ${FIXED}`],
    ['a list with several variables', `VALUES (?x ?y) { (UNDEF UNDEF) } ${FIXED}`],
    ['an assignment that may fail', `${FIXED} BIND(1/0 AS ?x)`],
    ['alternatives', `{ ${FIXED} } UNION { ?s ?p ?o }`],
    ['a nested SELECT', `SELECT ?o WHERE { ${FIXED} OPTIONAL { <urn:s> <urn:q> ?o } }`],
    ['a nested SELECT in a named graph', `GRAPH <urn:g> { SELECT ?o WHERE { ${FIXED} OPTIONAL { <urn:s> <urn:q> ?o } } }`],
  ])('counts every row with %s', (_name, pattern) => {
    expect(counted(`SELECT (COUNT(*) AS ?n) WHERE { ${pattern} }`)).toBe(`SELECT (COUNT(1) AS ?n) WHERE { ${pattern} }`);
  });

  it('changes every count of a SELECT, and only of that one', () => {
    expect(counted(`SELECT (count( * ) + COUNT(*) AS ?n) { ${FIXED} } HAVING(COUNT(*) > 0) ORDER BY DESC(COUNT(*)) LIMIT 1`))
      .toBe(`SELECT (count( 1 ) + COUNT(1) AS ?n) { ${FIXED} } HAVING(COUNT(1) > 0) ORDER BY DESC(COUNT(1)) LIMIT 1`);
    expect(counted(`SELECT (COUNT(*) AS ?m) WHERE { ?s ?p ?n { SELECT (COUNT(*) AS ?n) WHERE { ${FIXED} } } } HAVING(COUNT(*) > 0)`))
      .toBe(`SELECT (COUNT(*) AS ?m) WHERE { ?s ?p ?n { SELECT (COUNT(1) AS ?n) WHERE { ${FIXED} } } } HAVING(COUNT(*) > 0)`);
    expect(counted(`SELECT (COUNT(*) AS ?m) WHERE { ${FIXED} { SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o } } }`))
      .toBe(`SELECT (COUNT(1) AS ?m) WHERE { ${FIXED} { SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o } } }`);
    expect(counted(`SELECT (EXISTS { ?s ?p ?o } AS ?e) (COUNT(*) AS ?n) WHERE { ${FIXED} }`))
      .toBe(`SELECT (EXISTS { ?s ?p ?o } AS ?e) (COUNT(1) AS ?n) WHERE { ${FIXED} }`);
  });
});

describe('readEmptyGraphBlocks', () => {
  const read = (source: string) => readEmptyGraphBlocks(scope(source)).source;
  const held = (graph: string, suffix = '') =>
    `FILTER EXISTS { GRAPH ${graph} { ?__dkgHeldSubject${suffix} ?__dkgHeldPredicate${suffix} ?__dkgHeldObject${suffix} } }`;

  it('asks for a triple in place of an empty block, and keeps the list', () => {
    expect(read('SELECT ?g WHERE { VALUES ?g { <urn:a> <urn:b> } GRAPH ?g {} }')).toBe(`SELECT ?g WHERE { VALUES ?g { <urn:a> <urn:b> } ${held('?g')} }`);
    expect(read('SELECT * WHERE { GRAPH ?g { # nothing\n } . GRAPH ?h {} GRAPH ?g { ?s ?p ?o } }'))
      .toBe(`SELECT * WHERE { ${held('?g')} . ${held('?h', '0')} GRAPH ?g { ?s ?p ?o } }`);
    expect(read('PREFIX g: <urn:g:> SELECT * WHERE { GRAPH g:a {} GRAPH <urn:g> {} }'))
      .toBe(`PREFIX g: <urn:g:> SELECT * WHERE { ${held('g:a')} ${held('<urn:g>', '0')} }`);
    // What stands between the block and the caller's own list has to know the names already.
    const later = 'BIND(?g AS ?copy) VALUES ?g { <urn:a> <urn:b> <urn:a> }';
    expect(read(`SELECT ?copy WHERE { GRAPH ?g {} ${later} }`)).toBe(`SELECT ?copy WHERE { VALUES ?g { <urn:a> <urn:b> } ${held('?g')} ${later} }`);
    // Two spellings of one graph count once.
    const spelled = 'BIND(?g AS ?copy) VALUES ?g { u:a <urn:a> u:b }';
    expect(read(`PREFIX u: <urn:> SELECT ?copy WHERE { GRAPH ?g {} ${spelled} }`))
      .toBe(`PREFIX u: <urn:> SELECT ?copy WHERE { VALUES ?g { <urn:a> <urn:b> } ${held('?g')} ${spelled} }`);
    expect(read(`SELECT * WHERE { GRAPH $g {} OPTIONAL { VALUES ?g { <urn:c> } } VALUES ?g { <urn:a> } }`))
      .toBe(`SELECT * WHERE { VALUES $g { <urn:a> } ${held('$g')} OPTIONAL { VALUES ?g { <urn:c> } } VALUES ?g { <urn:a> } }`);
    // A list in the SELECT line or in ORDER BY is another one.
    const other = '(EXISTS { VALUES ?g { <urn:a> } }';
    expect(read(`SELECT ${other} AS ?e) ?copy WHERE { GRAPH ?g {} ${later} }`))
      .toBe(`SELECT ${other} AS ?e) ?copy WHERE { VALUES ?g { <urn:a> <urn:b> } ${held('?g')} ${later} }`);
    expect(read(`SELECT ?g WHERE { GRAPH ?g {} } ORDER BY ${other})`)).toBe(`SELECT ?g WHERE { ${held('?g')} } ORDER BY ${other})`);
    // A FILTER EXISTS directly inside an EXISTS is false to Blazegraph wherever the EXISTS is a part of an expression.
    expect(read('ASK { GRAPH <urn:g> {} FILTER(1 = 2 || EXISTS { GRAPH <urn:h> {} }) }'))
      .toBe('ASK { GRAPH <urn:g> {} FILTER(1 = 2 || EXISTS { GRAPH <urn:h> { ?__dkgHeldSubject ?__dkgHeldPredicate ?__dkgHeldObject } }) }');
  });

  it('gives one row to a sub-select inside an EXISTS, however many triples the graph holds', () => {
    const block = 'GRAPH <urn:g> { ?__dkgHeldSubject ?__dkgHeldPredicate ?__dkgHeldObject }';
    const one = `{ SELECT (1 AS ?__dkgHeld) WHERE { ${block} } LIMIT 1 }`;
    const inside = (graph: string) => `{ SELECT (COUNT(*) AS ?n) WHERE { ${graph} } } FILTER(?n = 1)`;
    for (const whole of [(graph: string) => `ASK { FILTER EXISTS { ${inside(graph)} } }`, (graph: string) => `ASK { FILTER(1 = 2 || !EXISTS { ${inside(graph)} }) }`,
      (graph: string) => `ASK { FILTER EXISTS { SELECT ?n WHERE { { ${graph} } } OFFSET 1 } }`]) expect(read(whole('GRAPH <urn:g> {}'))).toBe(whole(one));
    // The nearest of the two around the block decides.
    const nearest = (graph: string) => `ASK { FILTER EXISTS { SELECT * WHERE { FILTER EXISTS { ${graph} } } } }`;
    expect(read(nearest('GRAPH <urn:g> {}'))).toBe(nearest(block));
    expect(read(`ASK { ${inside('GRAPH <urn:g> {}')} }`)).toBe(`ASK { ${inside(held('<urn:g>'))} }`);
  });

  it('names the graphs of a later list once, in front of the first block', () => {
    const later = 'GRAPH ?h {} VALUES ?g { <urn:a> <urn:b> }';
    expect(read(`SELECT * WHERE { GRAPH ?g {} GRAPH $g {} ${later} GRAPH ?g {} }`)).toBe(`SELECT * WHERE { VALUES ?g { <urn:a> <urn:b> } `
      + `${held('?g')} ${held('$g', '0')} ${later.replace('GRAPH ?h {}', held('?h', '1'))} ${held('?g', '2')} }`);
  });

  it('reads a query with thousands of blocks and counts in one pass', () => {
    const many = (text: string) => text.repeat(5_000);
    const started = performance.now();
    expect(read(`SELECT * WHERE { ${many('GRAPH ?g {} ')}VALUES ?g { ${many('<urn:a> ')}} }`).split('VALUES ?g')).toHaveLength(3);
    expect(read(`ASK { FILTER EXISTS { ${many('GRAPH <urn:g> {} ')}} }`).split('?__dkgHeldSubject')).toHaveLength(5_001);
    const counts = countRowsWithoutBindings(scope(`${many('SELECT (COUNT(*) AS ?n) WHERE { { ')}${FIXED}${many(' } }')}`)).source;
    expect(counts.split('COUNT(1)')).toHaveLength(5_001);
    // It takes half a second, and forty times as long when each block reads the whole query again.
    expect(performance.now() - started).toBeLessThan(10_000);
  });

  it('takes no name of the caller', () => {
    expect(read('SELECT ?__dkgHeldSubject WHERE { GRAPH ?__dkgHeldSubject {} }')).toBe(
      'SELECT ?__dkgHeldSubject WHERE { FILTER EXISTS { GRAPH ?__dkgHeldSubject { ?__dkgHeldSubject0 ?__dkgHeldPredicate ?__dkgHeldObject } } }');
  });

  it.each(['SELECT * WHERE { GRAPH ?g { ?s ?p ?o } }', 'SELECT * WHERE { GRAPH ?g {} BIND(?g AS ?copy) VALUES ?g { <urn:a> <urn:\\u0062> } }', 'ASK { GRAPH <urn:g> {} }', 'SELECT * WHERE { GRAPH ?g { {} } }', 'SELECT * WHERE { ?s ?p ?o }',
    'SELECT * WHERE { ?s ?p ?o FILTER(1 = 2 || EXISTS { GRAPH <urn:g> {} }) }'])('keeps %s', (source) => {
    expect(read(source)).toBe(source);
  });
});

describe('writeOutConstructTemplate', () => {
  const written = (source: string) => writeOutConstructTemplate(scope(source)).source;

  it.each([
    ['CONSTRUCT WHERE { ?s ?p ?o }', 'CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }'],
    ['PREFIX p: <urn:p:> construct where{ ?s p:a ?o; p:b "}" . } LIMIT 2', 'PREFIX p: <urn:p:> construct { ?s p:a ?o; p:b "}" . } where{ ?s p:a ?o; p:b "}" . } LIMIT 2'],
    ['CONSTRUCT WHERE { ?s ?p ?o # all }\n}', 'CONSTRUCT { ?s ?p ?o # all }\n} WHERE { ?s ?p ?o # all }\n}'],
    ['CONSTRUCT WHERE { ?s <urn:p> _:b . _:b <urn:q> [] }',
      'CONSTRUCT { ?s <urn:p> _:__dkgBranch0 . _:__dkgBranch0 <urn:q> [] } WHERE { ?s <urn:p> _:b . _:b <urn:q> [] }'],
    ['CONSTRUCT WHERE {}', 'CONSTRUCT {} WHERE {}'],
  ])('writes the template of %s', (source, long) => {
    expect(written(source)).toBe(long);
  });

  it.each(['CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }', 'CONSTRUCT {} WHERE { ?s ?p ?o }', 'SELECT * WHERE { ?s ?p ?o }', 'ASK WHERE { ?s ?p ?o }'])('keeps %s', (source) => {
    expect(written(source)).toBe(source);
  });
});

it('renames the nodes that an answer made, and nothing else', () => {
  const quad = (subject: string, object: string) => ({ subject, predicate: 'urn:p', object, graph: '' });
  expect(renameMadeBlankNodes({ type: 'quads', quads: [quad('_:b0', '_:b12'), quad('_:t92', '"_:b0"'), quad('urn:b0', '_:b0')] }))
    .toEqual({ type: 'quads', quads: [quad('_:c0', '_:c12'), quad('_:t92', '"_:b0"'), quad('urn:b0', '_:c0')] });
  const rows = { type: 'bindings', bindings: [{ s: '_:b0' }] } as const;
  expect(renameMadeBlankNodes({ ...rows, bindings: [...rows.bindings] })).toEqual(rows);
});
