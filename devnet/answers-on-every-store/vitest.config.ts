import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

const file = (name: string): string => resolve(import.meta.dirname, name).replace(/\\/g, '/');

/**
 * What a reader gets from a node, on every kind of store (README.md).
 *
 * Preconditions: a devnet of its own, because the last step lets every share
 * on it expire. Without Docker, or without the Oxigraph image, some stores are
 * NOT RUN:
 *
 *   docker pull oxigraph/oxigraph:latest
 *   ./scripts/devnet.sh start 6
 *
 * Run via: `pnpm test:devnet:answers-on-every-store`
 */
export default defineConfig({
  test: {
    // The live suite, and the checks of its questions and of its watch, which need no devnet.
    include: [file('questions.test.ts'), file('watch.test.ts'), file('automated.test.ts')],
    testTimeout: 420_000,
    hookTimeout: 300_000,
    pool: 'forks',
    fileParallelism: false,
    sequence: { concurrent: false },
    // The restarts are the only tests that run at the same time: two nodes at once.
    maxConcurrency: 2,
    globals: false,
  },
});
