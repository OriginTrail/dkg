import { createHash } from 'node:crypto';
import { assertSafeIri } from '@origintrail-official/dkg-core';
import { ROW_ORDER, sparqlEngineOf, type QueryOptions, type TripleStore } from '@origintrail-official/dkg-storage';
import { SyncPlanChangedError } from './changed-plan.js';
import { formatTerm } from './row-serialization.js';
import type { SyncRow } from './snapshot-cache.js';

/**
 * The last row consumed from one exact graph. The responder wire uses numeric
 * offsets, so this is an internal session cursor: it says where the next page
 * begins, and which row has to be right before it.
 */
export interface ExactGraphPageCursor {
  graph: string;
  /** Rows of the graph up to and with this one, for the plan/count invariant. */
  graphOffset: number;
  s: string;
  p: string;
  /** Of the value, which can be long, see {@link valueDigest}. */
  oDigest: string;
  /** What the row takes at most in an answer of the store. */
  answerBytes: number;
  /** How many rows of this subject and predicate have been sent, or undefined where that is not known. */
  seen?: number;
}

/** Of the text that the store has given for a value. The same store gives the same text again. */
const valueDigest = (o: string): string => createHash('sha256').update(o).digest('base64');

export const cursorAt = ({ g: graph, s, p, o }: SyncRow, graphOffset: number, seen?: number): ExactGraphPageCursor => ({
  graph, graphOffset, s, p, oDigest: valueDigest(o), seen,
  // Its texts as JSON, and the names and spaces that a store writes around them.
  answerBytes: Buffer.byteLength(JSON.stringify([s, p, o])) + 1_024,
});

/**
 * Whether a row is the one of the cursor. Oxigraph and Blazegraph give a blank node the same
 * name in every answer. Another store may not, so there one blank node counts as any other.
 */
export function isRowOf(store: TripleStore, last: ExactGraphPageCursor, { s, p, o }: SyncRow): boolean {
  const isUnnamed = (term: string): boolean => term.startsWith('_:') && sparqlEngineOf(store) === null;
  return last.p === p && (last.s === s || (last.s.startsWith('_:') && isUnnamed(s)))
    && (last.oDigest === valueDigest(o) || isUnnamed(o));
}

/** Whether a page can ask for the rows from this place on. Blank nodes have no order that a question could name. */
const canSeek = ({ s, seen }: ExactGraphPageCursor): boolean => seen !== undefined && !s.startsWith('_:');

/**
 * Whether the next page asks for the rows from this place on. Otherwise it skips the rows
 * before it by their number. Blazegraph does that several times faster than it compares them.
 */
export function seeksFrom(store: TripleStore, cursor: ExactGraphPageCursor): boolean {
  return sparqlEngineOf(store) !== 'blazegraph' && canSeek(cursor);
}

/**
 * The rows from this subject and predicate on. The last value can't tell which values come
 * after it, because every store sorts numbers, dates and text in its own way.
 */
function rowsFrom({ s, p }: ExactGraphPageCursor): string {
  const subject = formatTerm(s);
  return `(isIRI(?s) && STR(?s) > STR(${subject})) || (?s = ${subject} && STR(?p) >= STR(${formatTerm(p)}))`;
}

/** The graph in which rows came or went before the place that a session has reached. Its later pages seek at once. */
export interface MovedRows { movedGraph?: string }

/**
 * `limit` rows of a graph from `offset` on, in the store's order. After a page that was sent, `last` is its last row.
 *
 * Both ways of finding the place skip rows by a number, so a row that came or went among them would move the page,
 * and a row would be missing or come twice. The read therefore begins one row earlier. While that is the last row
 * sent, all rows after it are still to come.
 */
export async function readGraphRowsAfter(
  store: TripleStore, session: MovedRows, graph: string,
  { offset, limit, last }: { readonly offset: number; readonly limit: number; readonly last?: ExactGraphPageCursor },
  options: QueryOptions & { readonly maxResponseBytes: number },
): Promise<SyncRow[]> {
  // A larger page is read again in halves if it does not fit. The smallest one has to fit with the row before it.
  const maxResponseBytes = Math.min(Number.MAX_SAFE_INTEGER,
    options.maxResponseBytes + (last && limit <= 2 ? last.answerBytes : 0));
  const read = async (seek: boolean): Promise<SyncRow[] | undefined> => {
    // Keep the query without a cursor compact and compatible with adapters and instrumentation
    // that recognize the established one-line graph pattern.
    const pattern = seek
      ? `GRAPH <${assertSafeIri(graph)}> {
            ?s ?p ?o
            FILTER(${rowsFrom(last!)})
          }`
      : `GRAPH <${assertSafeIri(graph)}> { ?s ?p ?o }`;
    const skipped = seek ? last!.seen! : offset, before = last ? 1 : 0;
    // sparql-scan-allow: R3 -- one exact graph of a counted size; after a cursor only the rows sent of its last subject and property are skipped, and LIMIT is the rest of the page and the row before it
    const result = await store.query(`
        SELECT ?s ?p ?o WHERE {
          ${pattern}
        }
        ORDER BY ${ROW_ORDER}
        OFFSET ${skipped - before}
        LIMIT ${limit + before}
      `, { ...options, maxResponseBytes });
    const rows: SyncRow[] = [];
    if (result.type === 'bindings') {
      for (const { s, p, o } of result.bindings) if (s && p && o) rows.push({ s, p, o, g: graph });
    }
    if (!last) return rows;
    const first = rows.shift();
    return first && isRowOf(store, last, first) ? rows : undefined;
  };
  let rows: SyncRow[] | undefined;
  const seeksAtOnce = last !== undefined && (seeksFrom(store, last) || (session.movedGraph === graph && canSeek(last)));
  if (!seeksAtOnce) rows = await read(false);
  if (!rows && last && canSeek(last)) {
    // Rows before the subject and predicate of the last one may have come or gone: that moves no row after them.
    rows = await read(true);
    if (rows && !seeksAtOnce) session.movedGraph = graph;
  }
  if (rows) return rows;
  throw new SyncPlanChangedError(
    `Sync exact-graph plan changed while paging ${graph}: another row than the last one sent is at offset ${offset - 1}`, { graph },
  );
}
