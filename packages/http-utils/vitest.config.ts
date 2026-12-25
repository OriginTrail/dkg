import { coverageForPackage } from '../../vitest.coverage';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    allowOnly: false,
    coverage: coverageForPackage('http-utils'),
    // On a busy CI machine a test of 2 s can take more than the usual 5 s.
    testTimeout: 30_000,
    include: ['test/**/*.test.ts'],
  },
});
