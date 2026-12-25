import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

/**
 * Publishing when something goes wrong: the first write and the first publish
 * of a graph, the publish queue without funds and across a restart, a
 * transaction that is mined late or while its node is down, and Cores whose
 * Blazegraph stops answering.
 *
 * Standalone config (out of the root vitest projects): it needs a running
 * devnet, stops the chain's mining for up to a minute at a time, pauses the
 * devnet's Blazegraph container and adds a seventh node for a while, so it
 * runs alone. Everything is put back at the end.
 *
 * Preconditions:
 *   pnpm run build
 *   DEVNET_ENABLE_PUBLISHER=1 ./scripts/devnet.sh start 6
 *
 * Run via: `pnpm test:devnet:publish-under-trouble` (10 to 15 minutes)
 *
 * The two Blazegraph tests need Docker, as the devnet itself does for nodes 3
 * and 4. Without it they are reported as skipped with "NOT RUN" and the
 * reason; with DKG_REQUIRE_ALL_STORES=1 they fail instead. Set
 * HARDHAT_BLOCK_INTERVAL_MS and DEVNET_DOCKER_NAME_PREFIX here as for the
 * devnet, when they were set there.
 */
export default defineConfig({
  test: {
    include: [resolve(import.meta.dirname, 'automated.test.ts').replace(/\\/g, '/')],
    testTimeout: 600_000,
    hookTimeout: 420_000,
    pool: 'forks',
    sequence: { concurrent: false },
    globals: false,
  },
  resolve: {
    modules: [resolve(import.meta.dirname, '../../node_modules'), 'node_modules'],
  },
});
