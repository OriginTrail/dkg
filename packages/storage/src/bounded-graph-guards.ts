// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { ATOMIC_ASSET_GROUP_MAX_UPDATE_BYTES } from './atomic-asset-limits.js';
import { ATOMIC_GRAPH_REPLACE_STAGING_PREFIX } from './atomic-graph-replace.js';
import { formatGraphBlock, type AtomicWriteGuard } from './atomic-update-rendering.js';
import { tryUpdateWithTouchedGraphs, type TripleStore, type Quad, type QueryOptions } from './triple-store.js';

// Inline equality mentions each term twice. Keep room for escaping and
// lifecycle rows, and keep individual uploads below backend request limits.
const inlineBudget = ATOMIC_ASSET_GROUP_MAX_UPDATE_BYTES / 8;
const chunkBudget = 1024 * 1024;

// Only this module issues the per-graph capability. Public calls with
// the same graph name remain subject to the reserved-graph policy.
const guardStage = Symbol('guard-stage');
export function ownsGuardStage(options: QueryOptions | undefined, graph: string): boolean {
  return graph.startsWith(ATOMIC_GRAPH_REPLACE_STAGING_PREFIX)
    && (options as { [guardStage]?: string } | undefined)?.[guardStage] === graph;
}

export async function withBoundedGraphGuards<T>(
  store: TripleStore, source: readonly AtomicWriteGuard[], apply: (guards: AtomicWriteGuard[]) => Promise<T>,
): Promise<T> {
  const stages: string[] = [];
  const guards: AtomicWriteGuard[] = [];
  let remaining = inlineBudget;
  try {
    for (const guard of source) {
      // Blank labels require the inline isomorphism check. They cannot
      // be compared across SPARQL requests or independent graphs.
      if (guard.kind !== 'graph' || !guard.quads.length ||
          guard.quads.some(q => q.subject.startsWith('_:') || q.object.startsWith('_:'))) {
        guards.push(guard);
        continue;
      }
      const size = (q: Quad) => 32 + Buffer.byteLength(q.subject) + Buffer.byteLength(q.predicate) + Buffer.byteLength(q.object);
      const bytes = guard.quads.reduce((sum, q) => sum + size(q), 0);
      if (bytes <= remaining) {
        remaining -= bytes;
        guards.push(guard);
        continue;
      }
      const stage = ATOMIC_GRAPH_REPLACE_STAGING_PREFIX + randomUUID();
      stages.push(stage);
      const options = { writtenGraphs: [stage], [guardStage]: stage };
      // Stage the previously verified snapshot, never a new read of live
      // data. Format the stored terms exactly as the inline guard would.
      for (let i = 0; i < guard.quads.length;) {
        let n = 0;
        const start = i;
        while (i < guard.quads.length && n < chunkBudget) n += size(guard.quads[i++]!);
        const update = 'INSERT DATA { ' + formatGraphBlock(stage, guard.quads.slice(start, i)) + ' }';
        if (Buffer.byteLength(update) > ATOMIC_ASSET_GROUP_MAX_UPDATE_BYTES ||
            !await tryUpdateWithTouchedGraphs(store, update, [stage], options)) {
          throw new Error('Atomic source staging unavailable');
        }
      }
      guards.push({ kind: 'staged-graph', graph: guard.graph, stage, size: guard.quads.length });
    }
    return await apply(guards);
  } finally {
    await Promise.all(stages.map(async stage => {
      const options: QueryOptions & { [guardStage]: string } = { [guardStage]: stage };
      // Cleanup is idempotent. A transport failure here cannot undo a
      // committed archive or replace the error from the original write.
      try { await store.dropGraph(stage, options); }
      catch {
        try { await store.dropGraph(stage, options); }
        catch { console.warn('Could not remove temporary assertion guard graph', stage); }
      }
    }));
  }
}
