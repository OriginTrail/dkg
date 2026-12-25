import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

/**
 * Members of a private graph who were away: shares, approvals and updates
 * they missed, and what a removed member no longer gets.
 *
 * Standalone config (out of the root vitest projects): it needs a running
 * devnet, stops and starts nodes 5 and 6 and adds a seventh node for a while,
 * so it runs alone. All nodes run again at the end, and the seventh is gone.
 *
 * Preconditions:
 *   pnpm run build
 *   ./scripts/devnet.sh start 6
 *
 * Run via: `pnpm test:devnet:absent-member` (about 10 minutes)
 */
export default defineConfig({
  test: {
    include: [resolve(import.meta.dirname, 'automated.test.ts').replace(/\\/g, '/')],
    testTimeout: 900_000,
    hookTimeout: 420_000,
    pool: 'forks',
    sequence: { concurrent: false },
    globals: false,
  },
  resolve: {
    modules: [resolve(import.meta.dirname, '../../node_modules'), 'node_modules'],
  },
});
