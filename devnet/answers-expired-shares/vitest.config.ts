import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

/**
 * Shares expire on every kind of store, published assets stay (README.md).
 *
 * Preconditions: a devnet of its own, because every share on it expires.
 * Without Docker, or without the Oxigraph image, some stores are NOT RUN:
 *
 *   docker pull oxigraph/oxigraph:latest
 *   ./scripts/devnet.sh start 6
 *
 * Run via: `pnpm test:devnet:answers-expired-shares`
 */
export default defineConfig({
  test: {
    include: [resolve(import.meta.dirname, 'automated.test.ts').replace(/\\/g, '/')],
    testTimeout: 420_000,
    hookTimeout: 300_000,
    pool: 'forks',
    fileParallelism: false,
    sequence: { concurrent: false },
    globals: false,
  },
});
