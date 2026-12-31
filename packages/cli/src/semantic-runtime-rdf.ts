import { createHash } from 'node:crypto';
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
  if (TIMES.has(datatype)) {
    const finer = /\.\d{3}(\d*)/.exec(value)?.[1] ?? '';
    // A pattern for the zeros at the end would take a time that grows with the square of the digits.
    let end = finer.length;
    while (end > 0 && finer[end - 1] === '0') end--;
    return [zone !== '', finer.slice(0, end)];
  }
  return DAYS.has(datatype) ? [zone.replace(/^[+-]00:00$/, 'Z')] : [];
}

/**
 * One key for every way in which a store may write this triple. Only for comparing, never kept. It is a hash, because
 * the keys of an asset are compared as one text of limited size.
 */
export function exactStoredTripleKey(q: Triple): string {
  const [parsed] = new Parser({ format: 'N-Triples' }).parse(
    `${sparqlIri(q.subject)} ${sparqlIri(q.predicate)} ${q.object.startsWith('"') ? q.object : sparqlIri(q.object)} .`);
  const { subject, predicate, object } = parsed;
  const keyOf = (...parts: unknown[]) => createHash('sha256')
    .update(JSON.stringify([subject.value, predicate.value, object.termType, ...parts])).digest('hex');
  if (object.termType !== 'Literal') return keyOf(object.value);
  // Journals keep a value as it was given, while stores write `1.50` as `1.5`, `01` as `1`, and a time in UTC or without
  // the zeros at its end. Both sides are compared in the seal's form, so old journals recover without another write.
  return keyOf(canonicalizeObjectTermForHash(q.object), ...leftOutOfSeal(object.value, object.datatype.value));
}
