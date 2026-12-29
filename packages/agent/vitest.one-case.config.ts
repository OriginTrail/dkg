import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { include: [ 'test/zz-texts-in-files.test.ts', ], testTimeout: 120_000, hookTimeout: 120_000, maxWorkers: 1 } });
