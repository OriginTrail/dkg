import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    allowOnly: false,
    include: [
      'test-live/**/*.blazegraph.test.ts',
      // These run on Oxigraph in the unit lane and here once more on Blazegraph.
      'test/large-asset-pages.test.ts',
      'test/context-graph-lifecycle-cache.test.ts',
      'test/storage-ack-copy-cleanup-writer.test.ts',
    ],
    env: { DKG_REQUIRE_BLAZEGRAPH: '1' },
    testTimeout: 30_000,
    maxWorkers: 1,
  },
});
