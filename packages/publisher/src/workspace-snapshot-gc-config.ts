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

/** After a pass that looked at every file and freed nothing, writes start no other one for this long. */
export const SNAPSHOT_GC_WRITE_PAUSE_MS = 10_000;
/** The same after a pass that did not get to every file: the next one goes on with the others. */
export const SNAPSHOT_GC_WRITE_PAUSE_AT_LIMIT_MS = 2_000;
/**
 * The longest a write that does not fit above the hard reserve looks for files that can go. It is
 * shorter than the 15 seconds a sender waits for the answer to a share, so that the sender still
 * gets the refusal and tries again. The next write goes on from there.
 */
export const SNAPSHOT_GC_RESERVE_ROUND_MS = 10_000;

/** How a collection for a write at the hard reserve goes past the limits of one pass. */
export interface SnapshotReserveRound {
  /** Asked at the limit of a pass, whether it goes on: the write still does not fit, and there is time left. */
  readonly goOn: () => Promise<boolean>;
  /** Never before the first file, however long it took to list them. */
  readonly isTimeUp: () => boolean;
  /**
   * Paths visited by this round and those before it, until all were: nobody is visited twice before
   * that. One that was held by a reader or got no answer counts as well, or it would keep the look
   * from ending, and files that can go by now from being visited again.
   */
  readonly visited: Set<string>;
  /** One of them was held by a reader or got no answer: nobody knows yet whether it can go. */
  undecided: boolean;
}

/**
 * When a write starts a collection. A pass reads the whole snapshot directory. While the disk is
 * short of space and nothing can go, such as when every file is still young or in use, the next
 * write would only read it all again, so writes wait before they start another pass. After a pass
 * that freed space they do not wait.
 *
 * A write that would reach into the hard reserve is refused when nothing can go, so it waits only
 * after a pass that looked at every file for such a write.
 */
export class SnapshotWriteCollections {
  private freedNothing?: { readonly atMs: number; readonly pauseMs: number; readonly nothingCanGo: boolean };

  isDue(
    availableBytes: number,
    requiredWriteBytes: number,
    watermarks: { readonly triggerFreeBytes: number; readonly hardReserveBytes: number },
    nowMs: number,
  ): boolean {
    const sinceMs = this.freedNothing === undefined ? Infinity : nowMs - this.freedNothing.atMs;
    // A clock that was set back must not prolong the pause.
    const paused = this.freedNothing !== undefined && sinceMs >= 0 && sinceMs < this.freedNothing.pauseMs;
    if (availableBytes - requiredWriteBytes < watermarks.hardReserveBytes) {
      return !(paused && this.freedNothing?.nothingCanGo);
    }
    return availableBytes < watermarks.triggerFreeBytes && !paused;
  }

  ended(
    result: {
      readonly deletedSnapshots: number; readonly deletedTempFiles: number;
      readonly atReserve?: boolean; readonly lookedAtAll?: boolean;
    },
    nowMs: number,
  ): void {
    this.freedNothing = result.deletedSnapshots + result.deletedTempFiles > 0 ? undefined : {
      atMs: nowMs,
      pauseMs: result.lookedAtAll ? SNAPSHOT_GC_WRITE_PAUSE_MS : SNAPSHOT_GC_WRITE_PAUSE_AT_LIMIT_MS,
      nothingCanGo: result.atReserve === true && result.lookedAtAll === true,
    };
  }
}
