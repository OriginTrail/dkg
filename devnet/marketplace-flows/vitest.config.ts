import { defineConfig } from 'vitest/config';
import { BaseSequencer, type TestSpecification } from 'vitest/node';
import { resolve } from 'node:path';

const here = (file: string): string => resolve(import.meta.dirname, file).replace(/\\/g, '/');

/** The files by name, so automated.test.ts first: vitest's own order puts the one that failed or took longer last time first. */
class ByName extends BaseSequencer {
  async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return [...files].sort((a, b) => (a.moduleId < b.moduleId ? -1 : 1));
  }
}

/**
 * The marketplace (OT-RFC-27) end to end on devnet nodes: a seller adds
 * services, buyers fund from a wallet and from an account, call through their
 * gateways, and the receipts land and settle; then restarts
 * (automated.test.ts). Then a buyer adds funds and changes its plan, and a
 * seller changes its price, pauses and resumes (plans-and-prices.test.ts).
 *
 * The files run one after the other, in one order: both restart nodes and move
 * the one chain's clock. The second needs nothing of the first, so it means
 * the same after a red one, and each can run alone (its name after the command).
 *
 * Standalone config (out of the root vitest projects): it needs a running
 * devnet, restarts nodes and moves the chain's clock, so it runs alone.
 *
 * Run via: `pnpm test:devnet:marketplace-flows`
 *
 * Preconditions:
 *   pnpm run build && ./scripts/devnet.sh start 6
 */
export default defineConfig({
  test: {
    include: [here('automated.test.ts'), here('plans-and-prices.test.ts')],
    fileParallelism: false,
    testTimeout: 1_200_000,
    hookTimeout: 900_000,
    pool: 'forks',
    sequence: { concurrent: false, sequencer: ByName },
    globals: false,
  },
});
