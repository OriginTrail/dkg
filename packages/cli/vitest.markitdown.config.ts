import { defineConfig } from 'vitest/config';
// The converter that a release ships, built from its pinned versions (`pnpm markitdown:build`); CI runs it in the CLI job.
export default defineConfig({ test: { allowOnly: false, include: ['test-live/document-conversion.test.ts'], testTimeout: 60_000, maxWorkers: 1 } });
