import { defineConfig } from 'vitest/config';

export default defineConfig({
  // On a busy CI machine a test of 2 s can take more than the usual 5 s.
  test: { allowOnly: false, testTimeout: 30_000, include: ['test/**/*.test.ts'] },
});
