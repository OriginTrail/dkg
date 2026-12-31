import { assertSafeIri } from '@origintrail-official/dkg-core';
import { StoreResponseTooLargeError, type TripleStore } from '@origintrail-official/dkg-storage';
import { estimateStringRowHeapBytes } from '../memory-telemetry.js';
import type { ExactGraphPagePlan } from './exact-graph-reader.js';
import { raceAgainstAbort } from './responder-row-page.js';
import { SyncPlanChangedError } from './changed-plan.js';
import { compareRows } from './row-serialization.js';
import { snapshotResponseByteLimit } from './snapshot-build-limits.js';
import type { SyncRow } from './snapshot-cache.js';

type GraphEntry = ExactGraphPagePlan['entries'][number];

export type ExactGraphPayload =
  | { kind: 'loaded'; rows: readonly SyncRow[] }
  | { kind: 'overflow'; limit: number };

/** At most `maxRows` rows and one more, which tells the caller that there are others. */
async function readGraphRows(
  store: TripleStore, graph: string, maxRows: number, limit: number, signal?: AbortSignal,
): Promise<ExactGraphPayload> {
  let result;
  try {
    result = await store.query(`
      SELECT ?s ?p ?o WHERE {
        GRAPH <${assertSafeIri(graph)}> { ?s ?p ?o }
      }
      LIMIT ${maxRows + 1}
    `, {
      signal, priority: 'background', source: 'sync.responder.readExactGraphSnapshot',
      maxResponseBytes: snapshotResponseByteLimit(limit),
    });
  } catch (error) {
    if (error instanceof StoreResponseTooLargeError) return { kind: 'overflow', limit };
    throw error;
  }
  const rows: SyncRow[] = [];
  let bytes = 0;
  if (result.type === 'bindings') {
    for (const { s, p, o } of result.bindings) {
      if (!s || !p || !o) continue;
      bytes += estimateStringRowHeapBytes(s, p, o, graph);
      if (bytes > limit) return { kind: 'overflow', limit };
      rows.push({ s, p, o, g: graph });
    }
  }
  return { kind: 'loaded', rows: rows.sort(compareRows) };
}

/** Callers admit the planned row count first. A refusal describes only the
 * supplied byte bound, never whether the session should switch to paging. */
async function readPayload(
  store: TripleStore, entry: GraphEntry, limit: number,
): Promise<ExactGraphPayload> {
  const { graph, rowCount } = entry;
  const payload = await readGraphRows(store, graph, rowCount, limit);
  if (payload.kind === 'loaded' && payload.rows.length !== rowCount) {
    const found = payload.rows.length;
    throw new SyncPlanChangedError(`Sync exact-graph plan changed while reading ${graph}: expected ${rowCount} rows, found ${found}`,
      { graph, expected: rowCount, found });
  }
  return payload;
}

/** All rows of a graph from one read, so that their number fits them; undefined beyond the bounds. */
export async function readCountedGraphRows(
  store: TripleStore, graph: string, limits: { maxRows: number; maxBytesEstimate: number }, signal?: AbortSignal,
): Promise<readonly SyncRow[] | undefined> {
  const payload = await readGraphRows(store, graph, limits.maxRows, limits.maxBytesEstimate, signal);
  return payload.kind === 'loaded' && payload.rows.length <= limits.maxRows ? payload.rows : undefined;
}

/** Coalesce reads without letting one caller's tighter byte cap force a
 * different caller to mark a graph permanently paged. */
export async function loadExactGraphPayload(
  store: TripleStore,
  plan: ExactGraphPagePlan,
  entry: GraphEntry,
  limit: number,
  signal?: AbortSignal,
): Promise<ExactGraphPayload> {
  if (plan.activeGraphRows?.graph === entry.graph) return { kind: 'loaded', rows: plan.activeGraphRows.rows };
  if (plan.activeGraphRowsLoad?.graph === entry.graph) {
    const result = await raceAgainstAbort(plan.activeGraphRowsLoad.promise, signal);
    if (result.kind === 'loaded' || result.limit >= limit) return result;
    return loadExactGraphPayload(store, plan, entry, limit, signal);
  }
  const load = readPayload(store, entry, limit).then(result => {
    if (result.kind === 'loaded') plan.activeGraphRows = { graph: entry.graph, rows: result.rows };
    return result;
  }).finally(() => {
    if (plan.activeGraphRowsLoad?.promise === load) plan.activeGraphRowsLoad = undefined;
  });
  plan.activeGraphRowsLoad = { graph: entry.graph, promise: load };
  return raceAgainstAbort(load, signal);
}
