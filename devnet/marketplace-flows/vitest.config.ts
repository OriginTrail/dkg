import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

/**
 * The marketplace (OT-RFC-27) end to end on devnet nodes: a seller adds
 * services, buyers fund from a wallet and from an account, call through their
 * gateways, and the receipts land and settle; then restarts.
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
    include: [resolve(import.meta.dirname, 'automated.test.ts').replace(/\\/g, '/')],
    testTimeout: 1_200_000,
    hookTimeout: 900_000,
    pool: 'forks',
    sequence: { concurrent: false },
    globals: false,
  },
  resolve: {
    modules: [resolve(import.meta.dirname, '../../node_modules'), 'node_modules'],
  },
});
