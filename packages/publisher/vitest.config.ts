import { hardhatTestEnvironment } from '../../scripts/lib/hardhat-test-env.mjs';
import { defineConfig } from 'vitest/config';
import { coverageForPackage } from '../../vitest.coverage';

const hardhatEnv = hardhatTestEnvironment();

export default defineConfig({
  test: {
    allowOnly: false,
    include: ['test/**/*.test.ts'],
    // This one runs on a real chain in evm-integration.yml, by the list in scripts/ci/evm-test-scopes.mjs.
    exclude: ['test/publisher-evm-e2e.test.ts'],
    testTimeout: 120_000,
    // The usual 10 s are short for a hook that starts a node, on a busy CI machine.
    hookTimeout: 60_000,
    globalSetup: ['../chain/test/hardhat-global-setup.ts'],
    maxWorkers: 1,
    env: hardhatEnv,
    coverage: coverageForPackage('publisher'),
  },
});
