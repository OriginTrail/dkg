import { describe, expect, it } from 'vitest';
import { SparqlTermValidationError } from '@origintrail-official/dkg-core';
import { createSparqlTermPolicy } from '../../storage/src/adapters/sparql-term-policy.js';
import { findMalformedQuadTerm } from '../src/validation.js';

// Fixed protocol expectations, checked through both consumers (not by using
// the shared validator as the expected-value oracle).
const CASES = [
  { term: 'urn:valid', positions: 'subject predicate object' },
  { term: '<urn:valid>', positions: 'subject predicate object' },
  { term: 'https://example.org/café/😀', positions: 'subject predicate object' },
  { term: '<relative>', positions: '' },
  { term: 'https://example.org/%zz', positions: '' },
  { term: 'urn:has space', positions: '' },
  { term: '_:valid', positions: 'subject object' },
  { term: '_:invalid!', positions: '' },
  { term: '"plain"', positions: 'object' },
  { term: '"hello"@en-GB', positions: 'object' },
  { term: '"hello"@en_GB', positions: '' },
  { term: '"42"^^<urn:datatype>', positions: 'object' },
  { term: '"42"^^urn:datatype', positions: 'object' },
  { term: '"42"^^<integer>', positions: '' },
  { term: '"42"^^integer', positions: '' },
  { term: '"42"^^<https://example.org/%zz>', positions: '' },
  { term: String.raw`"\uD83D\uDE00"`, positions: 'object' },
  { term: String.raw`"\uD83X"`, positions: '' },
] as const;

describe.each(['subject', 'predicate', 'object'] as const)('publisher/storage writable %s parity', position => {
  it.each(CASES)('$term', ({ term, positions }) => {
    const expected = positions.split(' ').includes(position);
    const quad = { graph: 'urn:g', subject: 'urn:s', predicate: 'urn:p', object: '"ok"', [position]: term };
    const publisher = findMalformedQuadTerm([quad]);
    expect(publisher === null).toBe(expected);
    if (!expected) expect(publisher?.message).toContain(`Invalid RDF ${position} in quad 0`);

    const renderer = createSparqlTermPolicy('reject').renderer({ adapter: 'oxigraph', operation: 'insert' }, () => {});
    const render = () => position === 'predicate'
      ? renderer.iri(term, position) : renderer.rdf(term, position, 'allow');
    if (expected) expect(render).not.toThrow();
    else expect(render).toThrow(SparqlTermValidationError);
  });
});

it('keeps the stricter root-entity context and storage graph-name rule', () => {
  expect(findMalformedQuadTerm([], ['<urn:root>'])).toBeNull();
  expect(findMalformedQuadTerm([], ['_:root'])).toEqual({
    message: 'Invalid root entity 0: must be an absolute IRI', kind: 'iri',
  });
  const renderer = createSparqlTermPolicy('reject').renderer({ adapter: 'oxigraph', operation: 'insert' }, () => {});
  expect(() => renderer.iri('<urn:graph>', 'graph')).toThrow(/invalid iri in SPARQL graph position/);
});
