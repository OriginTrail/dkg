// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { prepareSparql, prepareSparqlQuery } from '@origintrail-official/dkg-rdf-utils/sparql';
import { inlineExistsThresholds } from '../src/sparql-exists-constants.js';

function prepare(pattern: string) {
  const prepared = prepareSparql(`SELECT ?min WHERE { ${pattern} }`);
  if (prepared.status !== 'valid') throw new Error('Bad fixture');
  return prepareSparqlQuery(prepared);
}

const inner = '?s <urn:v> ?v FILTER(?v>=?min)';
const exists = `FILTER NOT EXISTS { ${inner} }`;
const values = 'VALUES ?min { 3 }';

it.each([values, 'BIND(3 AS ?min)'].flatMap(source => [`${source} ${exists}`, `${exists} ${source}`]))(
  'preserves the projected value and original binding in %s', pattern => {
  const scope = prepare(pattern);
  expect(inlineExistsThresholds(scope).source).toBe(scope.source.replace('>=?min', '>= 3'));
});

it.each([
  'VALUES ?min { 1 3 }', 'VALUES ?min { UNDEF }', 'VALUES (?min ?n) { (1 2) }',
  'BIND(1+2 AS ?min)', 'BIND(?x AS ?min)', 'OPTIONAL { VALUES ?min { 3 } }',
  '{ VALUES ?min { 3 } } UNION { ?s ?p ?min }',
].map(source => `${source} ${exists}`).concat([
  `${values} OPTIONAL { ${exists} }`,
  `${values} FILTER EXISTS { ?s ?p ?min . ${inner} }`,
  `${values} FILTER EXISTS { MINUS { ${inner} } }`,
  `${values} FILTER EXISTS { { SELECT ?v WHERE { ${inner} } } }`,
  `${values} FILTER EXISTS { BIND(1 AS ?min) ${inner} }`,
]))('leaves ambiguous scope or value alone in %s', pattern => {
  const scope = prepare(pattern);
  expect(inlineExistsThresholds(scope)).toBe(scope);
});
