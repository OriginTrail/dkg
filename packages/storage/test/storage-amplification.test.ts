// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('sizes the complete retained workload after reopening the built adapter', () => {
  const file = fileURLToPath(new URL('../../../bench/storage-amplification.mjs', import.meta.url));
  const report = JSON.parse(execFileSync(process.execPath, [file], {
    env: { ...process.env, DKG_BENCH_AMPLIFICATION_SIZES: '25', DKG_BENCH_AMPLIFICATION_SETTLE_MS: '0' },
    encoding: 'utf8',
  }));
  expect(report.reconciliation).toEqual({ mode: 'disabled', asserted: true });
  expect(report.results).toHaveLength(2);
  const sizes: number[] = [];
  for (const result of report.results) {
    expect(result.measurements).toHaveLength(5);
    const terminal = result.measurements.at(-1);
    expect(terminal.stage).toBe('lifecycle');
    expect(result.compactionRecovery.reopenedTripleCount).toBe(25 * 9);
    expect(result.compactionRecovery.steadyStateBytes).toBeGreaterThan(0);
    expect(result.peakDirectoryBytes).toBeGreaterThan(terminal.physicalBytes);
    sizes.push(Number((terminal.physicalBytes / 25).toFixed(2)));
  }
  expect(report.capacityGuidance.bytesPerRetainedAsset).toEqual({
    minimumObserved: Math.min(...sizes), maximumObserved: Math.max(...sizes), scenarios: 2,
  });
});
