import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

/** A trial, not a suite: runs paused-seller.trial.test.ts alone, and prints as it goes. */
export default defineConfig({
  test: {
    include: [resolve(import.meta.dirname, 'paused-seller.trial.test.ts').replace(/\\/g, '/')],
    testTimeout: 600_000,
    hookTimeout: 600_000,
    pool: 'forks',
    fileParallelism: false,
    disableConsoleIntercept: true,
    globals: false,
  },
});
