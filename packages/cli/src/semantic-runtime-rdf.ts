import { Parser } from 'n3';
import { canonicalizeObjectTermForHash, sparqlIri } from '@origintrail-official/dkg-core';
type Triple = { subject: string; predicate: string; object: string };
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const TIMES = new Set(['dateTime', 'time'].map(type => XSD + type));
const DAYS = new Set(['date', 'gYear', 'gYearMonth', 'gMonthDay', 'gMonth', 'gDay'].map(type => XSD + type));

/**
 * What the form that an asset's seal is computed from leaves out of a value: whether a time
 * names a time zone, its digits after the millisecond, and the time zone of a date.
 */
function leftOutOfSeal(value: string, datatype: string): unknown[] {
  const zone = /(?:Z|[+-]\d{2}:\d{2})$/.exec(value)?.[0] ?? '';
  if (TIMES.has(datatype)) return [zone !== '', /\.\d{3}(\d*?)0*(?!\d)/.exec(value)?.[1] ?? ''];
  return DAYS.has(datatype) ? [zone.replace(/^[+-]00:00$/, 'Z')] : [];
}

/** One key for every way in which a store may write this triple. Only for comparing, never kept. */
export function exactStoredTripleKey(q: Triple): string {
  const [parsed] = new Parser({ format: 'N-Triples' }).parse(
    `${sparqlIri(q.subject)} ${sparqlIri(q.predicate)} ${q.object.startsWith('"') ? q.object : sparqlIri(q.object)} .`);
  const { subject, predicate, object } = parsed;
  if (object.termType !== 'Literal') return JSON.stringify([subject.value, predicate.value, object.termType, object.value]);
  // Journals keep a value as it was given, while stores write `1.50` as `1.5`, `01` as `1`, and a time in UTC or without
  // the zeros at its end. Both sides are compared in the seal's form, so old journals recover without another write.
  return JSON.stringify([subject.value, predicate.value, object.termType,
    canonicalizeObjectTermForHash(q.object), ...leftOutOfSeal(object.value, object.datatype.value)]);
}
