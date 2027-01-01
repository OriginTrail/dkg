// SPDX-License-Identifier: Apache-2.0
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { LogicalTotals } from '../../../bench/storage-amplification-totals.mjs';

it('sizes the complete retained workload after reopening the built adapter', () => {
  const file = fileURLToPath(new URL('../../../bench/storage-amplification.mjs', import.meta.url));
  const report = JSON.parse(execFileSync(process.execPath, [file], {
    env: { ...process.env, DKG_BENCH_AMPLIFICATION_SIZES: '25', DKG_BENCH_AMPLIFICATION_SETTLE_MS: '0' },
    encoding: 'utf8',
  }));
  expect(report.reconciliation).toEqual({ mode: 'disabled', asserted: true });
  expect(report.results).toHaveLength(2);
  const sizes: number[] = [];
  expect(report.results.map((result: { cardinality: string }) => result.cardinality).sort()).toEqual([
    'repeated-vocabulary', 'unique-predicates-and-literals',
  ]);
  for (const result of report.results) {
    expect(result.measurements).toHaveLength(5);
    const terminal = result.measurements.at(-1);
    expect(terminal.stage).toBe('lifecycle');
    // 25 subjects per graph, one graph per stage, plus predicate/object pairs.
    expect(terminal.uniqueTerms).toBe(25 * 5 + 5 + 2 * (result.cardinality === 'repeated-vocabulary' ? 3 : 225));
    let previous = 0;
    let cumulative = 0;
    for (const stage of result.measurements) {
      cumulative += stage.physicalBytes;
      expect(stage.cumulativeFlushBytes).toBe(cumulative);
      expect(stage.transientPeakBytes).toBe(previous + stage.physicalBytes);
      expect(stage.writeAmplification).toBe(Number((cumulative / stage.logicalBytes).toFixed(4)));
      previous = stage.physicalBytes;
    }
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
  const totals = new LogicalTotals();
  const row = { subject: 'urn:s', predicate: 'urn:p', object: '"value"', graph: 'urn:g' };
  totals.add([row]);
  totals.add(Array(300_000).fill(row));
  expect(totals.logicalTriples).toBe(300_001);
  expect(totals.terms.size).toBe(4);
  expect(totals.logicalBytes).toBe(300_001 * Buffer.byteLength('<urn:s> <urn:p> "value" <urn:g> .\n'));
}, 30_000);
