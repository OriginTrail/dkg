import { defineConfig } from 'vitest/config';

export default defineConfig({ test: { include: ['test/zz-moving-rows.test.ts'], testTimeout: 600_000, hookTimeout: 120_000, maxWorkers: 1 } });
