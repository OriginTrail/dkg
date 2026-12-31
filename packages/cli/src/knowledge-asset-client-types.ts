// SPDX-License-Identifier: Apache-2.0
import type { KnowledgeAssetWritableQuad } from './knowledge-asset-write-contract.js';
import type { KnowledgeAssetFinalizedPublishOptions } from './finalized-publish-options.js';

export interface PreSignedAuthorAttestationPayload {
  address: string;
  /**
   * OT-RFC-43 Section F2 -- the packed reservedKaId the author signed the
   * AuthorAttestation over, as a decimal string (uint256-safe over JSON).
   * Required: the digest binds it, so the daemon honours the author's
   * reserved slot rather than re-allocating.
   */
  reservedKaId: string;
  signature: { r: string; vs: string };
}

export interface KnowledgeAssetCreateOptions {
  subGraphName?: string;
  quads?: KnowledgeAssetWritableQuad[];
  /**
   * Seal the draft after writing `quads` (default true). `false` keeps an
   * editable WM draft and never touches the chain. Cannot be combined with
   * `alsoShareSwm`/`alsoPublishVm` (those require a sealed assertion).
   */
  finalize?: boolean;
  authorAgentAddress?: string;
  preSignedAuthorAttestation?: PreSignedAuthorAttestationPayload;
  schemeVersion?: number;
  alsoShareSwm?: boolean;
  alsoPublishVm?: boolean | KnowledgeAssetFinalizedPublishOptions;
  awaitCuratorAck?: boolean;
}

export interface KnowledgeAssetCreateResponse {
  name?: string;
  assertionUri?: string;
  status?: string;
  written?: number;
  merkleRoot?: string;
  shareOperationId?: string; catalogHandoff?: KnowledgeAssetShareResponse['catalogHandoff'];
  swmShared?: boolean;
  promotedCount?: number;
  publishReady?: boolean;
  /** Core peers whose StorageACKs backed a confirmed VM publish. */
  storageAckPeerIds?: string[];
  /** Present when the clear of shared memory asked for with `clearAfter` failed, or was held back because another publish of the graph is open. The publish itself is confirmed. */
  sharedMemoryClearError?: string;
  errors?: KnowledgeAssetLifecycleError[];
  [key: string]: unknown;
}

export interface KnowledgeAssetWriteResponse {
  written: number;
}

export interface KnowledgeAssetShareResponse {
  swmShared: boolean;
  promotedCount: number;
  sealed?: boolean;
  publishReady?: boolean;
  shareOperationId?: string; catalogHandoff?: { state: 'pending'; reason: string; recoveryJobId: string; recoveryStatusUrl: string };
  errors?: KnowledgeAssetLifecycleError[];
}

export interface KnowledgeAssetShareTargetOptions {
  subGraphName?: string;
  /** @deprecated New Knowledge Assets are atomic. Only `"all"` is accepted. */
  entities?: string[] | 'all';
}

export interface KnowledgeAssetShareOptions extends KnowledgeAssetShareTargetOptions {
  awaitCuratorAck?: boolean;
  /** @deprecated `true` is rejected; graph-scoped KAs are always seal-before-share. */
  skipSeal?: boolean;
}

export type KnowledgeAssetShareAsyncOptions = KnowledgeAssetShareTargetOptions;

export interface KnowledgeAssetLifecycleError {
  phase?: string;
  code?: string;
  message?: string;
  [key: string]: unknown;
}

export interface KnowledgeAssetPublishAsyncResponse {
  jobId: string;
  status: string;
  contextGraphId: string;
  name: string;
  subGraphName?: string;
  shareOperationId?: string;
  contentScopeVersion?: number;
  kaUal?: string;
  assertionVersion?: string;
  publicTripleCount?: number;
  privateTripleCount?: number;
  sealMerkleRoot?: string;
  intentKey?: string;
  /**
   * GH#1786 — the RESOLVED author this job will publish. Lets a caller verify which
   * author was selected before the job runs, and detect a daemon that ignored a
   * supplied `selectedAuthorAgentAddress` (older daemons omit it).
   */
  agentAddress?: string;
}

export type KnowledgeAssetShareJobState =
  | 'queued'
  | 'running'
  | 'failed'
  | 'failed_retrying'
  | 'succeeded';

export interface KnowledgeAssetShareJobView {
  jobId: string;
  state: KnowledgeAssetShareJobState;
  contextGraphId: string;
  assertionName: string;
  subGraphName?: string;
  entities: readonly string[] | 'all';
  enqueuedAt: string;
  updatedAt: string;
  startedAt?: string;
  finishedAt?: string;
  entitiesPromoted?: number;
  /** The attempts counted against the job's budget: never more than `maxAttempts`. */
  attempts: number;
  maxAttempts: number;
  /** The attempts automatic recovery made after the budget was spent; absent when there were none. */
  recoveryAttempts?: number;
  nextRetryAt?: string;
  lastError?: {
    code: string;
    message: string;
    retryable: boolean;
    /** `SNAPSHOT_STORAGE_CAPACITY` or `DISK_FULL` when the node lacked room. */
    causeCode?: string;
  };
  reason?: string;
}

export interface AssertionCreateResponse extends Record<string, unknown> {
  assertionUri: string;
  written?: number;
  seal?: {
    merkleRoot: string;
    authorAddress: string;
    schemeVersion: number;
    chainId: string;
    kav10Address: string;
    eip712Digest: string;
  };
  promotedCount?: number;
  shareOperationId?: string;
}

/**
 * GH#1786 — the author-selection coordinate shared by every public publish entry point.
 * Declared ONCE and reused, so `selectedAuthorAgentAddress` cannot drift between the two
 * lanes and the older `publishFromFinalizedAssertion` wrapper: the invariant is structural
 * rather than asserted after the fact.
 */
export interface KnowledgeAssetPublishAuthorSelection {
  subGraphName?: string;
  /**
   * The resident author to publish, for retrying an `AMBIGUOUS_ASSERTION_AUTHOR` 409.
   * Serialized at the TOP level of the body (never inside `options`, where
   * `parseHttpFinalizedPublishOptions` would silently ignore it and publish a different
   * author). Sent on PRESENCE, not truthiness, so a malformed value reaches the daemon's
   * 400 instead of being dropped client-side.
   */
  selectedAuthorAgentAddress?: string;
}

