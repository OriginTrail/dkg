import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { include: [ 'test/sync-responder-cut-answers.test.ts', 'test/sync-responder-page-ends.test.ts', ], testTimeout: 120_000, hookTimeout: 120_000, maxWorkers: 1 } });
