import { defineConfig } from 'vitest/config';
import { monacoAssetsPlugin } from './monaco-workers.js';
import { coverageForPackage } from '../../vitest.coverage';

export default defineConfig({
  plugins: [monacoAssetsPlugin()],
  test: {
    allowOnly: false,
    // On a busy CI machine a test of 2 s can take more than the usual 5 s.
    testTimeout: 30_000,
    include: ['test/**/*.test.ts'],
    coverage: coverageForPackage('node-ui'),
  },
});
