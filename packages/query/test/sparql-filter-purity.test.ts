import { expect, it } from 'vitest';
import { prepareSparql, materializePreparedSparql } from '@origintrail-official/dkg-rdf-utils/sparql';
import { prepareGraphScope, rewriteGraphSet } from '../src/sparql-graph-scope.js';
import { analyzeDedupPattern } from '../src/sparql-dedup-pattern.js';
import { hasOnlyPureFilters } from '../src/sparql-filter-purity.js';

function scope(filter: string, pattern = '?s <urn:a> ?x . ?s <urn:b> ?y') {
  const prepared = prepareSparql(`PREFIX ext: <urn:extension:> SELECT ?s ?x ?y WHERE { ${pattern} ${filter} }`);
  if (prepared.status !== 'valid') throw new Error('Invalid test query');
  return prepareGraphScope(prepared);
}

it.each([
  ['COALESCE(STRSTARTS(STR(?s), "urn:e:"), false)', true],
  ['?s = <urn:e:0>', true],
  ['BOUND(?x) && (?y IN ("a", "b"))', true],
  ['REGEX(STR(?x), "RAND()")', true],
  ['IF(?x = "a", true, 1 / 0)', true],
  [String.raw`STRSTARTS(STR(?s), "RAND()") # UUID() stays a comment`, true],
  ['RAND() < 0.5', false],
  ['STRUUID() != ""', false],
  ['UUID() != <urn:x>', false],
  ['BNODE() = BNODE()', false],
  ['NOW() = NOW()', false],
  ['ext:predicate(?x)', false],
  ['<urn:extension:predicate>(?x)', false],
  ['COALESCE(ext:predicate(?x), true)', false],
  [String.raw`R\u0041ND() < 0.5`, false],
])('classifies FILTER(%s) conservatively', (expression, pure) => {
  const parsed = scope(`FILTER(\n${expression}\n)`);
  const plan = analyzeDedupPattern(parsed);
  expect(plan).not.toBeNull();
  expect(hasOnlyPureFilters(parsed, plan!.filters)).toBe(pure);
});

it.each(['oxigraph', 'blazegraph', null] as const)('places only entirely pure DISTINCT filters early on %s', engine => {
  const queries = [
    { filter: 'FILTER(COALESCE(STRSTARTS(STR(?s), "urn:e:"), false))', pure: true },
    { filter: 'FILTER(?x = "a") FILTER(RAND() < 0.5)', pure: false },
    { filter: 'FILTER(?x = "a") FILTER(ext:predicate(?y))', pure: false },
  ];
  for (const { filter, pure } of queries) {
    const result = rewriteGraphSet(scope(filter), ['urn:g:one', 'urn:g:two'], 'deduplicated-values-union', engine);
    if (result.kind !== 'ready') throw new Error(result.reason);
    const query = materializePreparedSparql(result.value.prepared);
    expect(query.includes('__dkgDedupFilter')).toBe(!(engine === 'blazegraph' && pure));
  }
  // Hidden path multiplicity still evaluates each filter on replayed rows.
  const result = rewriteGraphSet(scope('FILTER(?y = "a")', '?s <urn:a>/<urn:b> ?y'), ['urn:g:one', 'urn:g:two'], 'deduplicated-values-union', engine);
  if (result.kind !== 'ready') throw new Error(result.reason);
  expect(materializePreparedSparql(result.value.prepared)).toContain('__dkgDedupFilter');
});
