import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    allowOnly: false,
    include: [
      'test/async-lift-primary-persistence.blazegraph.integration.test.ts',
      // These run on Oxigraph in the unit lane and here once more on Blazegraph.
      'test/assertion-read-author.test.ts',
      'test/assertion-pull-from.test.ts',
      'test/unfinished-publishes.test.ts',
      // Live-only suites throw without BLAZEGRAPH_TEST_URL, so they live outside test/ (the default config globs it) and are listed here and in test-policy/test-routes.json.
      'test-live/**/*.blazegraph.test.ts',
    ],
    env: { DKG_REQUIRE_BLAZEGRAPH: '1' },
    testTimeout: 60_000,
    maxWorkers: 1,
  },
});
