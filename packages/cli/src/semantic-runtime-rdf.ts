import { Parser } from 'n3';
import { canonicalizeExactStoreDateTime, canonicalizeObjectTermForHash, sparqlIri } from '@origintrail-official/dkg-core';
type Triple = { subject: string; predicate: string; object: string };
const XSD = 'http://www.w3.org/2001/XMLSchema#';
/** A fraction of a second with something behind the third digit. */
const FINER_THAN_MILLISECONDS = /\.\d{3}\d*[1-9]/;

/** One key for every way in which a store may write this triple. Only for comparing, never kept. */
export function exactStoredTripleKey(q: Triple): string {
  const [parsed] = new Parser({ format: 'N-Triples' }).parse(
    `${sparqlIri(q.subject)} ${sparqlIri(q.predicate)} ${q.object.startsWith('"') ? q.object : sparqlIri(q.object)} .`);
  const term = parsed.object;
  const key = (object: string) => JSON.stringify([parsed.subject.value, parsed.predicate.value, term.termType, object]);
  if (term.termType !== 'Literal') return key(term.value);
  const as = (value: string) => key(`${JSON.stringify(value)}^^${term.datatype.value}`);
  // Journals retain typed timestamp spellings, while stores can trim zeroes or
  // spell the same timezone differently. Compare exact values on BOTH sides so
  // old journals recover without rewriting them or reissuing guest effects.
  // The hash canonicalizer truncates submilliseconds and is unsafe here.
  if (term.datatype.value === `${XSD}dateTime`) return as(canonicalizeExactStoreDateTime(term.value) ?? term.value);
  if (term.datatype.value === `${XSD}time` && FINER_THAN_MILLISECONDS.test(term.value)) return as(term.value);
  // Everything else in the form that the asset's seal is computed from: stores write `1.50` as `1.5` and `01` as `1`.
  return key(canonicalizeObjectTermForHash(q.object));
}
