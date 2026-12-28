// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import {
  buildCursorContextGraphRegistryScanPlan, buildPublicContextGraphRegistryScanPlan,
  legacyChainListScanOptions, normalizeContextGraphRegistryDiscoveryScan,
  normalizeContextGraphRegistryPageBudget,
} from '../src/context-graph-registry-scan-policy.js';
import type { ContextGraphChainScanOptions, ContextGraphRegistryScanOptions } from '../src/chain-adapter.js';

describe('canonical registry scan compatibility', () => {
  it.each([
    [{ incremental: true, pageBudget: 3 }, { mode: 'incremental', pageBudget: 3 }],
    [{ seedIncrementalWatermark: true }, { mode: 'seedFull' }],
    [{ seedIncrementalWatermark: true, resumeFromCursor: true, pageBudget: 2 }, { mode: 'seedFromCursor', pageBudget: 2 }],
  ] as const)('gives a legacy alias and its canonical cursor mode the same execution policy', (legacy, canonical) => {
    expect(normalizeContextGraphRegistryDiscoveryScan(legacy)).toEqual(canonical);
    expect(buildPublicContextGraphRegistryScanPlan(undefined, legacy)).toEqual(buildCursorContextGraphRegistryScanPlan(canonical));
    expect(legacyChainListScanOptions(canonical)).toEqual(legacy);
  });

  it('keeps stateless list/fromBlock separate from cursor-backed scans', () => {
    expect(buildPublicContextGraphRegistryScanPlan(undefined, {})).toEqual({ mode: 'listAll' });
    expect(buildPublicContextGraphRegistryScanPlan(10, { incremental: true })).toEqual({ mode: 'explicitFromBlock' });
    expect(() => buildPublicContextGraphRegistryScanPlan(undefined, { mode: 'incremental' } as unknown as ContextGraphChainScanOptions))
      .toThrow('accepts only listAll or legacy boolean scan options');
    expect(() => buildPublicContextGraphRegistryScanPlan(10, { incremental: true, seedIncrementalWatermark: true } as ContextGraphChainScanOptions))
      .toThrow('cannot be both incremental and a watermark seed');
  });

  it.each([undefined, 0, -1, NaN, Infinity])('preserves invalid page-budget fallback for %s', value => {
    expect(normalizeContextGraphRegistryPageBudget(value)).toBeUndefined();
    expect(buildCursorContextGraphRegistryScanPlan({ mode: 'repair', pageBudget: value as number }))
      .toEqual({ mode: 'repair', pageBudget: 1, minimumIntervalMs: 86_400_000 });
  });

  it('floors valid execution budgets while preserving legacy custom-adapter input', () => {
    const request = normalizeContextGraphRegistryDiscoveryScan({ incremental: true, pageBudget: 2.9 });
    expect(legacyChainListScanOptions(request)).toEqual({ incremental: true, pageBudget: 2.9 });
    expect(buildPublicContextGraphRegistryScanPlan(undefined, legacyChainListScanOptions(request))).toEqual({ mode: 'incremental', pageBudget: 2 });
    expect(buildCursorContextGraphRegistryScanPlan({ mode: 'seedLiveTail', pageBudget: 2.9 })).toEqual({ mode: 'seedLiveTail', pageBudget: 2 });
    expect(buildCursorContextGraphRegistryScanPlan({ mode: 'repair', pageBudget: 3.9, minimumIntervalMs: 0.9 }))
      .toEqual({ mode: 'repair', pageBudget: 3, minimumIntervalMs: 0 });
    expect(() => buildCursorContextGraphRegistryScanPlan({ mode: 'unknown' } as unknown as ContextGraphRegistryScanOptions)).toThrow('Unsupported');
  });
});
