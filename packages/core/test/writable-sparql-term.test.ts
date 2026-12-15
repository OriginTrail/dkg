import { expect, it } from 'vitest';
import { inspectWritableSparqlTerm, SparqlTermValidationError } from '../src/index.js';

it.each([
  ['<relative>', '<relative>', 'relative-iri', 'iri', 'object'],
  ['"42"^^integer', '"42"^^<integer>', 'relative-iri', 'literal', 'datatype'],
  ['"42"^^<integer>', '"42"^^<integer>', 'relative-iri', 'literal', 'datatype'],
  ['http://example.org/%zz', '<http://example.org/%zz>', 'rfc3987-iri', 'iri', 'object'],
  ['"v"^^<http://example.org/%zz>', '"v"^^<http://example.org/%zz>', 'rfc3987-iri', 'literal', 'datatype'],
])('classifies %s without applying a caller policy', (term, rendered, kind, termKind, position) => {
  expect(inspectWritableSparqlTerm(term, { position: 'object' })).toEqual({
    rendered, iriFailure: { kind, termKind, position },
  });
});

it('leaves successful rendering and grammar error messages unchanged', () => {
  expect(inspectWritableSparqlTerm('"42"^^urn:integer', { position: 'object' })).toEqual({
    rendered: '"42"^^<urn:integer>', iriFailure: null,
  });
  expect(inspectWritableSparqlTerm(String.raw`"\uD83D\uDE00"`, { position: 'object' }).iriFailure).toBeNull();
  // Grammar/position failure wins over the relative datatype classification.
  expect(() => inspectWritableSparqlTerm('"42"^^integer', { position: 'subject' }))
    .toThrow(new SparqlTermValidationError('SPARQL subject must be an IRI', 'literal'));
  expect(() => inspectWritableSparqlTerm('urn:has space', { position: 'graph' }))
    .toThrow('Unsafe or empty IRI value: urn:has space');
});
