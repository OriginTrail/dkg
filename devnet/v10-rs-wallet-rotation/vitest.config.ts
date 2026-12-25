import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

/**
 * V10 Random Sampling — operational-wallet rotation, end-to-end on a live devnet.
 *
 * Standalone config (kept out of the root vitest projects list): it needs a
 * live 6-node devnet and mines that devnet's chain from one proof period to
 * the next.
 *
 * Run via: `pnpm test:devnet:v10-rs-wallet-rotation`.
 * Preconditions: `./scripts/devnet.sh start 6` running.
 */
export default defineConfig({
  test: {
    include: [resolve(import.meta.dirname, 'automated.test.ts')],
    testTimeout: 360_000,
    hookTimeout: 600_000,
    pool: 'forks',
    sequence: { concurrent: false },
    globals: false,
  },
  resolve: {
    modules: [resolve(import.meta.dirname, '../../node_modules'), 'node_modules'],
  },
});
