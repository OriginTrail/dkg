import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

/**
 * ~10 minute devnet gate: edge CGs, 20 KAs (WM/SWM/VM), greenfield updates,
 * conviction staking, random sampling, and who gets the data of a private CG.
 *
 * Preconditions:
 *   pnpm run build
 *   ./scripts/devnet.sh clean && ./scripts/devnet.sh start 6
 *
 * Run: pnpm test:devnet:rich-scenario
 */
export default defineConfig({
  test: {
    include: ['automated', 'private-graph'].map((file) => resolve(import.meta.dirname, `${file}.test.ts`)),
    testTimeout: 600_000,
    hookTimeout: 240_000,
    pool: 'forks',
    fileParallelism: false,
    sequence: { concurrent: false },
    globals: false,
  },
});
