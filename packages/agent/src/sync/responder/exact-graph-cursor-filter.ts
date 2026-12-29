import { sparqlEngineOf, type TripleStore } from '@origintrail-official/dkg-storage';
import { formatTerm } from './row-serialization.js';

interface Place {
  readonly s: string;
  readonly p: string;
}

/**
 * Whether the next page asks for the rows from this place on. Otherwise it skips the rows
 * before it by their number. Blazegraph does that several times faster than it compares them,
 * and blank nodes have no order that a question could name.
 */
export function seeksFrom(store: TripleStore, { s }: Place): boolean {
  return sparqlEngineOf(store) !== 'blazegraph' && !s.startsWith('_:');
}

/**
 * The rows from this subject and predicate on. The last value can't tell which values come
 * after it, because every store sorts numbers, dates and text in its own way.
 */
export function rowsFrom({ s, p }: Place): string {
  const subject = formatTerm(s);
  return `(isIRI(?s) && STR(?s) > STR(${subject})) || (?s = ${subject} && STR(?p) >= STR(${formatTerm(p)}))`;
}
