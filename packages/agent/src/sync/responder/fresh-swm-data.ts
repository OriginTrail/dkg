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
  /**
   * Graphs that are not read together with others. In some of them older
   * shares lie, of which only the rows of their root entities count. Others
   * turned out to have other rows by now than were counted.
   */
  readonly graphsReadAlone: Set<string>;
  /** How large the rows of the last answer were. The next answer asks for as many as fit. */
  bytesPerRow?: number;
}

interface Room { readonly maxRows: number; readonly maxBytesEstimate: number }

/** What one answer may bring, in estimated bytes. A share has a few megabytes at most, so alone it nearly always fits. */
const TOGETHER_MAX_BYTES = 8 * 1024 ** 2;
const ALONE_MAX_BYTES = 16 * 1024 ** 2;

/**
 * For a page straight from the store, a share of so many rows is read whole and
 * sorted here, whichever part of it the page needs. The order is then the same
 * on both pages when a share lies on two. Stores differ in how they sort
 * numbers, dates and text together, also between one graph and several.
 */
const SMALL_SHARE_MAX_ROWS = 2_048;

/** How large these rows are, estimated. The next answer goes by it. */
function noteSize(plan: FreshSwmDataGraphPlan, rows: readonly SyncRow[]): number {
  const bytes = rows.reduce((sum, { s, p, o, g }) => sum + estimateStringRowHeapBytes(s, p, o, g), 0);
  if (rows.length > 0) plan.bytesPerRow = bytes / rows.length;
  return bytes;
}

/**
 * Reads the graphs from `first` on together, as many as fit into one answer. A
 * share has a graph of its own, and a busy context graph has thousands of them:
 * with one question for each, the first page took up to a minute. Without
 * `rows`, the first graph has to be read alone.
 */
async function readTogether(
  store: TripleStore,
  plan: FreshSwmDataGraphPlan,
  first: number,
  room: Room,
  signal?: AbortSignal,
): Promise<{ readonly width: number; readonly rows?: readonly SyncRow[] }> {
  const maxBytes = Math.min(room.maxBytesEstimate, TOGETHER_MAX_BYTES);
  for (let mostRows = room.maxRows; ;) {
    // Texts differ in length. So half of the room is left for longer ones.
    if (plan.bytesPerRow) mostRows = Math.min(mostRows, Math.floor(maxBytes / 2 / plan.bytesPerRow));
    const width = exactGraphSnapshotBatchWidth(store, plan.entries, first, mostRows, plan.graphsReadAlone);
    if (width === 1) return { width };
    const together = plan.entries.slice(first, first + width);
    try {
      const rows = await readExactGraphSnapshotBatch(store, together, snapshotResponseByteLimit(maxBytes), signal);
      if (noteSize(plan, rows) <= maxBytes) return { width, rows };
    } catch (error) {
      // Shares come and go all the time. That is no reason to refuse the others.
      if (error instanceof SyncPlanChangedError) plan.graphsReadAlone.add(error.difference.graph);
      else if (!(error instanceof StoreResponseTooLargeError)) throw error;
    }
    mostRows = Math.floor(together.reduce((sum, { rowCount }) => sum + rowCount, 0) / 2);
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
    bytesEstimate += noteSize(plan, read);
    for (const row of read) rows.push(row);
    if (rows.length > build.maxRows) throw build.overflow('rows', rows.length, bytesEstimate);
    if (bytesEstimate > build.maxBytesEstimate) throw build.overflow('bytes', rows.length, bytesEstimate);
  };
  const readAlone = async (entry: FreshSwmDataGraphPlanEntry): Promise<void> => {
    let step = EXACT_GRAPH_EXPORT_MAX_ROWS;
    if (entry.roots === null && entry.rowCount <= step) {
      const whole = await readCountedGraphRows(store, entry.graph,
        { maxRows: step, maxBytesEstimate: Math.min(room().maxBytesEstimate, ALONE_MAX_BYTES) });
      if (whole) return keep(whole);
      step = Math.max(build.pageRows, Math.floor(entry.rowCount / 2) + 1);
    }
    for (let skip = 0; ;) {
      const roomLeft = snapshotResponseByteLimit(room().maxBytesEstimate);
      const maxResponseBytes = step > build.pageRows ? Math.min(roomLeft, ALONE_MAX_BYTES) : roomLeft;
      try {
        const some = await readSortedRows(store, entry, skip, step, { maxResponseBytes });
        keep(some);
        if (some.length < step) return;
        skip += step;
      } catch (error) {
        if (!(error instanceof StoreResponseTooLargeError)) throw error;
        if (maxResponseBytes === roomLeft) throw build.overflow('bytes', rows.length, bytesEstimate + storeResponseActualBytes(error));
        step = Math.max(build.pageRows, Math.floor(step / 2));
      }
    }
  };
  for (let i = 0; i < plan.entries.length;) {
    const together = await readTogether(store, plan, i, room());
    if (together.rows) keep(together.rows);
    else await readAlone(plan.entries[i]!);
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
  { signal, maxPageBytes = Infinity }: { readonly signal?: AbortSignal; readonly maxPageBytes?: number } = {},
): Promise<SyncRow[]> {
  let skip = Math.max(0, Math.floor(offset));
  let remaining = Math.max(0, Math.floor(limit));
  if (remaining === 0 || skip >= plan.totalRows) return [];
  const rows: SyncRow[] = [];
  let letters = 0;
  const keep = (read: readonly SyncRow[]): void => {
    noteSize(plan, read);
    for (const row of read) {
      rows.push(row);
      letters += row.s.length + row.o.length + row.g.length;
    }
    remaining -= read.length;
    skip = 0;
  };
  const readAlone = async (entry: FreshSwmDataGraphPlanEntry): Promise<readonly SyncRow[]> => {
    // The next page begins where the plan says. So rows that a share has got
    // since it was counted must not push out the rows of the next one.
    const wanted = Math.min(remaining, entry.rowCount - skip);
    const whole = entry.roots === null && entry.rowCount <= SMALL_SHARE_MAX_ROWS
      ? await readCountedGraphRows(store, entry.graph, { maxRows: SMALL_SHARE_MAX_ROWS, maxBytesEstimate: ALONE_MAX_BYTES }, signal)
      : undefined;
    return whole ? whole.slice(skip, skip + wanted) : readSortedRows(store, entry, skip, wanted, { signal });
  };
  // A letter has at least one byte. So what is read after this many would not fit on the page.
  for (let i = 0; i < plan.entries.length && remaining > 0 && letters < maxPageBytes;) {
    const entry = plan.entries[i]!;
    if (skip >= entry.rowCount) {
      skip -= entry.rowCount;
      i += 1;
      continue;
    }
    const { width, rows: together } = skip > 0
      ? { width: 1, rows: undefined }
      : await readTogether(store, plan, i, { maxRows: remaining, maxBytesEstimate: TOGETHER_MAX_BYTES }, signal);
    keep(together ?? await readAlone(entry));
    i += width;
  }
  return rows;
}
