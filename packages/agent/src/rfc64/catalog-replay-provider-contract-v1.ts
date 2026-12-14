import type { Rfc64PublicCatalogHeadAnnouncementV1 } from './public-catalog-transport-v1.js';

/** A concurrent catalog write invalidated the replay, without invalidating its peer connection. */
export class Rfc64CatalogReplaySnapshotChangedErrorV1 extends Error {
  constructor(scope: 'durable' | 'scoped', phase: 'before replay snapshot' | 'during replay') {
    super(`RFC-64 ${scope} catalog inventory changed ${phase}`);
    this.name = 'Rfc64CatalogReplaySnapshotChangedErrorV1';
  }
}

export interface Rfc64PublicCatalogHeadReplayProviderCompletionV2 {
  readonly announced: number;
  readonly failed: number;
  readonly manifest: readonly Rfc64PublicCatalogHeadAnnouncementV1[];
}

/**
 * Synchronous admission result for inbound replay work. The completion-capable
 * V2 transport awaits the promise before returning its manifest; the V1
 * compatibility protocol preserves its historical admission-only ACK.
 */
export type Rfc64PublicCatalogHeadReplayAdmissionV1 =
  | Readonly<{
    status: 'admitted';
    completion: Promise<Readonly<Rfc64PublicCatalogHeadReplayProviderCompletionV2>>;
  }>
  | Readonly<{
    status: 'busy';
  }>;

export interface Rfc64PublicCatalogReplayOverloadRetryV1 {
  /** Total attempts including the initial request. Bounded to 1..8. */
  readonly maxAttempts?: number;
  /** Injectable wait boundary for deterministic tests and alternate schedulers. */
  readonly wait?: (delayMs: number, signal?: AbortSignal) => Promise<void>;
}

