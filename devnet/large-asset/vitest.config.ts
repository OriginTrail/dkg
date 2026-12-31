import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

/**
 * An asset of 20,000 triples on every kind of store.
 *
 * Standalone config (out of the root vitest projects): it needs a running
 * devnet and measures how long its nodes take, so it runs alone.
 *
 * Preconditions:
 *   pnpm run build
 *   ./scripts/devnet.sh start 6
 *
 * Run via: `pnpm test:devnet:large-asset` (about 4 minutes)
 */
export default defineConfig({
  test: {
    include: [resolve(import.meta.dirname, 'automated.test.ts').replace(/\\/g, '/')],
    testTimeout: 900_000,
    hookTimeout: 300_000,
    pool: 'forks',
    sequence: { concurrent: false },
    globals: false,
  },
});
