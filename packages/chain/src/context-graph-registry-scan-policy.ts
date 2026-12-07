// SPDX-License-Identifier: Apache-2.0
import type { ContextGraphChainScanOptions, ContextGraphRegistryScanOptions } from './chain-adapter.js';

interface RegistryModeInput {
  mode?: string;
  incremental?: boolean;
  seedIncrementalWatermark?: boolean;
  resumeFromCursor?: boolean;
}

function normalizeRegistryMode(options: RegistryModeInput, surface: 'list' | 'discovery'): string {
  const legacy = [options.incremental, options.seedIncrementalWatermark, options.resumeFromCursor];
  if (options.mode !== undefined && legacy.some(value => value !== undefined)) {
    throw new Error(`Context graph ${surface} mode cannot be combined with legacy scan flags`);
  }
  if (options.incremental === true && options.seedIncrementalWatermark === true) {
    throw new Error(`Context graph ${surface} cannot be both incremental and a watermark seed`);
  }
  if (options.resumeFromCursor === true && options.seedIncrementalWatermark !== true) {
    throw new Error('resumeFromCursor requires seedIncrementalWatermark');
  }
  if (options.mode !== undefined) return options.mode;
  if (options.incremental === true) return 'incremental';
  if (options.seedIncrementalWatermark === true) return options.resumeFromCursor === true ? 'seedFromCursor' : 'seedFull';
  return 'listAll';
}

/** Only the cursor-backed modes that stop at a page budget may carry one. */
export type ContextGraphRegistryLiveScanPlan =
  | { mode: 'explicitFromBlock' | 'listAll' | 'seedFull'; pageBudget?: undefined }
  | { mode: 'incremental' | 'seedFromCursor' | 'seedLiveTail'; pageBudget?: number };

type ContextGraphRegistryLiveScanMode = ContextGraphRegistryLiveScanPlan['mode'];

interface ContextGraphRegistryLiveScanPolicy {
  /** Start from the durable watermark when one exists. */
  readonly resumesFromWatermark: boolean;
  /** Own the watermark for the scan and advance it as pages are acknowledged. */
  readonly persistsWatermark: boolean;
  /** Save the watermark at head + 1 when the scan starts beyond the head. */
  readonly seedsWatermarkAtEnd: boolean;
  /** Report a page that fails after earlier pages as a partial scan carrying that prefix. */
  readonly allowsPartialFailure: boolean;
}

export type ContextGraphRegistryRepairScanPlan = {
  mode: 'repair';
  pageBudget: number;
  minimumIntervalMs: number;
};

export type ContextGraphRegistryScanPlan =
  | ContextGraphRegistryLiveScanPlan
  | ContextGraphRegistryRepairScanPlan;

const CONTEXT_GRAPH_REGISTRY_REPAIR_MINIMUM_INTERVAL_MS = 24 * 60 * 60 * 1_000;

export function normalizeContextGraphRegistryPageBudget(value: number | undefined): number | undefined {
  return Number.isFinite(value) && (value ?? 0) >= 1
    ? Math.floor(value ?? 0)
    : undefined;
}

const STATELESS_LIVE_SCAN_POLICY: ContextGraphRegistryLiveScanPolicy = {
  resumesFromWatermark: false,
  persistsWatermark: false,
  seedsWatermarkAtEnd: false,
  allowsPartialFailure: false,
};

/**
 * The scan policy of every live mode, in one place, so the page loop reads
 * named decisions instead of comparing modes. `Record` over the mode union
 * makes a new mode a compile error until its policy is stated here: no mode
 * picks up watermark persistence or partial-failure tolerance by default.
 */
export const CONTEXT_GRAPH_REGISTRY_LIVE_SCAN_POLICY: Readonly<Record<
  ContextGraphRegistryLiveScanMode,
  ContextGraphRegistryLiveScanPolicy
>> = {
  explicitFromBlock: STATELESS_LIVE_SCAN_POLICY,
  listAll: STATELESS_LIVE_SCAN_POLICY,
  incremental: {
    resumesFromWatermark: true,
    persistsWatermark: true,
    seedsWatermarkAtEnd: false,
    allowsPartialFailure: true,
  },
  seedFull: {
    resumesFromWatermark: false,
    persistsWatermark: true,
    seedsWatermarkAtEnd: true,
    allowsPartialFailure: true,
  },
  seedFromCursor: {
    resumesFromWatermark: true,
    persistsWatermark: true,
    seedsWatermarkAtEnd: true,
    allowsPartialFailure: true,
  },
  seedLiveTail: {
    resumesFromWatermark: false,
    persistsWatermark: true,
    seedsWatermarkAtEnd: true,
    allowsPartialFailure: true,
  },
};

export function buildPublicContextGraphRegistryScanPlan(
  fromBlock: number | undefined,
  options: ContextGraphChainScanOptions | undefined,
): ContextGraphRegistryLiveScanPlan {
  const runtimeOptions = options as
    | (ContextGraphChainScanOptions & RegistryModeInput & { pageBudget?: number })
    | undefined;
  const mode = normalizeRegistryMode(runtimeOptions ?? {}, 'list');

  if (fromBlock !== undefined) {
    return { mode: 'explicitFromBlock' };
  }

  if (runtimeOptions?.mode === undefined) {
    if (mode === 'incremental' || mode === 'seedFromCursor') {
      return { mode, pageBudget: normalizeContextGraphRegistryPageBudget(runtimeOptions?.pageBudget) };
    }
    if (mode === 'seedFull') return { mode };
  }

  if (mode !== undefined && mode !== 'listAll') {
    throw new Error(
      'listContextGraphsFromChain accepts only listAll or legacy boolean scan options; ' +
      'use scanContextGraphRegistryPages for cursor-backed daemon scans.',
    );
  }

  return { mode: 'listAll' };
}

export function buildCursorContextGraphRegistryScanPlan(
  options: ContextGraphRegistryScanOptions,
): ContextGraphRegistryScanPlan {
  if (options.mode === 'incremental') {
    return { mode: 'incremental', pageBudget: normalizeContextGraphRegistryPageBudget(options.pageBudget) };
  }

  if (options?.mode === 'seedFull') {
    return { mode: 'seedFull' };
  }

  if (options?.mode === 'seedFromCursor') {
    return { mode: 'seedFromCursor', pageBudget: normalizeContextGraphRegistryPageBudget(options.pageBudget) };
  }

  if (options?.mode === 'seedLiveTail') {
    return { mode: 'seedLiveTail', pageBudget: normalizeContextGraphRegistryPageBudget(options.pageBudget) };
  }

  if (options?.mode === 'repair') {
    return {
      mode: 'repair',
      pageBudget: normalizeContextGraphRegistryPageBudget(options.pageBudget) ?? 1,
      minimumIntervalMs: Number.isFinite(options.minimumIntervalMs)
        && (options.minimumIntervalMs ?? -1) >= 0
        ? Math.floor(options.minimumIntervalMs ?? 0)
        : CONTEXT_GRAPH_REGISTRY_REPAIR_MINIMUM_INTERVAL_MS,
    };
  }

  const exhaustive: never = options;
  throw new Error(`Unsupported ContextGraphNameRegistry scan mode: ${JSON.stringify(exhaustive)}`);
}

type DiscoveryScanMode = ContextGraphRegistryScanOptions['mode'] | 'listAll';

/**
 * Public discovery options retain the historical boolean aliases, but a
 * caller must choose either those aliases or the canonical mode. The agent
 * converts this boundary shape once before entering its scan machinery.
 */
export type ContextGraphRegistryDiscoveryOptions = {
  signal?: AbortSignal;
  throwOnChainScanFailure?: boolean;
  pageBudget?: number;
  minimumIntervalMs?: number;
} & (
  | {
      mode: DiscoveryScanMode;
      incremental?: never;
      seedIncrementalWatermark?: never;
      resumeFromCursor?: never;
    }
  | {
      mode?: never;
      incremental?: boolean;
      seedIncrementalWatermark?: boolean;
      resumeFromCursor?: boolean;
    }
);

export type ContextGraphRegistryDiscoveryScan = { mode: 'listAll' } | ContextGraphRegistryScanOptions;

export function normalizeContextGraphRegistryDiscoveryScan(
  options: ContextGraphRegistryDiscoveryOptions,
): ContextGraphRegistryDiscoveryScan {
  const mode = normalizeRegistryMode(options, 'discovery');

  if (mode === 'repair') {
    return {
      mode: 'repair',
      pageBudget: options.pageBudget ?? 1,
      ...(options.minimumIntervalMs !== undefined
        ? { minimumIntervalMs: options.minimumIntervalMs }
        : {}),
    };
  }
  if (mode === 'seedLiveTail') {
    return {
      mode: 'seedLiveTail',
      ...(options.pageBudget !== undefined ? { pageBudget: options.pageBudget } : {}),
    };
  }
  if (mode === 'incremental') {
    return {
      mode: 'incremental',
      ...(options.pageBudget !== undefined ? { pageBudget: options.pageBudget } : {}),
    };
  }
  if (mode === 'seedFull') return { mode: 'seedFull' };
  if (mode === 'seedFromCursor') {
    return {
      mode: 'seedFromCursor',
      ...(options.pageBudget !== undefined ? { pageBudget: options.pageBudget } : {}),
    };
  }
  if (mode === 'listAll') return { mode: 'listAll' };

  return { mode: 'listAll' };
}

/** Translate canonical modes only when an older chain adapter is used. */
export function legacyChainListScanOptions(
  scan: ContextGraphRegistryDiscoveryScan,
): ContextGraphChainScanOptions | undefined {
  switch (scan.mode) {
    case 'listAll':
    case 'seedLiveTail':
    case 'repair':
      return undefined;
    case 'incremental':
      return {
        incremental: true,
        ...(scan.pageBudget !== undefined ? { pageBudget: scan.pageBudget } : {}),
      };
    case 'seedFull':
      return { seedIncrementalWatermark: true };
    case 'seedFromCursor':
      return {
        seedIncrementalWatermark: true,
        resumeFromCursor: true,
        ...(scan.pageBudget !== undefined ? { pageBudget: scan.pageBudget } : {}),
      };
  }
}
