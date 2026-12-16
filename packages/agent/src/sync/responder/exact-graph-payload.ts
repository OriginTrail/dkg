import { assertSafeIri } from '@origintrail-official/dkg-core';
import { StoreResponseTooLargeError, type TripleStore } from '@origintrail-official/dkg-storage';
import { estimateStringRowHeapBytes } from '../memory-telemetry.js';
import type { ExactGraphPagePlan } from './exact-graph-reader.js';
import { raceAgainstAbort } from './responder-row-page.js';
import { compareRows } from './row-serialization.js';
import { snapshotResponseByteLimit } from './snapshot-build-limits.js';
import type { SyncRow } from './snapshot-cache.js';

type GraphEntry = ExactGraphPagePlan['entries'][number];

export type ExactGraphPayload =
  | { kind: 'loaded'; rows: readonly SyncRow[] }
  | { kind: 'overflow'; limit: number };

/** Callers admit the planned row count first. A refusal describes only the
 * supplied byte bound, never whether the session should switch to paging. */
async function readPayload(
  store: TripleStore, entry: GraphEntry, limit: number,
): Promise<ExactGraphPayload> {
  const { graph, rowCount } = entry;
  let result;
  try {
    result = await store.query(`
      SELECT ?s ?p ?o WHERE {
        GRAPH <${assertSafeIri(graph)}> { ?s ?p ?o }
      }
      LIMIT ${rowCount + 1}
    `, {
      priority: 'background', source: 'sync.responder.readExactGraphSnapshot',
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
  if (rows.length !== rowCount) {
    throw new Error(`Sync exact-graph plan changed while reading ${graph}: expected ${rowCount} rows, found ${rows.length}`);
  }
  return { kind: 'loaded', rows: rows.sort(compareRows) };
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
