import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { workspacePublicQuadsDigest } from '@origintrail-official/dkg-publisher';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { createSharedMemorySnapshotMaterializer } from '../src/sync/requester/swm-snapshot-materializer.js';

beforeEach(() => {
  // A paused runner must not expire an entry between two passes; expiry has its own test.
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// Isolate the revision memo. No disk, transport, or persisted-witness shortcut.
function fixture(graphs: number, rows: number) {
  vi.stubEnv('DKG_SWM_MATERIALIZATION_WITNESS', '0');
  const data = new Map<string, Quad[]>();
  const descriptors = Array.from({ length: graphs }, (_, n) => {
    const assertionGraph = `urn:asset:${n}`;
    const quads = Array.from({ length: rows }, (_, i) => ({
      graph: '', subject: `urn:s:${n}:${i}`, predicate: 'urn:name', object: `"${i}"`,
    }));
    data.set(assertionGraph, quads);
    return { assertionGraph, publicQuadsCount: rows, publicQuadsDigest: workspacePublicQuadsDigest(quads) };
  });
  return function run(allWriters: boolean) {
    const stats = { count: 0, construct: 0, quads: 0 };
    const revision = vi.fn(() => ({ generation: 1, stable: true }));
    const store = {
      writeRevisionCoverage: allWriters ? 'all-writers' : 'process-local',
      getWriteRevision: revision,
      async query(query: string) {
        const graph = /GRAPH <([^>]+)>/.exec(query)?.[1];
        const quads = graph && data.get(graph);
        if (!quads) throw new Error(query);
        if (query.startsWith('SELECT (COUNT')) {
          stats.count++;
          return { type: 'bindings', bindings: [{ n: String(quads.length) }] };
        }
        if (!query.startsWith('CONSTRUCT')) throw new Error(query);
        stats.construct++;
        stats.quads += quads.length;
        return { type: 'quads', quads };
      },
    } as unknown as TripleStore;
    const reader = createSharedMemorySnapshotMaterializer({
      store, writeLocks: new Map(), invalidateListContextGraphsCache: () => {},
    });
    async function pass() {
      for (const descriptor of descriptors) {
        expect(await reader.isGraphAssetMaterialized(
          descriptor as Parameters<typeof reader.isGraphAssetMaterialized>[0],
        )).toBe(true);
      }
    }
    return { stats, pass, revision };
  };
}

it('uses one probe on a hit, and never retries past an uncertain first revision', async () => {
  const { stats, pass, revision } = fixture(1, 2)(true);
  await pass();
  revision.mockClear();
  await pass();
  expect(revision).toHaveBeenCalledTimes(1);
  revision.mockImplementationOnce(() => { throw new Error('temporarily unavailable'); });
  await pass();
  expect(stats).toEqual({ count: 2, construct: 2, quads: 4 });
});

// Run the full issue workloads explicitly. CI always checks identical read budgets at smaller scale.
const large = process.env.DKG_SWM_BENCHMARK === '1';
it.each([[20, 50000, 4], [10, 10000, 5]])('bounds full reads for %i graphs of up to %i rows over %i passes',
  async (graphs, size, passes) => {
    const rows = large ? size : 20;
    const run = fixture(graphs, rows);
    for (const allWriters of [false, true]) {
      const { pass, stats } = run(allWriters);
      const start = performance.now();
      const cpu = process.cpuUsage();
      for (let i = 0; i < passes; i++) await pass();
      const reads = graphs * (allWriters ? 1 : passes);
      expect(stats).toEqual({ count: reads, construct: reads, quads: reads * rows });
      if (large) console.log(JSON.stringify({ graphs, rows, passes, allWriters, ...stats,
        elapsedMs: Math.round(performance.now() - start), cpu: process.cpuUsage(cpu) }));
    }
  }, 120_000);
