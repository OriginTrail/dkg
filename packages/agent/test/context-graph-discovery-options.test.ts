import { describe, expect, it, vi } from 'vitest';
import { DKGAgent } from '../src/dkg-agent.js';
import {
  legacyChainListScanOptions,
  selectContextGraphDiscoveryScanner,
  normalizeContextGraphDiscoveryScan,
  type DiscoverContextGraphsFromChainOptions,
} from '../src/context-graph-discovery-options.js';

describe('context graph discovery option compatibility boundary (#1485)', () => {
  it.each([
    [{}, { mode: 'listAll' }],
    [{ incremental: false, seedIncrementalWatermark: false }, { mode: 'listAll' }],
    [{ incremental: true, pageBudget: 3 }, { mode: 'incremental', pageBudget: 3 }],
    [{ seedIncrementalWatermark: true }, { mode: 'seedFull' }],
    [
      { seedIncrementalWatermark: true, resumeFromCursor: true, pageBudget: 2 },
      { mode: 'seedFromCursor', pageBudget: 2 },
    ],
    [{ mode: 'listAll' }, { mode: 'listAll' }],
    [{ mode: 'incremental', pageBudget: 4 }, { mode: 'incremental', pageBudget: 4 }],
    [{ mode: 'seedLiveTail', pageBudget: 4 }, { mode: 'seedLiveTail', pageBudget: 4 }],
    [{ mode: 'repair', pageBudget: 5, minimumIntervalMs: 100 }, { mode: 'repair', pageBudget: 5, minimumIntervalMs: 100 }],
  ])('normalizes %j to one canonical mode', (input, expected) => {
    const scan = normalizeContextGraphDiscoveryScan(
      input as DiscoverContextGraphsFromChainOptions,
    );
    expect(scan).toEqual(expected);
  });

  it.each([
    [{ mode: 'listAll', incremental: false }],
    [{ mode: 'seedFull', seedIncrementalWatermark: true }],
    [{ incremental: true, seedIncrementalWatermark: true }],
    [{ resumeFromCursor: true }],
    [{ seedIncrementalWatermark: false, resumeFromCursor: true }],
    [{ incremental: true, resumeFromCursor: true }],
  ])('rejects ambiguous legacy and canonical shapes: %j', (input) => {
    expect(() => normalizeContextGraphDiscoveryScan(
      input as unknown as DiscoverContextGraphsFromChainOptions,
    )).toThrow();
  });

  it.each([
    [{ mode: 'incremental', pageBudget: 3 }, { incremental: true, pageBudget: 3 }],
    [{ mode: 'seedFull' }, { seedIncrementalWatermark: true }],
    [
      { mode: 'seedFromCursor', pageBudget: 2 },
      { seedIncrementalWatermark: true, resumeFromCursor: true, pageBudget: 2 },
    ],
    [{ mode: 'seedLiveTail', pageBudget: 2 }, undefined],
    [{ mode: 'listAll' }, undefined],
  ])('translates %j only for a legacy adapter', (scan, expected) => {
    expect(legacyChainListScanOptions(scan as never)).toEqual(expected);
  });

  it('rejects ambiguous repair options before dispatching repair chain I/O', async () => {
    const repairContextGraphRegistryNormalized = vi.fn();
    const discoverContextGraphsFromChainInternal = vi.fn();

    await expect(DKGAgent.prototype.discoverContextGraphsFromChain.call({
      repairContextGraphRegistryNormalized,
      discoverContextGraphsFromChainInternal,
    }, {
      mode: 'repair',
      incremental: true,
      pageBudget: 1,
    } as unknown as DiscoverContextGraphsFromChainOptions)).rejects.toThrow(
      'Context graph discovery mode cannot be combined with legacy scan flags',
    );

    expect(repairContextGraphRegistryNormalized).not.toHaveBeenCalled();
    expect(discoverContextGraphsFromChainInternal).not.toHaveBeenCalled();
  });
});


describe('chain scanner selection', () => {
  const listContextGraphsFromChain = async () => [];
  const scanContextGraphRegistryPages = async function* () {};

  it.each(['incremental', 'seedFull', 'seedFromCursor', 'seedLiveTail', 'repair'] as const)(
    'prefers the paged scanner for %s when both adapters exist', (mode) => {
      const scan = normalizeContextGraphDiscoveryScan({ mode, pageBudget: 2 });
      expect(selectContextGraphDiscoveryScanner(scan, {
        listContextGraphsFromChain, scanContextGraphRegistryPages,
      })).toEqual({ kind: 'pages', scan });
    },
  );

  it.each(['seedLiveTail', 'repair'] as const)('does not turn %s into a legacy full scan', (mode) => {
    expect(selectContextGraphDiscoveryScanner(
      normalizeContextGraphDiscoveryScan({ mode }), { listContextGraphsFromChain },
    )).toEqual({ kind: 'unsupported', method: 'scanContextGraphRegistryPages' });
  });

  it('preserves the bounded legacy cursor fallback', () => {
    expect(selectContextGraphDiscoveryScanner({ mode: 'seedFromCursor', pageBudget: 2 }, {
      listContextGraphsFromChain,
    })).toEqual({ kind: 'list', options: {
      seedIncrementalWatermark: true, resumeFromCursor: true, pageBudget: 2,
    } });
  });

  it('requires the explicit list capability for listAll', () => {
    expect(selectContextGraphDiscoveryScanner({ mode: 'listAll' }, {
      scanContextGraphRegistryPages,
    })).toEqual({ kind: 'unsupported', method: 'listContextGraphsFromChain' });
    expect(selectContextGraphDiscoveryScanner({ mode: 'listAll' }, {
      listContextGraphsFromChain, scanContextGraphRegistryPages,
    })).toEqual({ kind: 'list' });
  });
});
