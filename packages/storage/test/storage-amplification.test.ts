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
    expect(result.compactionRecovery.snapshotReplaced).toBe(true);
    expect(result.compactionRecovery.recoveredTripleCount).toBe(25 * 9);
    expect(result.compactionRecovery.steadyStateBytes).toBeGreaterThan(0);
    expect(result.peakDirectoryBytes).toBeGreaterThan(terminal.physicalBytes);
    sizes.push(Number((terminal.physicalBytes / 25).toFixed(2)));
  }
  expect(report.capacityGuidance.bytesPerRetainedAsset).toEqual({
    minimumObserved: Math.min(...sizes), maximumObserved: Math.max(...sizes), scenarios: 2,
  });
});

it('accounts for the maximum VM stage without a variadic call', () => {
  const totals = new URL('../../../bench/storage-amplification-totals.mjs', import.meta.url);
  const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { LogicalTotals } from ${JSON.stringify(totals.href)};
    const totals = new LogicalTotals();
    const row = { subject: 'urn:s', predicate: 'urn:p', object: '"value"', graph: 'urn:g' };
    totals.add([row]);
    totals.add(Array(300_000).fill(row));
    console.log(JSON.stringify([totals.logicalTriples, totals.terms.size, totals.logicalBytes]));
  `], { encoding: 'utf8' });
  expect(JSON.parse(output)).toEqual([300_001, 4, 300_001 * Buffer.byteLength('<urn:s> <urn:p> "value" <urn:g> .\n')]);
}, 30_000);
