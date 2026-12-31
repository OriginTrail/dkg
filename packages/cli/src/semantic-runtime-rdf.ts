import { Parser } from 'n3';
import { canonicalizeObjectTermForHash, sparqlIri } from '@origintrail-official/dkg-core';
type Triple = { subject: string; predicate: string; object: string };
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const TIMES = new Set(['dateTime', 'time'].map(type => XSD + type));
const DAYS = new Set(['date', 'gYear', 'gYearMonth', 'gMonthDay', 'gMonth', 'gDay'].map(type => XSD + type));

/** The form that an asset's seal is computed from cuts a time to milliseconds, and it knows no zone but UTC. */
function sealSaysLess(value: string, datatype: string): boolean {
  const zone = /(?:Z|[+-]\d{2}:\d{2})$/.test(value);
  if (TIMES.has(datatype)) return !zone || /\.\d{3}\d*[1-9]/.test(value);
  return DAYS.has(datatype) && zone;
}

/** One key for every way in which a store may write this triple. Only for comparing, never kept. */
export function exactStoredTripleKey(q: Triple): string {
  const [parsed] = new Parser({ format: 'N-Triples' }).parse(
    `${sparqlIri(q.subject)} ${sparqlIri(q.predicate)} ${q.object.startsWith('"') ? q.object : sparqlIri(q.object)} .`);
  const term = parsed.object;
  const key = (object: string) => JSON.stringify([parsed.subject.value, parsed.predicate.value, term.termType, object]);
  if (term.termType !== 'Literal') return key(term.value);
  // Journals keep a value as it was given, while stores write `1.50` as `1.5`, `01` as `1`, and a time in UTC or without
  // the zeros at its end. Both sides are compared in the seal's form, so old journals recover without another write.
  if (!sealSaysLess(term.value, term.datatype.value)) return key(canonicalizeObjectTermForHash(q.object));
  const written = term.value.replace(/(\.\d*?)0+(?!\d)/, '$1').replace(/\.(?!\d)/, '').replace(/[+-]00:00$/, 'Z');
  return key(`${JSON.stringify(written)}^^<${term.datatype.value}>`);
}
