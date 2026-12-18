import { BlazegraphStore, SparqlHttpStore } from '../../packages/storage/dist/index.js';
import { unrelatedGraphNames } from '../../packages/query/test-live/large-catalog-fixture.ts';

/** Use the same serialization, deadlines and failure handling as node storage. */
export function openLargeCatalogStore(kind, url) {
  if (kind === 'blazegraph') return new BlazegraphStore(url, { timeout: 300_000 });
  if (kind === 'oxigraph-server') {
    const base = url.replace(/\/+$/, '');
    return new SparqlHttpStore({ queryEndpoint: `${base}/query`, updateEndpoint: `${base}/update`, timeout: 300_000 });
  }
  throw new Error(`Unknown store kind: ${kind}`);
}

/** Preserve the fixture's exact graph names and the existing 2,000-graph drop batches. */
export async function removeLargeCatalogGraphs(store) {
  let removed = 0;
  let batch = [];
  const flush = async () => {
    if (!batch.length) return;
    await store.update(batch.map(graph => `DROP SILENT GRAPH <${graph}>`).join(' ;\n'));
    removed += batch.length;
    batch = [];
  };
  for (const graph of unrelatedGraphNames()) {
    batch.push(graph);
    if (batch.length === 2_000) await flush();
  }
  await flush();
  return removed;
}
