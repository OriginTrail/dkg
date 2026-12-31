import { isReadGraphPartitionIri, isSafeIri } from '@origintrail-official/dkg-core';
import { buildEpcisPageQuery, buildEpcisQuery, epcisPageBounds } from './query-builder.js';
import type { EpcisQueryParams } from './types.js';

type EventRows = Record<string, string>[];

/**
 * Whether a query can name this event. A blank node can't be named in another
 * query, and the query engine refuses any text that names a graph of a
 * read-graph partition.
 */
export const canNameEvent = (event: string): boolean => isSafeIri(event) && !isReadGraphPartitionIri(event);

/**
 * Read one page of event rows. A first query finds the events that can be on
 * the page and a second one reads the fields of only those events, because one
 * query reads the fields of every matching event, whatever the page size.
 *
 * The rows, their order and the page boundaries are those of the single query,
 * which still answers whenever the two-step read can't be relied on.
 */
export async function readEpcisEventPage(
  params: EpcisQueryParams,
  contextGraphId: string,
  query: (sparql: string) => Promise<EventRows>,
): Promise<EventRows> {
  const singleQuery = () => query(buildEpcisQuery(params, contextGraphId));
  // One named event is already a small read.
  if (params.eventID) return singleQuery();

  const { limit, offset } = epcisPageBounds(params);
  const found = await query(buildEpcisPageQuery(params, contextGraphId));
  if (found.length === 0) return [];
  const events = [...new Set(found.map((row) => row.event))];
  if (!events.every(canNameEvent)) return singleQuery();

  const rows = await query(buildEpcisQuery(params, contextGraphId, events));
  // Each found (event, time) pair has at least one row, and every other pair comes
  // after them. A shorter page, or a row of another pair, means that an event was
  // removed between the two queries. The second query knows only the chosen events
  // behind the found pairs, so it would skip the others there.
  // An event added in between is not noticed: the page is the one before it came.
  const pair = (row: EventRows[number]) => JSON.stringify([row.event, row.eventTime]);
  const foundPairs = new Set(found.map(pair));
  const agrees = rows.length >= Math.min(limit, found.length - offset) && rows.every((row) => foundPairs.has(pair(row)));
  return agrees ? rows : singleQuery();
}
