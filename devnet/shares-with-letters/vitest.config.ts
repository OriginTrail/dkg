import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

/**
 * Shares with é, č and an emoji between a node on Blazegraph and one on
 * Oxigraph, which write such letters in different ways.
 *
 * Standalone config (out of the root vitest projects): it needs a running
 * devnet with Blazegraph, and stops and starts nodes 3 and 5, so it runs
 * alone. Both run again at the end.
 *
 * Preconditions:
 *   pnpm run build
 *   ./scripts/devnet.sh start 6
 *
 * Run via: `pnpm test:devnet:shares-with-letters` (about 10 minutes)
 */
export default defineConfig({
  test: {
    include: [resolve(import.meta.dirname, 'automated.test.ts').replace(/\\/g, '/')],
    testTimeout: 900_000,
    hookTimeout: 900_000,
    pool: 'forks',
    sequence: { concurrent: false },
    globals: false,
  },
});
