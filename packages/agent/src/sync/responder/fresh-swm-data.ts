import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import { assertSafeIri } from '@origintrail-official/dkg-core';
import { StoreResponseTooLargeError, type TripleStore } from '@origintrail-official/dkg-storage';
import { estimateStringRowHeapBytes } from '../memory-telemetry.js';
import { SyncPlanChangedError } from './changed-plan.js';
import { readGraphRows } from './exact-graph-payload.js';
import { storeResponseActualBytes } from './exact-graph-reader.js';
import { exactGraphSnapshotBatchWidth, readExactGraphSnapshotBatch } from './exact-graph-snapshot-batch.js';
import { freshSwmRowsPattern } from './fresh-swm-rows-pattern.js';
import type { RowListCache } from './responder-row-page.js';
import { snapshotBuildLimits, snapshotResponseByteLimit } from './snapshot-build-limits.js';
import { SYNC_RESPONDER_SNAPSHOT_BUILD_MAX_BYTES_ESTIMATE, type SyncRow } from './snapshot-cache.js';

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

/**
 * A share has a graph of its own, and a busy context graph has thousands of
 * them. One question for each takes about 20 ms on Blazegraph, so the first
 * page of such a graph took as long as a minute. Small graphs are therefore
 * read together, from `first` on.
 *
 * Without `rows` these graphs have to be read one by one: there is only one,
 * they are too large together, or one of them has other rows by now than the
 * plan has counted. Shares come and go all the time, so that is no reason to
 * refuse the page.
 */
async function readSmallGraphs(
  store: TripleStore,
  plan: FreshSwmDataGraphPlan,
  first: number,
  room: { readonly maxRows: number; readonly maxBytesEstimate: number },
  signal?: AbortSignal,
): Promise<{ readonly width: number; readonly rows?: readonly SyncRow[] }> {
  const width = exactGraphSnapshotBatchWidth(store, plan.entries, first, room.maxRows, plan.graphsReadByRoots);
  if (width === 1) return { width };
  try {
    const rows = await readExactGraphSnapshotBatch(store, plan.entries.slice(first, first + width),
      snapshotResponseByteLimit(room.maxBytesEstimate), signal);
    return { width, rows };
  } catch (error) {
    if (error instanceof SyncPlanChangedError || error instanceof StoreResponseTooLargeError) return { width };
    throw error;
  }
}

/** Rows of one graph in the store's order, `skip` of them left out. */
async function readSortedRows(
  store: TripleStore,
  entry: FreshSwmDataGraphPlanEntry,
  skip: number,
  limit: number,
  options: { readonly signal?: AbortSignal; readonly maxResponseBytes?: number },
): Promise<SyncRow[]> {
  const selection = entry.roots === null
    ? `GRAPH <${assertSafeIri(entry.graph)}> { ?s ?p ?o }`
    : freshSwmRowsPattern(entry.graph, entry.roots);
  // sparql-scan-allow: R3 -- the retained session plan pre-counts each exact admitted graph, bounds skip to that graph rowCount, and LIMIT is the remaining page
  const result = await store.query(`
    SELECT DISTINCT ?s ?p ?o WHERE {
      ${selection}
    }
    ORDER BY ?s ?p ?o
    OFFSET ${skip}
    LIMIT ${limit}
  `, { ...options, priority: 'background', source: 'sync.responder.readFreshSwmDataRowsPage' });
  const rows: SyncRow[] = [];
  if (result.type === 'bindings') {
    for (const { s, p, o } of result.bindings) {
      if (s && p && o) rows.push({ s, p, o, g: entry.graph });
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
  const room = () => ({ maxRows: build.maxRows - rows.length, maxBytesEstimate: build.maxBytesEstimate - bytesEstimate });
  const keep = (read: readonly SyncRow[]): void => {
    for (const row of read) {
      bytesEstimate += estimateStringRowHeapBytes(row.s, row.p, row.o, row.g);
      if (rows.length + 1 > build.maxRows) throw build.overflow('rows', rows.length + 1, bytesEstimate);
      if (bytesEstimate > build.maxBytesEstimate) throw build.overflow('bytes', rows.length + 1, bytesEstimate);
      rows.push(row);
    }
  };
  const readAlone = async (entry: FreshSwmDataGraphPlanEntry): Promise<readonly SyncRow[]> => {
    const { maxRows, maxBytesEstimate } = room();
    if (entry.roots === null) {
      const payload = await readGraphRows(store, entry.graph, maxRows, maxBytesEstimate);
      if (payload.kind === 'loaded') return payload.rows;
      throw build.overflow('bytes', rows.length, bytesEstimate + payload.limit + 1);
    }
    try {
      return await readSortedRows(store, entry, 0, maxRows + 1, { maxResponseBytes: snapshotResponseByteLimit(maxBytesEstimate) });
    } catch (error) {
      if (!(error instanceof StoreResponseTooLargeError)) throw error;
      throw build.overflow('bytes', rows.length, bytesEstimate + storeResponseActualBytes(error));
    }
  };
  for (let i = 0; i < plan.entries.length;) {
    const small = await readSmallGraphs(store, plan, i, room());
    if (small.rows) keep(small.rows);
    else for (const entry of plan.entries.slice(i, i + small.width)) keep(await readAlone(entry));
    i += small.width;
    // A synchronous store answers within microtasks. Give ready callbacks a turn.
    if (i < plan.entries.length) await yieldToEventLoop();
  }
  return rows;
}

/** One page straight from the store, for a session whose rows are too many to be kept, and for a peer without a session. */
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
  for (let i = 0; i < plan.entries.length && remaining > 0;) {
    const { rowCount } = plan.entries[i]!;
    if (skip >= rowCount) {
      skip -= rowCount;
      i += 1;
      continue;
    }
    const small = skip > 0 ? { width: 1 } : await readSmallGraphs(store, plan, i,
      { maxRows: remaining, maxBytesEstimate: SYNC_RESPONDER_SNAPSHOT_BUILD_MAX_BYTES_ESTIMATE }, signal);
    if (small.rows) keep(small.rows);
    else {
      for (const entry of plan.entries.slice(i, i + small.width)) {
        if (remaining > 0) keep(await readSortedRows(store, entry, skip, remaining, { signal }));
      }
    }
    i += small.width;
  }
  return rows;
}
