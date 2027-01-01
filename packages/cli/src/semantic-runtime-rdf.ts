import { Parser } from 'n3';
import { canonicalizeExactStoreDateTime, sparqlIri } from '@origintrail-official/dkg-core';
type Triple = { subject: string; predicate: string; object: string };
export function exactStoredTripleKey(q: Triple): string {
  const [parsed] = new Parser({ format: 'N-Triples' }).parse(
    `${sparqlIri(q.subject)} ${sparqlIri(q.predicate)} ${q.object.startsWith('"') ? q.object : sparqlIri(q.object)} .`);
  const term = parsed.object;
  // Journals retain typed timestamp spellings, while stores can trim zeroes or
  // spell the same timezone differently. Compare exact values on BOTH sides so
  // old journals recover without rewriting them or reissuing guest effects.
  // The hash canonicalizer truncates submilliseconds and is unsafe here.
  let value = term.value;
  if (term.termType === 'Literal') {
    const xsd = 'http://www.w3.org/2001/XMLSchema#';
    if (term.datatype.value === xsd + 'dateTime' || term.datatype.value === xsd + 'dateTimeStamp') {
      value = canonicalizeExactStoreDateTime(value) ?? value;
    } else if (term.datatype.value === xsd + 'time' && /(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
      // Normalize the offset exactly, discarding the anchor date on UTC rollover.
      const utc = canonicalizeExactStoreDateTime('2000-01-02T' + value);
      if (utc) value = utc.slice(utc.indexOf('T') + 1);
    }
  }
  return JSON.stringify([parsed.subject.value, parsed.predicate.value, term.termType, value,
    term.termType === 'Literal' ? term.language.toLowerCase() : '', term.termType === 'Literal' ? term.datatype.value : '']);
}
