import { defineConfig } from 'vitest/config';
// Real Docker and the pinned Blazegraph image; CI runs it in the Blazegraph lane.
export default defineConfig({ test: { allowOnly: false,
  include: ['test-live/blazegraph-docker-out-of-memory.test.ts'], testTimeout: 360_000, hookTimeout: 120_000, maxWorkers: 1 } });
