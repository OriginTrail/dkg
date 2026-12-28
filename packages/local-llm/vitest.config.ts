import { coverageForPackage } from '../../vitest.coverage';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    allowOnly: false,
    // In CI twelve packages share one machine: a test of 2 s can take more than the usual 5 s there.
    testTimeout: 30_000,
    coverage: coverageForPackage('local-llm'),
    include: ['test/**/*.test.ts', 'benchmark/**/*.test.mjs'],
  },
});
