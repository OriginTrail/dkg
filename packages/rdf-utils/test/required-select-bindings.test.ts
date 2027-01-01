// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { requiredSelectBindings } from '../src/sparql.js';

it.each([
  ['SELECT * WHERE { GRAPH ?g { ?s <urn:p> ?o } }', ['g', 's', 'o']],
  ['SELECT ?s (1 / 0 AS ?v) WHERE { ?s <urn:p> ?o }', ['s']],
  ['SELECT ?s WHERE { ?s ?p ?o }', ['s']],
  ['SELECT * WHERE { OPTIONAL { ?s ?p ?o } }', []],
  ['ASK { ?s <urn:p> ?o }', []],
] as const)('only requires simple projected bindings in %s', (query, names) => {
  expect(requiredSelectBindings(query)).toEqual(new Set(names));
});
