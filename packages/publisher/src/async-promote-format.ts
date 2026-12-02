/** Historical capabilities of persisted share jobs, independent of the current writer's version. */
export const PROMOTE_COMMIT_MARKER_FORMAT = 2;
export const PROMOTE_STORAGE_LANE_FORMAT = 3;
export const PROMOTE_IMMUTABLE_RECOVERY_FORMAT = 4;
type SupportedPromoteFormat = 0 | 1 | 2 | 3 | 4;
const SUPPORTED_FORMATS: readonly number[] = [0, 1, 2, 3, 4] satisfies readonly SupportedPromoteFormat[];

/** An absent stamp is the original legacy format. Unknown or malformed stamps grant no capability. */
export function isSupportedPromoteFormat(format: unknown): format is SupportedPromoteFormat | undefined {
  return format === undefined || (typeof format === 'number' && !Object.is(format, -0) && SUPPORTED_FORMATS.includes(format));
}

/** Pre-v2 workers could enter promote before recording a marker; their missing flags prove nothing. */
export function hasPromoteCommitMarkerFormat(format: unknown): boolean {
  return isSupportedPromoteFormat(format) && (format ?? 0) >= PROMOTE_COMMIT_MARKER_FORMAT;
}

export function isPreCommitMarkerPromoteFormat(format: unknown): boolean {
  return isSupportedPromoteFormat(format) && (format ?? 0) < PROMOTE_COMMIT_MARKER_FORMAT;
}

/** Only a known lane-aware format proves that a missing address is the exact default lane. */
export function hasPromoteStorageLaneFormat(format: unknown): boolean {
  return isSupportedPromoteFormat(format) && (format ?? 0) >= PROMOTE_STORAGE_LANE_FORMAT;
}

export function usesLegacyPromoteStorageLane(format: unknown): boolean {
  return isSupportedPromoteFormat(format) && (format ?? 0) < PROMOTE_STORAGE_LANE_FORMAT;
}

export function hasImmutablePromoteRecoveryFormat(format: unknown): format is typeof PROMOTE_IMMUTABLE_RECOVERY_FORMAT {
  return format === PROMOTE_IMMUTABLE_RECOVERY_FORMAT;
}

/** Preserve the operator-facing distinction between a future writer and corrupt format metadata. */
export function promoteFormatReadDisposition(format: unknown): 'supported' | 'newer_format' | 'unreadable' {
  if (isSupportedPromoteFormat(format)) return 'supported';
  return typeof format === 'number' && Number.isInteger(format) && format > SUPPORTED_FORMATS[SUPPORTED_FORMATS.length - 1]!
    ? 'newer_format' : 'unreadable';
}
