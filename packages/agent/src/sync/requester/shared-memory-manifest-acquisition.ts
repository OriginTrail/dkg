import type { OperationContext } from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import type { SyncWorkAdmission } from '../work-admission.js';
import type { SyncPageResult } from './page-fetch.js';
import type { PublicSnapshotMetadata } from './public-snapshot-manifest.js';
import type { FrozenSharedMemoryManifestRun, ManifestScope, ManifestPages } from './frozen-shared-memory-manifest.js';

export interface SharedMemoryMetadataFetchRequest {
  readonly ctx: OperationContext;
  readonly remotePeerId: string;
  readonly contextGraphId: string;
  readonly graphUri: string;
  readonly deadline: number;
  readonly workAdmission: SyncWorkAdmission;
  /** Aborts when the recovery this fetch belongs to is revoked. */
  readonly signal?: AbortSignal;
}

export interface SharedMemoryMetadataFetchOutcome {
  /** The strategy retained and returned the entire prefix beginning at offset zero. */
  readonly completeFromOffsetZero?: true;
  readonly result: SyncPageResult;
  /** True when this exact invocation retained a resumable metadata prefix. */
  readonly continuationYielded: boolean;
}

/** Immutable manifest order and validated reuse decisions for one pass. */
export interface PublicSnapshotWalkPlan {
  readonly entries: readonly {
    readonly snapshot: PublicSnapshotMetadata;
    readonly reuse: boolean;
  }[];
}

export interface SnapshotWalkPreparation {
  readonly order: 'manifest' | 'unresolved-first';
  readonly canReuseResolved: (ref: string) => boolean;
}

/** Progress retained against one immutable manifest by a recovery owner. */
export interface SharedMemorySnapshotWalkContinuation {
  prepare(options: SnapshotWalkPreparation): PublicSnapshotWalkPlan;
  /** Take an immutable point-in-time view for reporting or batch setup. */
  resolvedRefsSnapshot(): readonly string[];
  /** Exact verified metadata rows withheld when this ref was resolved. */
  suppressedMetadataRows(ref: string): readonly Quad[];
  markResolved(ref: string, suppressedMetadataRows?: readonly Quad[]): void;
}

/**
 * Strategy boundary for metadata retrieval.
 *
 * The default requester performs one ordinary page fetch. Selected RFC-64 SWM
 * injects a strategy that owns its exceptional retained-prefix/session state;
 * the canonical SWM pipeline only consumes the resulting page and yield bit.
 */
export interface SharedMemoryMetadataFetcher {
  fetch(request: SharedMemoryMetadataFetchRequest): Promise<SharedMemoryMetadataFetchOutcome>;
  release(contextGraphId: string): void;
  snapshotWalk?(
    contextGraphId: string,
    orderedManifest: readonly PublicSnapshotMetadata[],
  ): SharedMemorySnapshotWalkContinuation;
}


/** One per-graph acquisition owner chooses selected retention, frozen replay or fresh pages. */
export function createSharedMemoryManifestAcquisition(options: {
  readonly scope: ManifestScope;
  readonly request: SharedMemoryMetadataFetchRequest;
  readonly metadataFetcher?: SharedMemoryMetadataFetcher;
  readonly manifestRun?: FrozenSharedMemoryManifestRun;
  readonly freshSnapshot?: boolean;
  fetchPage(phase: 'meta' | 'data'): Promise<SyncPageResult>;
}) {
  const { scope, metadataFetcher, manifestRun, freshSnapshot, request, fetchPage } = options;
  if (freshSnapshot) manifestRun?.forget(scope);
  // Selected prefix replay must always visit its owner for stall bookkeeping.
  const frozen = freshSnapshot || metadataFetcher ? undefined : manifestRun?.read(scope);
  const snapshotWalk = metadataFetcher?.snapshotWalk?.bind(metadataFetcher);
  return {
    async fetchMetadata(): Promise<SharedMemoryMetadataFetchOutcome> {
      if (metadataFetcher) return metadataFetcher.fetch(request);
      if (frozen) return { result: frozen.metadata, continuationYielded: false, completeFromOffsetZero: true };
      return { result: await fetchPage('meta'), continuationYielded: false };
    },
    fetchData: () => frozen ? Promise.resolve(frozen.data) : fetchPage('data'),
    retainValidated(pages: ManifestPages, metadataCompleteFromZero: boolean): void {
      if (!metadataFetcher && !frozen && !freshSnapshot) manifestRun?.remember(scope, pages, metadataCompleteFromZero);
    },
    discardInvalidData: () => manifestRun?.forget(scope),
    release: () => metadataFetcher?.release(scope.contextGraphId),
    snapshotWalk: snapshotWalk === undefined ? undefined
      : (manifest: readonly PublicSnapshotMetadata[]) => snapshotWalk(scope.contextGraphId, manifest),
  };
}
