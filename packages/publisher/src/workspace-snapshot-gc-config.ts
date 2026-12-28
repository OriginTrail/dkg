import type { SharedMemoryPublicSnapshotGarbageCollectionConfig } from './workspace-snapshot-store.js';

const GIB = 1024 ** 3;
const DEFAULT_SNAPSHOT_GC_INTERVAL_MS = 5 * 60 * 1_000;
const DEFAULT_SNAPSHOT_GC_TRIGGER_FREE_BYTES = 15 * GIB;
const DEFAULT_SNAPSHOT_GC_TARGET_FREE_BYTES = 25 * GIB;
const DEFAULT_SNAPSHOT_GC_HARD_RESERVE_BYTES = 5 * GIB;
const DEFAULT_SNAPSHOT_GC_MIN_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
const DEFAULT_SNAPSHOT_GC_STALE_TEMP_AGE_MS = 60 * 60 * 1_000;
export const DEFAULT_SNAPSHOT_GC_REFERENCE_FILESYSTEM_BYTES = 75 * GIB;

export interface ResolvedSnapshotGarbageCollectionConfig {
  enabled: boolean;
  scaleDefaultWatermarksToFilesystem: boolean;
  intervalMs: number;
  triggerFreeBytes: number;
  targetFreeBytes: number;
  hardReserveBytes: number;
  minAgeMs: number;
  staleTempAgeMs: number;
  finalizedCleanupEnabled: boolean;
  finalizedRetentionMs: number;
}

export function resolveSnapshotGarbageCollectionConfig(
  config: SharedMemoryPublicSnapshotGarbageCollectionConfig | undefined,
): ResolvedSnapshotGarbageCollectionConfig {
  const enabled = config?.enabled ?? true;
  if (typeof enabled !== 'boolean') {
    throw new Error('sharedMemoryPublicSnapshotStorage.gc.enabled must be a boolean');
  }
  const finalizedCleanupEnabled = config?.finalizedCleanupEnabled ?? false;
  if (typeof finalizedCleanupEnabled !== 'boolean') {
    throw new Error('sharedMemoryPublicSnapshotStorage.gc.finalizedCleanupEnabled must be a boolean');
  }
  const resolved = {
    enabled,
    finalizedCleanupEnabled,
    finalizedRetentionMs: snapshotGcInteger(
      config?.finalizedRetentionMs, 24 * 60 * 60 * 1_000, 'finalizedRetentionMs', 0,
    ),
    scaleDefaultWatermarksToFilesystem: config?.triggerFreeBytes === undefined
      && config?.targetFreeBytes === undefined
      && config?.hardReserveBytes === undefined,
    intervalMs: snapshotGcInteger(
      config?.intervalMs,
      DEFAULT_SNAPSHOT_GC_INTERVAL_MS,
      'intervalMs',
      1,
    ),
    triggerFreeBytes: snapshotGcInteger(
      config?.triggerFreeBytes,
      DEFAULT_SNAPSHOT_GC_TRIGGER_FREE_BYTES,
      'triggerFreeBytes',
      0,
    ),
    targetFreeBytes: snapshotGcInteger(
      config?.targetFreeBytes,
      DEFAULT_SNAPSHOT_GC_TARGET_FREE_BYTES,
      'targetFreeBytes',
      0,
    ),
    hardReserveBytes: snapshotGcInteger(
      config?.hardReserveBytes,
      DEFAULT_SNAPSHOT_GC_HARD_RESERVE_BYTES,
      'hardReserveBytes',
      0,
    ),
    minAgeMs: snapshotGcInteger(
      config?.minAgeMs,
      DEFAULT_SNAPSHOT_GC_MIN_AGE_MS,
      'minAgeMs',
      0,
    ),
    staleTempAgeMs: snapshotGcInteger(
      config?.staleTempAgeMs,
      DEFAULT_SNAPSHOT_GC_STALE_TEMP_AGE_MS,
      'staleTempAgeMs',
      0,
    ),
  };
  if (resolved.targetFreeBytes < resolved.triggerFreeBytes) {
    throw new Error(
      'sharedMemoryPublicSnapshotStorage.gc.targetFreeBytes must be greater than or equal to triggerFreeBytes',
    );
  }
  if (resolved.hardReserveBytes >= resolved.triggerFreeBytes) {
    throw new Error(
      'sharedMemoryPublicSnapshotStorage.gc.hardReserveBytes must be less than triggerFreeBytes',
    );
  }
  return resolved;
}

export function snapshotGarbageCollectionWatermarks(
  config: ResolvedSnapshotGarbageCollectionConfig,
  totalBytes: number,
): Pick<
  ResolvedSnapshotGarbageCollectionConfig,
  'triggerFreeBytes' | 'targetFreeBytes' | 'hardReserveBytes'
> {
  if (!config.scaleDefaultWatermarksToFilesystem) return config;
  const safeTotalBytes = Math.max(1, Math.floor(totalBytes));
  const triggerFreeBytes = Math.max(
    1,
    Math.min(config.triggerFreeBytes, Math.floor(safeTotalBytes / 5)),
  );
  const targetFreeBytes = Math.max(
    triggerFreeBytes,
    Math.min(config.targetFreeBytes, Math.floor(safeTotalBytes / 3)),
  );
  const hardReserveBytes = Math.min(
    triggerFreeBytes - 1,
    config.hardReserveBytes,
    Math.floor(safeTotalBytes / 15),
  );
  return { triggerFreeBytes, targetFreeBytes, hardReserveBytes };
}

function snapshotGcInteger(
  value: number | undefined,
  defaultValue: number,
  field: string,
  minimum: number,
): number {
  const resolved = value ?? defaultValue;
  if (!Number.isSafeInteger(resolved) || resolved < minimum) {
    throw new Error(
      `sharedMemoryPublicSnapshotStorage.gc.${field} must be a safe integer greater than or equal to ${minimum}`,
    );
  }
  return resolved;
}

/** After a pass that freed nothing, writes start no other one for this long. */
export const SNAPSHOT_GC_WRITE_PAUSE_MS = 10_000;

/**
 * When a write starts a collection. A pass reads the whole snapshot directory. While the disk is
 * short of space and nothing can go, such as when every file is still young or in use, the next
 * write would only read it all again, so writes wait before they start another pass. A write that
 * would reach into the hard reserve never waits, and neither does one after a pass that freed space.
 */
export class SnapshotWriteCollections {
  private freedNothingAtMs?: number;

  isDue(
    availableBytes: number,
    requiredWriteBytes: number,
    watermarks: { readonly triggerFreeBytes: number; readonly hardReserveBytes: number },
    nowMs: number,
  ): boolean {
    if (availableBytes - requiredWriteBytes < watermarks.hardReserveBytes) return true;
    if (availableBytes >= watermarks.triggerFreeBytes) return false;
    const sinceMs = this.freedNothingAtMs === undefined ? Infinity : nowMs - this.freedNothingAtMs;
    // A clock that was set back must not prolong the pause.
    return sinceMs < 0 || sinceMs >= SNAPSHOT_GC_WRITE_PAUSE_MS;
  }

  ended(result: { readonly deletedSnapshots: number; readonly deletedTempFiles: number }, nowMs: number): void {
    this.freedNothingAtMs = result.deletedSnapshots + result.deletedTempFiles === 0 ? nowMs : undefined;
  }
}
