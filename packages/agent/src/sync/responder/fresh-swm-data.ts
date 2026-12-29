import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { assertSafeIri } from '@origintrail-official/dkg-core';
import { EXACT_GRAPH_EXPORT_MAX_ROWS, StoreResponseTooLargeError, type TripleStore } from '@origintrail-official/dkg-storage';
import { estimateStringRowHeapBytes } from '../memory-telemetry.js';
import { SyncPlanChangedError } from './changed-plan.js';
import { readCountedGraphRows } from './exact-graph-payload.js';
import { storeResponseActualBytes } from './exact-graph-reader.js';
import { exactGraphSnapshotBatchWidth, readExactGraphSnapshotBatch } from './exact-graph-snapshot-batch.js';
import { freshSwmRowsPattern } from './fresh-swm-rows-pattern.js';
import type { RowListCache } from './responder-row-page.js';
import { snapshotBuildLimits, snapshotResponseByteLimit } from './snapshot-build-limits.js';
import type { SyncRow } from './snapshot-cache.js';

interface FreshSwmDataGraphPlanEntry {
  readonly graph: string;
  /** Null selects a complete graph-scoped KA; otherwise select root closures. */
  readonly roots: readonly string[] | null;
  readonly rowCount: number;
}

/** The shares that are younger than the node's limit, and how many rows each of them has. */
export interface FreshSwmDataGraphPlan {
  readonly entries: readonly FreshSwmDataGraphPlanEntry[];
  readonly totalRows: number;
  /** Older shares lie in one graph together. Only the rows of their root entities are read from it. */
  readonly graphsReadByRoots: ReadonlySet<string>;
}

interface Room { readonly maxRows: number; readonly maxBytesEstimate: number }

/**
 * For a page straight from the store, a share of so many rows is read whole and
 * sorted here, whichever part of it the page needs. The order is then the same
 * on both pages when a share lies on two. Stores differ in how they sort
 * numbers, dates and text together, also between one graph and several.
 */
const SMALL_SHARE: Room = { maxRows: 2_048, maxBytesEstimate: 8 * 1024 ** 2 };

/**
 * Reads the graphs from `first` on together, as many as fit into one answer. A
 * share has a graph of its own, and a busy context graph has thousands of them:
 * with one question for each, the first page took up to a minute.
 *
 * Without `rows` these graphs have to be read one by one: there is only one,
 * they are too large together, or one of them has other rows by now than were
 * counted. Shares come and go all the time, so that is no reason to refuse.
 */
async function readTogether(
  store: TripleStore,
  plan: FreshSwmDataGraphPlan,
  first: number,
  room: Room,
  signal?: AbortSignal,
): Promise<{ readonly width: number; readonly rows?: readonly SyncRow[] }> {
  const width = exactGraphSnapshotBatchWidth(store, plan.entries, first, room.maxRows, plan.graphsReadByRoots);
  if (width === 1) return { width };
  try {
    const rows = await readExactGraphSnapshotBatch(store, plan.entries.slice(first, first + width),
      snapshotResponseByteLimit(room.maxBytesEstimate), signal);
    const bytes = rows.reduce((sum, { s, p, o, g }) => sum + estimateStringRowHeapBytes(s, p, o, g), 0);
    return bytes <= room.maxBytesEstimate ? { width, rows } : { width };
  } catch (error) {
    if (error instanceof SyncPlanChangedError || error instanceof StoreResponseTooLargeError) return { width };
    throw error;
  }
}

/** A part of the rows of one share, or of a graph with older ones, in the store's order. */
async function readSortedRows(
  store: TripleStore,
  { graph, roots }: FreshSwmDataGraphPlanEntry,
  skip: number,
  limit: number,
  options: { readonly signal?: AbortSignal; readonly maxResponseBytes?: number },
): Promise<readonly SyncRow[]> {
  // sparql-scan-allow: R3 -- the retained session plan pre-counts each exact admitted graph, bounds skip to that graph rowCount, and LIMIT is the remaining page or one answer
  const result = await store.query(`
    SELECT DISTINCT ?s ?p ?o WHERE {
      ${roots === null ? `GRAPH <${assertSafeIri(graph)}> { ?s ?p ?o }` : freshSwmRowsPattern(graph, roots)}
    }
    ORDER BY ?s ?p ?o
    OFFSET ${skip}
    LIMIT ${limit}
  `, { ...options, priority: 'background', source: 'sync.responder.readFreshSwmDataRowsPage' });
  const rows: SyncRow[] = [];
  if (result.type === 'bindings') {
    for (const { s, p, o } of result.bindings) {
      if (s && p && o) rows.push({ s, p, o, g: graph });
    }
  }
  return rows;
}

/** All rows that a session serves. Its pages are cut from them. */
export async function readFreshSwmDataSnapshot(
  store: TripleStore,
  plan: FreshSwmDataGraphPlan,
  cache: RowListCache,
): Promise<readonly SyncRow[]> {
  const build = snapshotBuildLimits(cache);
  build.checkPlan(plan.totalRows);
  const rows: SyncRow[] = [];
  let bytesEstimate = 0;
  const room = (): Room => ({ maxRows: build.maxRows - rows.length, maxBytesEstimate: build.maxBytesEstimate - bytesEstimate });
  const keep = (read: readonly SyncRow[]): void => {
    for (const row of read) {
      bytesEstimate += estimateStringRowHeapBytes(row.s, row.p, row.o, row.g);
      if (rows.length + 1 > build.maxRows) throw build.overflow('rows', rows.length + 1, bytesEstimate);
      if (bytesEstimate > build.maxBytesEstimate) throw build.overflow('bytes', rows.length + 1, bytesEstimate);
      rows.push(row);
    }
  };
  const readAlone = async (entry: FreshSwmDataGraphPlanEntry): Promise<void> => {
    const maxRows = EXACT_GRAPH_EXPORT_MAX_ROWS;
    const whole = entry.roots === null && entry.rowCount <= maxRows
      ? await readCountedGraphRows(store, entry.graph, { ...room(), maxRows })
      : undefined;
    if (whole) return keep(whole);
    for (let skip = 0, last = false; !last; skip += maxRows) {
      try {
        const some = await readSortedRows(store, entry, skip, maxRows,
          { maxResponseBytes: snapshotResponseByteLimit(room().maxBytesEstimate) });
        keep(some);
        last = some.length < maxRows;
      } catch (error) {
        if (!(error instanceof StoreResponseTooLargeError)) throw error;
        throw build.overflow('bytes', rows.length, bytesEstimate + storeResponseActualBytes(error));
      }
    }
  };
  for (let i = 0; i < plan.entries.length;) {
    const together = await readTogether(store, plan, i, room());
    if (together.rows) keep(together.rows);
    else for (const entry of plan.entries.slice(i, i + together.width)) await readAlone(entry);
    i += together.width;
    // An embedded store can answer within microtasks. Give ready callbacks a turn.
    if (i < plan.entries.length) await yieldToEventLoop();
  }
  return rows;
}

/** One page straight from the store: for a session whose rows are too many to be kept, and for a peer without a session. */
export async function readFreshSwmDataRowsPageFromPlan(
  store: TripleStore,
  plan: FreshSwmDataGraphPlan,
  offset: number,
  limit: number,
  signal?: AbortSignal,
): Promise<SyncRow[]> {
  let skip = Math.max(0, Math.floor(offset));
  let remaining = Math.max(0, Math.floor(limit));
  if (remaining === 0 || skip >= plan.totalRows) return [];
  const rows: SyncRow[] = [];
  const keep = (read: readonly SyncRow[]): void => {
    for (const row of read) rows.push(row);
    remaining -= read.length;
    skip = 0;
  };
  const readAlone = async (entry: FreshSwmDataGraphPlanEntry): Promise<readonly SyncRow[]> => {
    const whole = entry.roots === null && entry.rowCount <= SMALL_SHARE.maxRows
      ? await readCountedGraphRows(store, entry.graph, SMALL_SHARE, signal)
      : undefined;
    return whole ? whole.slice(skip, skip + remaining) : readSortedRows(store, entry, skip, remaining, { signal });
  };
  for (let i = 0; i < plan.entries.length && remaining > 0;) {
    const { rowCount } = plan.entries[i]!;
    if (skip >= rowCount) {
      skip -= rowCount;
      i += 1;
      continue;
    }
    const together = skip > 0
      ? { width: 1, rows: undefined }
      : await readTogether(store, plan, i, { ...SMALL_SHARE, maxRows: remaining }, signal);
    if (together.rows) keep(together.rows);
    else for (const entry of plan.entries.slice(i, i + together.width)) if (remaining > 0) keep(await readAlone(entry));
    i += together.width;
  }
  return rows;
}
