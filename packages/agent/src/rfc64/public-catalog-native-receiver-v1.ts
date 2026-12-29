// SPDX-License-Identifier: Apache-2.0

/**
 * Bounded receiver for one public root-lane catalog bucket. The locally
 * accepted scope may be open or governed; root lane and one bucket are the
 * stable synchronization invariant.
 *
 * The supported vertical slice is intentionally narrow: one successor head,
 * zero or one bucket with 0..1,024 rows, the root context-graph lane, and
 * complete bundles for every signed row.
 * Every network hop is RFC-64 catalog-native. Activation happens only after
 * signed head/path/bucket verification, transfer verification, canonical
 * projection verification, one atomic projection-plus-seal replace, exact
 * post-read, and a durable applied-head compare-and-swap.
 */

import {
  AUTHOR_CATALOG_HEAD_OBJECT_TYPE_V1,
  AUTHOR_CATALOG_ISSUER_DELEGATION_OBJECT_TYPE_V1,
  AUTHOR_CATALOG_BUCKET_OBJECT_TYPE_V1,
  AUTHOR_CATALOG_DIRECTORY_NODE_OBJECT_TYPE_V1,
  MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1,
  ZERO_DIGEST32_V1,
  assertAuthorCatalogHeadScopeBindingV1,
  assertAuthorCatalogScopeV1,
  assertAuthorCatalogBucketScopeBindingV1,
  assertCanonicalDecimalU64,
  assertCanonicalDeterministicUalV1,
  assertAuthorCatalogDirectoryNodeScopeBindingV1,
  assertCanonicalChainId,
  assertNetworkIdV1,
  assertSignedAuthorCatalogBucketEnvelopeV1,
  assertSignedAuthorCatalogDirectoryNodeEnvelopeV1,
  assertSignedAuthorCatalogHeadEnvelopeV1,
  assertSignedAuthorCatalogIssuerDelegationEnvelopeV1,
  canonicalizeAuthorCatalogBucketPayloadBytesV1,
  computeAuthorCatalogScopeDigestV1,
  computeControlSignatureVariantDigestHex,
  contextGraphWorkspaceGraphUri,
  deriveAuthorCatalogScopeFromHeadV1,
  readVerifiedCatalogSealBindingV1,
  readVerifiedAuthorCatalogBucketDescriptorV1,
  readVerifiedCgSharedProjectionBytesV1,
  readVerifiedCgSharedProjectionMetadataV1,
  readVerifiedTransferredCatalogBundleMetadataV1,
  verifyAuthorCatalogDirectoryPathV1,
  verifyCgSharedProjectionV1,
  verifyTransferredCatalogBundleV1,
  type AuthorCatalogRowV1,
  type AuthorCatalogScopeV1,
  type CatalogSealDeploymentProfileV1,
  type CountV1,
  type Digest32V1,
  type KaIdV1,
  type SignedAuthorCatalogBucketEnvelopeV1,
  type SignedAuthorCatalogDirectoryNodeEnvelopeV1,
  type SignedAuthorCatalogHeadEnvelopeV1,
  type SignedAuthorCatalogIssuerDelegationEnvelopeV1,
  type SignedControlEnvelopeV1,
  type VerifiedCatalogSealBindingV1,
  type VerifiedCatalogSealBindingSnapshotV1,
} from '@origintrail-official/dkg-core';
import { createHash } from 'node:crypto';
import {
  verifyControlEnvelopeIssuerSignatureV1,
  type VerifiedControlEnvelopeIssuerSignatureV1,
} from '@origintrail-official/dkg-chain';
import {
  quadsToNQuads,
  readExactGraph,
  tryReplaceGraphAndSubjectAtomically,
  type TripleStore,
  invalidateSwmMaterializationWitness,
} from '@origintrail-official/dkg-storage';
import { swmKaWriteLockKey, withKeyedLocks, workspacePublicQuadsDigest } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';

import { parseNQuads } from '../dkg-agent-utils.js';
import { endRowBesideLaterShareV1, keepHeldShareV1, keepLaterShareThanListedV1, readHeldUnderLockV1, restoreSealsBesideLaterSharesV1 } from '../internal/later-share-than-listed.js';
import type { LeftForPublishV1, ListsBesideOpenPublishV1 } from '../internal/lists-beside-open-publish.js';
import type { Rfc64PublicCatalogNativeCommittedHeadTokenV1 } from
  './public-catalog-native-committed-head-token-v1.js';
export type { Rfc64PublicCatalogNativeCommittedHeadTokenV1 } from
  './public-catalog-native-committed-head-token-v1.js';
import type {
  Rfc64PublicCatalogNativeAdmissionPlanV1,
  Rfc64PublicCatalogNativeAppliedHeadLifecycleV1,
  Rfc64PublicCatalogNativeBeforeAppliedHeadCommitHandlerV1,
  Rfc64PublicCatalogNativeBeforeAppliedHeadCommitPlanV1,
  Rfc64PublicCatalogNativePostHeadExtensionV1,
  Rfc64PublicCatalogNativePrecommitRowPlanV1,
  Rfc64PublicCatalogNativePrecommitTransactionV1,
} from './public-catalog-native-precommit-v1.js';
export type {
  Rfc64PublicCatalogNativeAdmissionHandlerV1,
  Rfc64PublicCatalogNativeAdmissionPlanV1,
  Rfc64PublicCatalogNativeAppliedHeadLifecycleV1,
  Rfc64PublicCatalogNativeBeforeAppliedHeadCommitHandlerV1,
  Rfc64PublicCatalogNativeBeforeAppliedHeadCommitPlanV1,
  Rfc64PublicCatalogNativeBeforeAppliedHeadCommitResultV1,
  Rfc64PublicCatalogNativePostHeadExtensionV1,
  Rfc64PublicCatalogNativePrecommitRowPlanV1,
  Rfc64PublicCatalogNativePrecommitTransactionV1,
  Rfc64PublicCatalogNativePrimaryPrecommitHandlerV1,
} from './public-catalog-native-precommit-v1.js';
import { assertRfc64ExactIssuerSignatureProofV1 } from './catalog-transport-wire-v1-internal.js';
import {
  readVerifiedAuthorCatalogRowAuthorshipV1,
  verifyAuthorCatalogBucketRowAuthorshipsV1,
  type VerifiedAuthorCatalogRowAuthorshipV1,
  type VerifiedAuthorCatalogRowAuthorshipSnapshotV1,
} from './catalog-row-authorship.js';
import {
  RFC64_CONTROL_OBJECT_STORE_MAX_STAGE_OBJECTS,
  type Rfc64ControlObjectOperationsV1,
} from './control-object-store-v1.js';
import type {
  AppliedCatalogHeadSnapshotV1,
  Rfc64InventoryV1OperationsV1,
} from './inventory-v1/index.js';
import type { Rfc64KaBundleOperationsV1 } from './ka-bundle-store-v1.js';
import { assertRecoverableAuthorAttestationCapabilityV1 } from './recoverable-author-attestation-v1.js';
import {
  computeRfc64AppliedInventoryDigestV1,
  verifyRfc64PublicCatalogInventoryCompletenessV1,
  type Rfc64PublicCatalogInventoryEvidenceRowV1,
} from './public-catalog-inventory-completeness-v1.js';
import {
  RFC64_PUBLIC_CATALOG_BUNDLE_FETCH_KIND_V1,
  RFC64_PUBLIC_CATALOG_OBJECT_FETCH_KIND_V1,
  assertRfc64PublicCatalogExactSetBundleBytesV1,
  type FetchedRfc64PublicCatalogObjectV1,
  type Rfc64PublicCatalogNativeFetchScopeV1,
  type Rfc64PublicCatalogNativeTransportV1,
} from './public-catalog-native-transport-v1.js';
import type {
  FetchedRfc64PublicCatalogHeadV1,
  Rfc64PublicCatalogHeadAnnouncementV1,
  Rfc64PublicCatalogTransportV1,
} from './public-catalog-transport-v1.js';
import {
  failRfc64PublicCatalogNativeV1 as fail,
  Rfc64PublicCatalogNativeReceiverErrorV1,
} from './public-catalog-native-errors-v1.js';
import { projectionReadBackByteLimitV1, readBackHoldsProjectionV1 } from './projection-store-read-back-v1.js';
import {
  deactivateRfc64CatalogOwnedProjectionV1 as deactivateExactOwnedPublicProjection,
  deriveRfc64PublicSwmGraphV1 as derivePublicSwmGraph,
  planRfc64CatalogOwnedRowRemovalV1 as planOwnedRowRemoval,
  releaseRfc64SupersededCatalogRowsV1 as releaseSupersededRows,
  restoreRfc64SemanticTransitionV1 as restoreSemanticTransitionV1,
  transitionLocationFromRfc64RemovalV1 as transitionLocationFromRemoval,
  type Rfc64SemanticTransitionLocationV1,
  type Rfc64SemanticTransitionPreimageV1,
} from './catalog-semantic-authority-transition-v1.js';
import { endedOwnerListRowsV1, removeEndedOwnerListSealV1 } from '../internal/ended-owner-list-rows.js';
import { holdsSealRowsV1, unchangedListedAssetV1 } from '../internal/unchanged-listed-asset.js';
import { assertNoOmittedAuthorSealsV1 } from '../internal/first-list-seals.js';
import { withSignedCopyGraphsV1 } from '../internal/signed-copy-retention.js';
import {
  assertDirectAuthorCatalogIssuerDelegationBindingV1,
  loadExactAppliedCatalogRowsV1 as loadExactCatalogRowsForHeadV1,
} from './applied-catalog-authority-transition-v1.js';
import {
  RFC64_CATALOG_HEAD_LINEAGE_WINDOW_V1,
  walkRfc64BoundedCatalogHeadLineageV1,
} from './catalog-head-lineage-v1.js';

export {
  Rfc64PublicCatalogNativeReceiverErrorV1,
  type Rfc64PublicCatalogNativeReceiverErrorCodeV1,
} from './public-catalog-native-errors-v1.js';
export {
  deactivateRfc64AppliedCatalogAuthorityV1,
  readRfc64AppliedCatalogContextGraphIdV1,
  type DeactivateRfc64AppliedCatalogAuthorityInputV1,
} from './applied-catalog-authority-transition-v1.js';

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
type Rfc64BoundedSuccessorTargetV1 =
  | Readonly<{
    kind: 'empty';
  }>
  | Readonly<{
    kind: 'bucket';
    bucket: SignedAuthorCatalogBucketEnvelopeV1;
    fetchedBucket: FetchedRfc64PublicCatalogObjectV1;
  }>;

/** A catalog row as authorized: the verifier's frozen snapshot and its capability. */
interface AuthorizedCatalogRowV1 {
  readonly row: Readonly<AuthorCatalogRowV1>;
  readonly authorship: VerifiedAuthorCatalogRowAuthorshipSnapshotV1;
  readonly authorshipCapability: VerifiedAuthorCatalogRowAuthorshipV1;
}

export interface Rfc64PublicCatalogNativeReceiverOptionsV1<
  TPostHeadExtension extends object = Rfc64PublicCatalogNativePostHeadExtensionV1,
> {
  /** Fetch-only capability; lifecycle ownership remains with the catalog service. */
  readonly headTransport: Pick<Rfc64PublicCatalogTransportV1, 'fetchCatalogHead'>;
  /** Fetch-only capability; lifecycle ownership remains with the catalog service. */
  readonly contentTransport: Pick<
    Rfc64PublicCatalogNativeTransportV1,
    'fetchCatalogObject' | 'fetchKaBundle'
  >;
  readonly controlObjects:
    Pick<Rfc64ControlObjectOperationsV1, 'stageVerifiedObjects' | 'getVerifiedObjectByDigest'>
    & Partial<Pick<Rfc64ControlObjectOperationsV1, 'getVerifiedObject'>>;
  readonly inventory: Pick<
    Rfc64InventoryV1OperationsV1,
    'readAppliedCatalogHeadV1' | 'compareAndSwapAppliedCatalogHeadV1'
  >;
  /** Durable immutable cache that makes every applied receiver a provider. */
  readonly kaBundles:
    Pick<Rfc64KaBundleOperationsV1, 'putKaBundle'>
    & Partial<Pick<Rfc64KaBundleOperationsV1, 'readKaBundleByDigest'>>;
  readonly store: TripleStore;
  /** Shared-memory write locks, held while a row is written. The way back from a refused head takes none: it also restores what was removed meanwhile. */
  readonly writeLocks?: Map<string, Promise<void>>;
  /** Asked before a share that this node holds is replaced or taken away: one that it publishes stays, and the list is taken without it. */
  readonly openPublishes?: ListsBesideOpenPublishV1;
  /** Use the service's configured verifier for both network and cache paths. */
  readonly verifyIssuerSignature?: (
    envelope: SignedControlEnvelopeV1,
  ) => Promise<VerifiedControlEnvelopeIssuerSignatureV1>;
  /**
   * Final fail-closed same-process barrier. It runs after the exact SWM
   * post-read and before the durable applied-head CAS. A rejection leaves the
   * head unapplied so a later synchronization can idempotently repair SWM and
   * any consumer-specific side effects performed by an earlier attempt. Its
   * optional `admit` runs first, before the boundary lease and any SWM mutation.
   */
  readonly beforeAppliedHeadCommit?:
    Rfc64PublicCatalogNativeBeforeAppliedHeadCommitHandlerV1<TPostHeadExtension>;
  /**
   * Durable local proof for root SWM graphs predating catalog ownership. The
   * receiver preserves authorized omissions read-only; it never uses this
   * capability for author-seal omissions.
   */
  readonly resolveColdBootstrapLegacySwmGraphAllowlist?: (
    scope: Readonly<AuthorCatalogScopeV1>,
  ) => Promise<ReadonlySet<string>>;
  /**
   * Durable root-boundary evidence used for every history disposition. A
   * catalog target may never replace a newer same-UAL late generation.
   */
  readonly resolveLegacySwmBoundaryEvidence?: (
    scope: Readonly<AuthorCatalogScopeV1>,
  ) => Promise<Readonly<{
    graphAllowlist: ReadonlySet<string>;
    lateAssertionVersionByKaUal: ReadonlyMap<string, string>;
  }>>;
  /**
   * Serialized boundary lease held from durable evidence through semantic
   * activation, applied-head finalization, and exact marker retirement.
   * `replay` is true when the head is the durable applied head already.
   */
  readonly acquireLegacySwmBoundaryLease?: (
    scope: Readonly<AuthorCatalogScopeV1>,
    request: Readonly<{ replay: boolean }>,
  ) => Promise<Readonly<{
    evidence: Readonly<{
      graphAllowlist: ReadonlySet<string>;
      lateAssertionVersionByKaUal: ReadonlyMap<string, string>;
    }>;
    retireAppliedAssets: (assets: readonly Readonly<{
      kaUal: string;
      assertionVersion: string;
    }>[]) => Promise<void>;
    release: () => void;
  }>>;
  readonly transportTimeoutMs?: number;
}

/** Bounded local resource telemetry. It contains no scope or provider identity. */
export interface Rfc64PublicCatalogNativeReceiverResourceStatsV1 {
  readonly controlObjectCacheHits: number;
  readonly controlObjectNetworkFetches: number;
  readonly kaBundleCacheHits: number;
  readonly kaBundleNetworkFetches: number;
  readonly kaBundleCacheBytes: number;
  readonly kaBundleNetworkBytes: number;
}

export interface Rfc64PublicCatalogNativeActivationEvidenceV1 {
  /** Digest computed from the exact semantic projection+seal post-read. */
  readonly inventoryDigest: Digest32V1;
  readonly catalogHeadDigest: Digest32V1;
  readonly catalogRowDigest: Digest32V1;
  readonly contentDigest: Digest32V1;
  readonly bundleDigest: Digest32V1;
  readonly kaUal: string;
  readonly inventoryRowCount: 1;
  readonly activatedTripleCount: number;
  readonly swmGraph: string;
  /** Exact signed delegation/head/path/bucket/row authorization closure. */
  readonly authorship: VerifiedAuthorCatalogRowAuthorshipSnapshotV1;
  /** Exact predecessor rows absent from this head and physically deactivated before its CAS. */
  readonly removedRows: readonly Readonly<Rfc64PublicCatalogNativeRemovedRowEvidenceV1>[];
  readonly removedRowCount: number;
  readonly appliedHeadStatus: 'applied' | 'existing';
}

export interface Rfc64PublicCatalogNativeRemovedRowEvidenceV1 {
  readonly kaId: KaIdV1;
  readonly swmGraph: string;
  readonly sealMetaGraph: string;
  readonly sealSubject: string;
}

export interface Rfc64PublicCatalogNativeActivatedRowEvidenceV1
  extends Rfc64PublicCatalogInventoryEvidenceRowV1 {
  readonly swmGraph: string;
  /** Exact graph-neutral digest of the activated public projection. */
  readonly publicQuadsDigest: string;
  /** Exact signed delegation/head/path/bucket/row authorization closure. */
  readonly authorship: VerifiedAuthorCatalogRowAuthorshipSnapshotV1;
}

/** Exact evidence for one bounded multi-asset successor inventory. */
export interface Rfc64PublicCatalogNativeMultiAssetActivationEvidenceV1 {
  readonly inventoryDigest: Digest32V1;
  readonly catalogHeadDigest: Digest32V1;
  readonly inventoryRowCount: number;
  readonly activatedTripleCount: number;
  /** Strictly increasing by mathematical KA ID. */
  readonly rows: readonly Readonly<Rfc64PublicCatalogNativeActivatedRowEvidenceV1>[];
  /** Exact predecessor rows absent from this head and physically deactivated before its CAS. */
  readonly removedRows: readonly Readonly<Rfc64PublicCatalogNativeRemovedRowEvidenceV1>[];
  readonly removedRowCount: number;
  readonly appliedHeadStatus: 'applied' | 'existing';
}

export type Rfc64PublicCatalogNativeSuccessorEvidenceV1 =
  | Rfc64PublicCatalogNativeActivationEvidenceV1
  | Rfc64PublicCatalogNativeMultiAssetActivationEvidenceV1;

/** Exact durable evidence for the canonical empty catalog bootstrap. */
export interface Rfc64PublicCatalogNativeGenesisEvidenceV1 {
  /** Digest of the exact empty applied inventory (zero rows). */
  readonly inventoryDigest: Digest32V1;
  readonly catalogHeadDigest: Digest32V1;
  readonly inventoryRowCount: 0;
  readonly activatedTripleCount: 0;
  readonly stagedObjectCount: 3;
  readonly appliedHeadStatus: 'applied' | 'existing';
}

export type Rfc64PublicCatalogNativeSynchronizationEvidenceV1<
  TPostHeadExtension extends object = Rfc64PublicCatalogNativePostHeadExtensionV1,
> =
  (Rfc64PublicCatalogNativeGenesisEvidenceV1 | Rfc64PublicCatalogNativeSuccessorEvidenceV1)
  & Readonly<{
    readonly postAppliedHeadExtension?: TPostHeadExtension;
  }>;

export class Rfc64PublicCatalogNativeReceiverV1<
  TPostHeadExtension extends object = Rfc64PublicCatalogNativePostHeadExtensionV1,
> {
  readonly #timeoutMs: number;
  readonly #verifyIssuerSignature: (
    envelope: SignedControlEnvelopeV1,
  ) => Promise<VerifiedControlEnvelopeIssuerSignatureV1>;
  readonly #scopeSynchronizations = new Map<string, Promise<void>>();
  #controlObjectCacheHits = 0;
  #controlObjectNetworkFetches = 0;
  #kaBundleCacheHits = 0;
  #kaBundleNetworkFetches = 0;
  #kaBundleCacheBytes = 0;
  #kaBundleNetworkBytes = 0;

  constructor(
    private readonly options: Rfc64PublicCatalogNativeReceiverOptionsV1<TPostHeadExtension>,
  ) {
    if (
      typeof options?.headTransport?.fetchCatalogHead !== 'function'
      || typeof options?.contentTransport?.fetchCatalogObject !== 'function'
      || typeof options?.contentTransport?.fetchKaBundle !== 'function'
      || typeof options.controlObjects?.stageVerifiedObjects !== 'function'
      || typeof options.controlObjects?.getVerifiedObjectByDigest !== 'function'
      || typeof options.inventory?.readAppliedCatalogHeadV1 !== 'function'
      || typeof options.inventory?.compareAndSwapAppliedCatalogHeadV1 !== 'function'
      || typeof options.kaBundles?.putKaBundle !== 'function'
      || typeof options.store?.query !== 'function'
      || (
        options.verifyIssuerSignature !== undefined
        && typeof options.verifyIssuerSignature !== 'function'
      )
      || (
        options.beforeAppliedHeadCommit !== undefined
        && typeof options.beforeAppliedHeadCommit !== 'function'
      )
      || (
        options.beforeAppliedHeadCommit?.admit !== undefined
        && typeof options.beforeAppliedHeadCommit.admit !== 'function'
      )
      || (
        options.resolveColdBootstrapLegacySwmGraphAllowlist !== undefined
        && typeof options.resolveColdBootstrapLegacySwmGraphAllowlist !== 'function'
      )
      || (
        options.resolveLegacySwmBoundaryEvidence !== undefined
        && typeof options.resolveLegacySwmBoundaryEvidence !== 'function'
      )
      || (
        options.acquireLegacySwmBoundaryLease !== undefined
        && typeof options.acquireLegacySwmBoundaryLease !== 'function'
      )
    ) {
      fail('catalog-native-receiver-input', 'receiver dependencies are incomplete');
    }
    this.#verifyIssuerSignature =
      options.verifyIssuerSignature ?? verifyControlEnvelopeIssuerSignatureV1;
    const timeoutMs = options.transportTimeoutMs ?? 10_000;
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
      fail('catalog-native-receiver-input', 'transportTimeoutMs must be a positive safe integer');
    }
    this.#timeoutMs = timeoutMs;
  }

  resourceStats(): Readonly<Rfc64PublicCatalogNativeReceiverResourceStatsV1> {
    return Object.freeze({
      controlObjectCacheHits: this.#controlObjectCacheHits,
      controlObjectNetworkFetches: this.#controlObjectNetworkFetches,
      kaBundleCacheHits: this.#kaBundleCacheHits,
      kaBundleNetworkFetches: this.#kaBundleNetworkFetches,
      kaBundleCacheBytes: this.#kaBundleCacheBytes,
      kaBundleNetworkBytes: this.#kaBundleNetworkBytes,
    });
  }

  /**
   * Ask the precommit's row-independent half, after the head has verified and
   * before the boundary lease or any SWM mutation. A head refused here leaves
   * SWM untouched, so concurrent readers never see its rows come and go.
   */
  private async admitBeforeSemanticTransitionV1(
    plan: Readonly<Rfc64PublicCatalogNativeAdmissionPlanV1>,
    signal: AbortSignal | undefined,
  ): Promise<void> {
    const precommit = this.options.beforeAppliedHeadCommit;
    if (precommit?.admit === undefined) return;
    const admissionSignal = signal ?? new AbortController().signal;
    try {
      throwIfAborted(admissionSignal);
      await precommit.admit(Object.freeze(plan), admissionSignal);
    } catch (cause) {
      if (admissionSignal.aborted && cause === admissionSignal.reason) throw cause;
      fail(
        'catalog-native-receiver-activation',
        'catalog applied-head precommit rejected the head before activation',
        cause,
      );
    }
  }

  private async runBeforeAppliedHeadCommitV1(
    plan: Readonly<Rfc64PublicCatalogNativeBeforeAppliedHeadCommitPlanV1>,
    signal: AbortSignal | undefined,
    failureMessage: string,
    rollback?: (cause: unknown) => Promise<void>,
    release?: (supersededKaIds: readonly KaIdV1[]) => Promise<void>,
  ): Promise<Readonly<{
    transaction: Rfc64PublicCatalogNativePrecommitTransactionV1 | null;
    afterAppliedHead: ((
      committedHead: Readonly<Rfc64PublicCatalogNativeCommittedHeadTokenV1>,
    ) => void
      | TPostHeadExtension
      | Promise<void | TPostHeadExtension>) | null;
  }>> {
    const precommitSignal = signal ?? new AbortController().signal;
    let transaction: Rfc64PublicCatalogNativePrecommitTransactionV1 | null = null;
    let afterAppliedHead: ((
      committedHead: Readonly<Rfc64PublicCatalogNativeCommittedHeadTokenV1>,
    ) => void
      | TPostHeadExtension
      | Promise<void | TPostHeadExtension>) | null = null;
    try {
      throwIfAborted(precommitSignal);
      const returned = await this.options.beforeAppliedHeadCommit?.(
        Object.freeze(plan),
        precommitSignal,
      );
      if (returned !== undefined) {
        if (isPrecommitTransactionV1(returned)) {
          transaction = returned;
        } else if (isAppliedHeadLifecycleV1<TPostHeadExtension>(returned)) {
          transaction = returned.transaction;
          afterAppliedHead = returned.afterAppliedHead;
          await release?.(returned.supersededKaIds ?? []);
        } else {
          throw new TypeError('catalog applied-head precommit returned an invalid lifecycle');
        }
      }
      // Persist activated SWM and precommit VM writes before SQLite commits the head.
      // Decorators forward flush; HTTP stores acknowledge writes at their backend.
      await this.options.store.flush?.({ signal: precommitSignal });
      throwIfAborted(precommitSignal);
      return Object.freeze({ transaction, afterAppliedHead });
    } catch (cause) {
      const rollbackFailures: unknown[] = [];
      try {
        await transaction?.rollback(cause);
      } catch (rollbackCause) {
        rollbackFailures.push(rollbackCause);
      }
      try {
        await rollback?.(cause);
      } catch (rollbackCause) {
        rollbackFailures.push(rollbackCause);
      }
      if (rollbackFailures.length > 0) {
        fail(
          'catalog-native-receiver-activation',
          `${failureMessage}; exact rollback also failed`,
          new AggregateError([cause, ...rollbackFailures]),
        );
      }
      if (precommitSignal.aborted && cause === precommitSignal.reason) throw cause;
      fail('catalog-native-receiver-activation', failureMessage, cause);
    }
  }

  private async rollbackAppliedHeadPrecommitV1(
    transaction: Rfc64PublicCatalogNativePrecommitTransactionV1 | null,
    cause: unknown,
  ): Promise<void> {
    if (transaction === null) return;
    try {
      await transaction.rollback(cause);
    } catch (rollbackCause) {
      fail(
        'catalog-native-receiver-activation',
        'catalog applied-head failure could not restore exact precommit side effects',
        new AggregateError([cause, rollbackCause]),
      );
    }
  }

  async synchronizeOneBoundedPublicRootRow(
    remotePeerId: string,
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    trustedCatalogScope: AuthorCatalogScopeV1,
    deployment: CatalogSealDeploymentProfileV1,
    signal?: AbortSignal,
  ): Promise<Rfc64PublicCatalogNativeActivationEvidenceV1> {
    const trustedScope = snapshotTrustedBoundedPublicRootScope(
      trustedCatalogScope,
      announcement,
    );
    const trustedDeployment = snapshotTrustedDeployment(deployment, trustedScope);
    return this.withScopeSerialization(
      computeAuthorCatalogScopeDigestV1(trustedScope),
      async () => {
        const evidence = await this.synchronizeBoundedPublicRootCatalogSerialized(
          remotePeerId,
          announcement,
          trustedScope,
          trustedDeployment,
          'one-successor',
          signal,
        );
        if (evidence.inventoryRowCount !== 1 || !('catalogRowDigest' in evidence)) {
          fail('catalog-native-receiver-slice', 'one-row synchronization returned non-one-row evidence');
        }
        return evidence;
      },
    );
  }

  /**
   * Fetch and apply either the canonical empty genesis or one bounded
   * 1..1,024-row successor. This is the production-facing entrypoint for a fresh receiver:
   * callers do not need to seed durable history out of band.
   */
  async synchronizeBoundedPublicRootCatalog(
    remotePeerId: string,
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    trustedCatalogScope: AuthorCatalogScopeV1,
    deployment: CatalogSealDeploymentProfileV1,
    signal?: AbortSignal,
  ): Promise<Rfc64PublicCatalogNativeSynchronizationEvidenceV1<TPostHeadExtension>> {
    const trustedScope = snapshotTrustedBoundedPublicRootScope(
      trustedCatalogScope,
      announcement,
    );
    const trustedDeployment = snapshotTrustedDeployment(deployment, trustedScope);
    return this.withScopeSerialization(
      computeAuthorCatalogScopeDigestV1(trustedScope),
      () => this.synchronizeBoundedPublicRootCatalogSerialized(
        remotePeerId,
        announcement,
        trustedScope,
        trustedDeployment,
        'any',
        signal,
      ),
    );
  }

  /** Fetch, fully verify, and durably initialize exactly one empty genesis. */
  async bootstrapEmptyBoundedPublicRootCatalog(
    remotePeerId: string,
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    trustedCatalogScope: AuthorCatalogScopeV1,
    deployment: CatalogSealDeploymentProfileV1,
    signal?: AbortSignal,
  ): Promise<Rfc64PublicCatalogNativeGenesisEvidenceV1> {
    const trustedScope = snapshotTrustedBoundedPublicRootScope(
      trustedCatalogScope,
      announcement,
    );
    const trustedDeployment = snapshotTrustedDeployment(deployment, trustedScope);
    return this.withScopeSerialization(
      computeAuthorCatalogScopeDigestV1(trustedScope),
      async () => {
        const evidence = await this.synchronizeBoundedPublicRootCatalogSerialized(
          remotePeerId,
          announcement,
          trustedScope,
          trustedDeployment,
          'genesis',
          signal,
        );
        if (evidence.inventoryRowCount !== 0 || !('stagedObjectCount' in evidence)) {
          fail('catalog-native-receiver-slice', 'genesis bootstrap returned successor evidence');
        }
        return evidence;
      },
    );
  }

  private async synchronizeBoundedPublicRootCatalogSerialized(
    remotePeerId: string,
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    trustedCatalogScope: Readonly<AuthorCatalogScopeV1>,
    deployment: CatalogSealDeploymentProfileV1,
    expected: 'any' | 'genesis' | 'one-successor',
    signal: AbortSignal | undefined,
  ): Promise<Rfc64PublicCatalogNativeSynchronizationEvidenceV1<TPostHeadExtension>> {
    throwIfAborted(signal);
    const fetchedHead = await this.fetchCatalogHeadWithCacheV1(
      remotePeerId,
      announcement,
      signal,
    );
    if (fetchedHead === null) {
      fail('catalog-native-receiver-not-found', 'announced catalog head was not found');
    }
    const head = fetchedHead.envelope;
    assertFetchedHeadMatchesTrustedScope(head, trustedCatalogScope);
    if (expected === 'genesis' || (expected === 'any' && claimsGenesisHistory(head))) {
      return this.bootstrapEmptyBoundedPublicRootCatalogFetched(
        remotePeerId,
        announcement,
        trustedCatalogScope,
        fetchedHead,
        signal,
      );
    }
    if (expected === 'one-successor' && claimsGenesisHistory(head)) {
      fail('catalog-native-receiver-slice', 'one-row synchronization does not accept genesis');
    }
    if (expected === 'one-successor' && head.payload.totalRows !== '1') {
      fail('catalog-native-receiver-slice', 'one-row synchronization does not accept multi-row heads');
    }
    return this.synchronizeBoundedPublicRootCatalogFetched(
      remotePeerId,
      announcement,
      trustedCatalogScope,
      deployment,
      fetchedHead,
      signal,
    );
  }

  private async bootstrapEmptyBoundedPublicRootCatalogFetched(
    remotePeerId: string,
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    trustedCatalogScope: Readonly<AuthorCatalogScopeV1>,
    fetchedHead: FetchedRfc64PublicCatalogHeadV1,
    signal: AbortSignal | undefined,
  ): Promise<Rfc64PublicCatalogNativeGenesisEvidenceV1> {
    const head = fetchedHead.envelope;
    assertEmptyGenesisHead(head);
    const catalogScopeDigest = computeAuthorCatalogScopeDigestV1(trustedCatalogScope);
    const inventoryDigest = computeRfc64AppliedInventoryDigestV1({
      catalogScopeDigest,
      rows: [],
    });
    const current = this.options.inventory.readAppliedCatalogHeadV1(
      catalogScopeDigest,
      head.payload.authorAddress,
    );
    const replay = assertEmptyGenesisHistory(current, head, inventoryDigest);
    const scope = nativeScope(announcement, trustedCatalogScope, head);
    const fetchedDelegation = await this.fetchDirectAuthorCatalogIssuerDelegation(
      remotePeerId,
      scope,
      head,
      trustedCatalogScope,
      signal,
    );
    // A self-signed head is not catalog authority. Persist it only after the
    // trusted author delegation above has bound this exact issuer and scope.
    await this.stageVerifiedControlObjectV1(
      fetchedHead,
      'authorized catalog head could not be staged for restart-safe recovery',
    );
    const fetchedDirectory = await this.fetchCatalogObjectWithCacheV1(
      remotePeerId,
      scope,
      AUTHOR_CATALOG_DIRECTORY_NODE_OBJECT_TYPE_V1,
      head.payload.directoryRootDigest,
      signal,
    );
    if (fetchedDirectory === null) {
      fail('catalog-native-receiver-not-found', 'genesis directory root was not found');
    }
    try {
      assertSignedAuthorCatalogDirectoryNodeEnvelopeV1(
        fetchedDirectory.envelope,
        head.payload.bucketCount,
      );
      const directory = fetchedDirectory.envelope;
      assertAuthorCatalogDirectoryNodeScopeBindingV1(
        directory.payload,
        deriveAuthorCatalogScopeFromHeadV1(head.payload),
      );
      if (directory.issuer !== head.issuer) {
        throw new Error('genesis directory issuer differs from head');
      }
      const path = verifyAuthorCatalogDirectoryPathV1(head, [directory], '0' as never);
      const descriptor = readVerifiedAuthorCatalogBucketDescriptorV1(path, head);
      if (
        descriptor.bucketId !== '0'
        || descriptor.bucketDigest !== ZERO_DIGEST32_V1
        || descriptor.rowCount !== '0'
        || descriptor.byteLength !== '0'
      ) {
        throw new Error('genesis directory descriptor is not canonically empty');
      }
    } catch (cause) {
      fail('catalog-native-receiver-catalog', 'empty genesis directory is invalid', cause);
    }
    await this.stageVerifiedControlObjectV1(
      fetchedDirectory,
      'verified genesis directory could not be staged for restart-safe recovery',
    );

    try {
      await this.options.controlObjects.stageVerifiedObjects([
        fetchedDelegation,
        fetchedDirectory,
        fetchedHead,
      ]);
    } catch (cause) {
      fail('catalog-native-receiver-catalog', 'verified genesis objects could not be staged', cause);
    }
    await this.admitBeforeSemanticTransitionV1({
      catalogScope: trustedCatalogScope,
      policyDigest: announcement.policyDigest,
      catalogHeadDigest: head.objectDigest as Digest32V1,
    }, signal);

    const legacySwmBoundaryLease = await acquireLegacySwmBoundaryReceiverLeaseV1(
      trustedCatalogScope,
      this.options.acquireLegacySwmBoundaryLease,
      this.options.resolveLegacySwmBoundaryEvidence,
      this.options.resolveColdBootstrapLegacySwmGraphAllowlist,
      replay,
    );
    try {
      await assertColdBootstrapHasNoOmittedSemanticStateV1(
        this.options.store,
        trustedCatalogScope,
        [],
        async () => legacySwmBoundaryLease.evidence.graphAllowlist,
      );
      const precommitLifecycle = await this.runBeforeAppliedHeadCommitV1(
        Object.freeze({
          catalogScope: trustedCatalogScope,
          policyDigest: announcement.policyDigest,
          catalogHeadDigest: head.objectDigest as Digest32V1,
          inventoryDigest,
          rows: Object.freeze([]),
        }),
        signal,
        'catalog applied-head precommit rejected the exact empty inventory',
      );

      let appliedHeadStatus: 'applied' | 'existing';
      try {
        if (replay) {
          appliedHeadStatus = 'existing';
        } else {
          try {
            throwIfAborted(signal);
            appliedHeadStatus = this.options.inventory.compareAndSwapAppliedCatalogHeadV1({
              catalogScopeDigest,
              authorAddress: head.payload.authorAddress,
              expectedCurrentCatalogHeadDigest: null,
              currentCatalogHeadDigest: head.objectDigest as Digest32V1,
              appliedInventoryDigest: inventoryDigest,
              catalogVersion: head.payload.version,
              inventoryRowCount: '0' as never,
            }).status;
          } catch (cause) {
            if (signal?.aborted && cause === signal.reason) throw cause;
            const reconciled = this.options.inventory.readAppliedCatalogHeadV1(
              catalogScopeDigest,
              head.payload.authorAddress,
            );
            if (!isExactEmptyGenesisSnapshot(reconciled, head, inventoryDigest)) {
              fail(
                'catalog-native-receiver-history',
                'genesis applied-head CAS lost to a different durable history',
                cause,
              );
            }
            appliedHeadStatus = 'existing';
          }
        }
        const postRead = this.options.inventory.readAppliedCatalogHeadV1(
          catalogScopeDigest,
          head.payload.authorAddress,
        );
        if (!isExactEmptyGenesisSnapshot(postRead, head, inventoryDigest)) {
          fail(
            'catalog-native-receiver-history',
            'empty genesis durable post-read differs in head, digest, version, or row count',
          );
        }
      } catch (cause) {
        await this.rollbackAppliedHeadPrecommitV1(precommitLifecycle.transaction, cause);
        throw cause;
      }
      await precommitLifecycle.transaction?.commit();
      const afterAppliedHeadEvidence = await precommitLifecycle.afterAppliedHead?.(
        committedHeadTokenV1(
        head.objectDigest as Digest32V1,
        inventoryDigest,
        ),
      );
      await legacySwmBoundaryLease.retireAppliedAssets([]);
      return Object.freeze({
        inventoryDigest,
        catalogHeadDigest: head.objectDigest as Digest32V1,
        inventoryRowCount: 0 as const,
        activatedTripleCount: 0 as const,
        stagedObjectCount: 3 as const,
        appliedHeadStatus,
        ...(afterAppliedHeadEvidence === undefined
          ? {}
          : { postAppliedHeadExtension: afterAppliedHeadEvidence }),
      });
    } finally {
      legacySwmBoundaryLease.release();
    }
  }

  private async synchronizeBoundedPublicRootCatalogFetched(
    remotePeerId: string,
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    trustedCatalogScope: Readonly<AuthorCatalogScopeV1>,
    deployment: CatalogSealDeploymentProfileV1,
    fetchedHead: FetchedRfc64PublicCatalogHeadV1,
    signal: AbortSignal | undefined,
  ): Promise<Rfc64PublicCatalogNativeSuccessorEvidenceV1> {
    const head = fetchedHead.envelope;
    const expectedRowCount = assertBoundedSuccessorHead(head);
    const catalogScopeDigest = computeAuthorCatalogScopeDigestV1(trustedCatalogScope);
    const currentAppliedHead = this.options.inventory.readAppliedCatalogHeadV1(
      catalogScopeDigest,
      head.payload.authorAddress,
    );
    const scope = nativeScope(announcement, trustedCatalogScope, head);
    const fetchedDelegation = await this.fetchDirectAuthorCatalogIssuerDelegation(
      remotePeerId,
      scope,
      head,
      trustedCatalogScope,
      signal,
    );
    const historyDisposition = await this.classifyAndProveSuccessorHistoryV1(
      remotePeerId,
      scope,
      currentAppliedHead,
      head,
      expectedRowCount,
      trustedCatalogScope,
      signal,
    );
    // Keep authorization-incomplete network heads out of the durable cache.
    await this.stageVerifiedControlObjectV1(
      fetchedHead,
      'authorized catalog head could not be staged for restart-safe recovery',
    );

    const fetchedDirectory = await this.fetchCatalogObjectWithCacheV1(
      remotePeerId,
      scope,
      AUTHOR_CATALOG_DIRECTORY_NODE_OBJECT_TYPE_V1,
      head.payload.directoryRootDigest,
      signal,
    );
    if (fetchedDirectory === null) {
      fail('catalog-native-receiver-not-found', 'successor directory root was not found');
    }
    let directory: SignedAuthorCatalogDirectoryNodeEnvelopeV1;
    try {
      assertSignedAuthorCatalogDirectoryNodeEnvelopeV1(
        fetchedDirectory.envelope,
        head.payload.bucketCount,
      );
      directory = fetchedDirectory.envelope;
      assertAuthorCatalogDirectoryNodeScopeBindingV1(
        directory.payload,
        deriveAuthorCatalogScopeFromHeadV1(head.payload),
      );
      if (directory.issuer !== head.issuer) throw new Error('directory issuer differs from head');
    } catch (cause) {
      fail('catalog-native-receiver-catalog', 'directory root is not bound to the successor head', cause);
    }
    await this.stageVerifiedControlObjectV1(
      fetchedDirectory,
      'verified successor directory could not be staged for restart-safe recovery',
    );

    let directoryPathProof: ReturnType<typeof verifyAuthorCatalogDirectoryPathV1>;
    let descriptor: ReturnType<typeof readVerifiedAuthorCatalogBucketDescriptorV1>;
    try {
      directoryPathProof = verifyAuthorCatalogDirectoryPathV1(head, [directory], '0' as never);
      descriptor = readVerifiedAuthorCatalogBucketDescriptorV1(directoryPathProof, head);
    } catch (cause) {
      fail('catalog-native-receiver-catalog', 'successor directory path is invalid', cause);
    }
    const isEmptyTarget = expectedRowCount === 0;
    if (
      descriptor.rowCount !== head.payload.totalRows
      || (isEmptyTarget && (
        descriptor.bucketDigest !== ZERO_DIGEST32_V1
        || descriptor.byteLength !== '0'
      ))
      || (!isEmptyTarget && descriptor.bucketDigest === ZERO_DIGEST32_V1)
    ) {
      fail(
        'catalog-native-receiver-slice',
        'bounded receiver requires the canonical empty descriptor or one bucket containing the exact head row count',
      );
    }

    let target: Rfc64BoundedSuccessorTargetV1;
    if (isEmptyTarget) {
      target = Object.freeze({ kind: 'empty' as const });
    } else {
      const fetchedBucket = await this.fetchCatalogObjectWithCacheV1(
        remotePeerId,
        scope,
        AUTHOR_CATALOG_BUCKET_OBJECT_TYPE_V1,
        descriptor.bucketDigest,
        signal,
      );
      if (fetchedBucket === null) {
        fail('catalog-native-receiver-not-found', 'successor catalog bucket was not found');
      }
      let bucket: SignedAuthorCatalogBucketEnvelopeV1;
      try {
        assertSignedAuthorCatalogBucketEnvelopeV1(fetchedBucket.envelope);
        bucket = fetchedBucket.envelope;
        assertAuthorCatalogBucketScopeBindingV1(
          bucket.payload,
          deriveAuthorCatalogScopeFromHeadV1(head.payload),
        );
        if (
          bucket.issuer !== head.issuer
          || bucket.objectDigest !== descriptor.bucketDigest
          || bucket.payload.bucketId !== descriptor.bucketId
          || bucket.payload.rows.length !== expectedRowCount
          || bucket.payload.rows.length.toString() !== descriptor.rowCount
          || canonicalizeAuthorCatalogBucketPayloadBytesV1(bucket.payload).byteLength.toString()
            !== descriptor.byteLength
        ) {
          throw new Error('bucket differs from its verified directory descriptor');
        }
      } catch (cause) {
        fail('catalog-native-receiver-catalog', 'catalog bucket is not bound to its directory', cause);
      }
      await this.stageVerifiedControlObjectV1(
        fetchedBucket,
        'verified successor bucket could not be staged for restart-safe recovery',
      );
      target = Object.freeze({
        kind: 'bucket' as const,
        bucket,
        fetchedBucket,
      });
    }
    const preparedRows: Array<{
      readonly row: AuthorCatalogRowV1;
      readonly authorship: VerifiedAuthorCatalogRowAuthorshipSnapshotV1;
      readonly authorshipCapability: VerifiedAuthorCatalogRowAuthorshipV1;
      readonly projectionMetadata: ReturnType<typeof readVerifiedCgSharedProjectionMetadataV1>;
      readonly sealBinding: VerifiedCatalogSealBindingSnapshotV1;
      readonly sealBindingCapability: VerifiedCatalogSealBindingV1;
      readonly projectionBytes: Uint8Array;
      readonly expectedEvidence: Rfc64PublicCatalogInventoryEvidenceRowV1;
    }> = [];
    // Past authorization, rows come only from the verifier's frozen
    // snapshots, in bucket order, each with its own capability. The
    // transport-owned bucket is not read again, so a response mutated across
    // the awaits below cannot put another row beside a capability.
    let authorizedRows: readonly AuthorizedCatalogRowV1[] = [];
    if (target.kind === 'bucket') {
      throwIfAborted(signal);
      let authorshipCapabilities: readonly VerifiedAuthorCatalogRowAuthorshipV1[];
      try {
        // One bucket closure for every row instead of one per row (#2812).
        authorshipCapabilities = verifyAuthorCatalogBucketRowAuthorshipsV1({
          catalogIssuerDelegation: fetchedDelegation.envelope,
          catalogIssuerDelegationSignature: fetchedDelegation.issuerSignature,
          parentAuthorAgentEvidence: null,
          catalogHead: head,
          catalogHeadSignature: fetchedHead.issuerSignature,
          directoryPathEnvelopes: [directory],
          directoryPathSignatures: [fetchedDirectory.issuerSignature],
          directoryPathProof,
          catalogBucket: target.bucket,
          catalogBucketSignature: target.fetchedBucket.issuerSignature,
        });
      } catch (cause) {
        fail(
          'catalog-native-receiver-authorization',
          'catalog bucket rows are not authorized by the exact direct-author delegation closure',
          cause,
        );
      }
      authorizedRows = authorshipCapabilities.map((authorshipCapability) => {
        const authorship = readVerifiedAuthorCatalogRowAuthorshipV1(authorshipCapability);
        return { row: authorship.row, authorship, authorshipCapability };
      });
    }
    try {
      assertRfc64PublicCatalogExactSetBundleBytesV1(
        authorizedRows.map(({ row }) => row.transfer.byteLength),
      );
    } catch (cause) {
      fail(
        'catalog-native-receiver-slice',
        'signed catalog exact set exceeds the V1 aggregate bundle-byte ceiling',
        cause,
      );
    }
    for (const { row, authorship, authorshipCapability } of authorizedRows) {
      throwIfAborted(signal);

      const bundle = await this.fetchKaBundleWithCacheV1(
        remotePeerId,
        scope,
        row.transfer.blobDigest,
        row.transfer.byteLength,
        signal,
      );
      if (bundle === null) {
        fail(
          'catalog-native-receiver-incomplete',
          `catalog row ${row.kaId} names a KA bundle that the authorized provider cannot supply`,
        );
      }

      let projectionMetadata: ReturnType<typeof readVerifiedCgSharedProjectionMetadataV1>;
      let sealBinding: VerifiedCatalogSealBindingSnapshotV1;
      let sealBindingCapability: VerifiedCatalogSealBindingV1;
      let projectionBytes: Uint8Array;
      try {
        const transferred = verifyTransferredCatalogBundleV1(head, row, bundle, deployment);
        const transferredMetadata = readVerifiedTransferredCatalogBundleMetadataV1(
          transferred,
          head,
          row,
          deployment,
        );
        sealBindingCapability = transferredMetadata.catalogSealBinding;
        sealBinding = readVerifiedCatalogSealBindingV1(
          sealBindingCapability,
        );
        assertRecoverableAuthorAttestationCapabilityV1(sealBinding);
        const projection = verifyCgSharedProjectionV1(transferred, head, row, deployment);
        projectionMetadata = readVerifiedCgSharedProjectionMetadataV1(
          projection,
          transferred,
          head,
          row,
          deployment,
        );
        projectionBytes = readVerifiedCgSharedProjectionBytesV1(
          projection,
          transferred,
          head,
          row,
          deployment,
        );
      } catch (cause) {
        fail(
          'catalog-native-receiver-transfer',
          `KA bundle or shared projection verification failed for row ${row.kaId}`,
          cause,
        );
      }
      try {
        const receipt = await this.options.kaBundles.putKaBundle({
          blobDigest: row.transfer.blobDigest,
          bundleBytes: new Uint8Array(bundle),
        });
        if (
          receipt.durable !== true
          || receipt.blobDigest !== row.transfer.blobDigest
          || receipt.byteLength.toString() !== row.transfer.byteLength
        ) {
          throw new Error('KA-bundle store returned a different durable receipt');
        }
      } catch (cause) {
        fail(
          'catalog-native-receiver-catalog',
          `verified KA bundle for row ${row.kaId} could not be checkpointed`,
          cause,
        );
      }
      const expectedEvidence = Object.freeze({
        kaId: row.kaId,
        catalogRowDigest: projectionMetadata.catalogRowDigest,
        contentDigest: projectionMetadata.projectionDigest,
        sealDigest: sealBinding.sealDigest,
        bundleDigest: row.transfer.blobDigest,
        kaUal: projectionMetadata.kaUal,
        activatedTripleCount: Number(projectionMetadata.publicTripleCount),
      }) satisfies Rfc64PublicCatalogInventoryEvidenceRowV1;
      preparedRows.push(Object.freeze({
        row,
        authorship,
        authorshipCapability,
        projectionMetadata,
        sealBinding,
        sealBindingCapability,
        projectionBytes,
        expectedEvidence,
      }));
    }

    const expectedRows = preparedRows.map((prepared) => prepared.expectedEvidence);
    // Fail closed on exact count/order/UAL/content evidence before the first
    // semantic mutation. The second call below joins these expectations to
    // independent exact post-reads.
    try {
      verifyRfc64PublicCatalogInventoryCompletenessV1({
        catalogScope: trustedCatalogScope,
        expectedTotalRows: head.payload.totalRows as CountV1,
        expectedRows,
        observedRows: expectedRows,
      });
    } catch (cause) {
      fail(
        'catalog-native-receiver-catalog',
        'signed catalog rows do not form one exact bounded inventory',
        cause,
      );
    }
    await this.admitBeforeSemanticTransitionV1({
      catalogScope: trustedCatalogScope,
      policyDigest: announcement.policyDigest,
      catalogHeadDigest: head.objectDigest as Digest32V1,
    }, signal);

    // The durable applied-head points at the only catalog closure allowed to
    // own materialization removals. Reconstruct and re-authorize that exact
    // predecessor after every target row/bundle has verified, but before the
    // first semantic mutation. This also makes exact-head replay a repair path
    // for a prior indeterminate removal failure.
    // Every bounded successor is a complete signed exact set. A receiver with
    // no applied-head record can therefore initialize directly from the
    // authenticated current snapshot without replaying historical versions.
    // Only the seals of ended rows of the list before registration go.
    // Existing receivers still reconstruct their exact durable predecessor so
    // only rows owned by that applied closure may be removed.
    const predecessorRows = historyDisposition === 'cold-bootstrap'
      ? await endedOwnerListRowsV1(this.options, trustedCatalogScope, preparedRows, this.#verifyIssuerSignature)
      : historyDisposition === 'replay'
        // A fresh receiver may initialize directly from a bounded current
        // exact set and therefore has no obligation to stage version N-1.
        // On exact-head replay, the already-authenticated target closure is
        // itself the durable applied closure whose rows own any repair/removal
        // decision. Requiring target.previousHeadDigest here made the first
        // retry after a successful cold bootstrap fail despite exact durable
        // target state.
        ? Object.freeze(preparedRows.map(({ row }) => row))
        : await loadExactAppliedCatalogRowsForSnapshotV1(
          this.options.controlObjects,
          currentAppliedHead,
          trustedCatalogScope,
          this.#verifyIssuerSignature,
        );
    const legacySwmBoundaryLease = await acquireLegacySwmBoundaryReceiverLeaseV1(
      trustedCatalogScope,
      this.options.acquireLegacySwmBoundaryLease,
      this.options.resolveLegacySwmBoundaryEvidence,
      historyDisposition === 'cold-bootstrap'
        ? this.options.resolveColdBootstrapLegacySwmGraphAllowlist
        : undefined,
      historyDisposition === 'replay',
    );
    try {
      const legacySwmBoundaryEvidence = legacySwmBoundaryLease.evidence;
      for (const prepared of preparedRows) {
        const lateAssertionVersion = legacySwmBoundaryEvidence
          .lateAssertionVersionByKaUal.get(prepared.projectionMetadata.kaUal);
        if (
          lateAssertionVersion !== undefined
          && BigInt(prepared.row.assertionVersion) < BigInt(lateAssertionVersion)
        ) {
          fail(
            'catalog-native-receiver-history',
            `catalog target row ${prepared.row.kaId} precedes its durable late SWM generation`,
          );
        }
      }
      const targetKaIds = new Set(preparedRows.map(({ row }) => row.kaId));
      const endedRows = (this.options.openPublishes?.withLeftRows(catalogScopeDigest, predecessorRows) ?? predecessorRows).filter((row) => !targetKaIds.has(row.kaId));
      const plannedRemovals = endedRows.map((row) => planOwnedRowRemoval(trustedCatalogScope, row));
      const transitionLocations = [
        ...plannedRemovals.map((removal) => transitionLocationFromRemoval(removal)),
        ...preparedRows.map((prepared) => transitionLocationFromTarget(head, prepared.row, prepared.sealBinding)),
      ];
      if (historyDisposition === 'cold-bootstrap') {
        await assertColdBootstrapHasNoOmittedSemanticStateV1(
          this.options.store,
          trustedCatalogScope,
          transitionLocations,
          async () => legacySwmBoundaryEvidence.graphAllowlist,
        );
      }
      try {
        // Every exact bundle crossed its immutable durability barrier directly
        // after verification above. This preserves restart/failover progress
        // without making a staged-only head authoritative.
        const verifiedObjects = [
          fetchedDelegation,
          fetchedHead,
          fetchedDirectory,
        ];
        if (target.kind === 'bucket') verifiedObjects.push(target.fetchedBucket);
        await this.options.controlObjects.stageVerifiedObjects(verifiedObjects);
      } catch (cause) {
        fail(
          'catalog-native-receiver-catalog',
          'verified catalog objects or KA bundles could not be staged',
          cause,
        );
      }

      // What each place held when its turn came, and which of them this list has written to.
      const transitionJournal: Readonly<Rfc64SemanticTransitionPreimageV1>[] = [];
      const touched = new Set<Readonly<Rfc64SemanticTransitionPreimageV1>>();
      // With the write lock of each kept place's asset.
      const kept = new Map<Readonly<Rfc64SemanticTransitionPreimageV1>, string>();
      const left: LeftForPublishV1 = { listed: [], ended: [] };
      const removedRows: Rfc64PublicCatalogNativeRemovedRowEvidenceV1[] = [];
      const activatedRows: Rfc64PublicCatalogNativeActivatedRowEvidenceV1[] = [];
      const activatedPrecommitRows: Rfc64PublicCatalogNativePrecommitRowPlanV1[] = [];
      let completion!: ReturnType<typeof verifyRfc64PublicCatalogInventoryCompletenessV1>;
      let activatedTripleCount = 0;
      const restoreExactPredecessorAfterFailure = async (
        cause: unknown,
        failureStage: 'semantic transition' | 'catalog applied-head precommit',
      ): Promise<void> => {
        try {
          await restoreSemanticTransitionV1(this.options.store, transitionJournal.filter((place) => touched.has(place)));
          await restoreSealsBesideLaterSharesV1(this.options.store, this.options.writeLocks ?? new Map(), kept);
        } catch (rollbackCause) {
          fail(
            'catalog-native-receiver-activation',
            `${failureStage} failed and its exact predecessor rollback also failed`,
            new AggregateError([cause, rollbackCause]),
          );
        }
      };
      try {
        for (const [index, removal] of plannedRemovals.entries()) {
          throwIfAborted(signal);
          if (historyDisposition === 'cold-bootstrap') {
            await removeEndedOwnerListSealV1(this.options.store, this.options.writeLocks ?? new Map(),
              trustedCatalogScope.contextGraphId, removal, kept);
            continue;
          }
          const lock = swmKaWriteLockKey(head.payload.contextGraphId, undefined, removal.kaUal);
          const outcome = await withKeyedLocks(this.options.writeLocks ?? new Map(), [lock], async () => {
            const held = await readHeldUnderLockV1(this.options.store, transitionJournal, transitionLocations[index]!);
            if (await endRowBesideLaterShareV1(this.options.store, trustedCatalogScope, held, kept, endedRows[index]!)) return 'kept-later-share';
            if (await this.options.openPublishes?.keepsPlace(trustedCatalogScope, removal.kaUal, held)) {
              left.ended.push(endedRows[index]!);
              return 'left-for-publish';
            }
            touched.add(held);
            return deactivateExactOwnedPublicProjection(this.options.store, removal);
          });
          if (outcome === 'removed') removedRows.push(removal);
        }
        for (const [index, prepared] of preparedRows.entries()) {
          throwIfAborted(signal);
          const { kaUal, publicTripleCount } = prepared.projectionMetadata;
          const activation = await withKeyedLocks(
            this.options.writeLocks ?? new Map(),
            [swmKaWriteLockKey(head.payload.contextGraphId, undefined, kaUal)],
            async () => {
              const place = transitionLocations[plannedRemovals.length + index]!;
              const held = await readHeldUnderLockV1(this.options.store, transitionJournal, place);
              const unwritten = unchangedListedAssetV1(held, prepared)
                ?? await keepLaterShareThanListedV1(this.options.store, trustedCatalogScope, held, kept, prepared);
              if (unwritten !== undefined) return unwritten;
              if (await this.options.openPublishes?.keepsPlace(trustedCatalogScope, kaUal, held, prepared.row)) {
                left.listed.push(kaUal);
                return keepHeldShareV1(trustedCatalogScope, held, kept, prepared);
              }
              touched.add(held);
              return activateExactPublicProjection(this.options.store, head, prepared.row, kaUal,
                prepared.projectionBytes, Number(publicTripleCount), prepared.sealBinding);
            },
          );
          activatedRows.push(Object.freeze({
            ...activation.evidence,
            swmGraph: activation.swmGraph,
            publicQuadsDigest: activation.publicQuadsDigest,
            authorship: prepared.authorship,
          }));
          activatedPrecommitRows.push(Object.freeze({
            authorship: prepared.authorshipCapability,
            sealBinding: prepared.sealBindingCapability,
            publicQuadsDigest: activation.publicQuadsDigest,
          }));
        }
        completion = verifyRfc64PublicCatalogInventoryCompletenessV1({
          catalogScope: trustedCatalogScope,
          expectedTotalRows: head.payload.totalRows as CountV1,
          expectedRows,
          observedRows: activatedRows.map((row) => ({
            kaId: row.kaId,
            catalogRowDigest: row.catalogRowDigest,
            contentDigest: row.contentDigest,
            sealDigest: row.sealDigest,
            bundleDigest: row.bundleDigest,
            kaUal: row.kaUal,
            activatedTripleCount: row.activatedTripleCount,
          })),
        });
        activatedTripleCount = activatedRows.reduce(
          (total, row) => total + row.activatedTripleCount,
          0,
        );
        if (!Number.isSafeInteger(activatedTripleCount)) {
          fail(
            'catalog-native-receiver-activation',
            'total activated triple count is not a safe integer',
          );
        }
      } catch (cause) {
        await restoreExactPredecessorAfterFailure(cause, 'semantic transition');
        if (signal?.aborted && cause === signal.reason) throw cause;
        if (cause instanceof Rfc64PublicCatalogNativeReceiverErrorV1) throw cause;
        fail(
          'catalog-native-receiver-activation',
          'semantic transition failed after mutation began',
          cause,
        );
      }

      const precommitLifecycle = await this.runBeforeAppliedHeadCommitV1(
        Object.freeze({
          catalogScope: trustedCatalogScope,
          policyDigest: announcement.policyDigest,
          catalogHeadDigest: head.objectDigest as Digest32V1,
          inventoryDigest: completion.inventoryDigest,
          rows: Object.freeze(activatedPrecommitRows),
        }),
        signal,
        'catalog applied-head precommit rejected the exact activated inventory',
        (cause) => restoreExactPredecessorAfterFailure(
          cause,
          'catalog applied-head precommit',
        ),
        (kaIds) => releaseSupersededRows(this.options.store, this.options.writeLocks ?? new Map(),
          trustedCatalogScope.contextGraphId, predecessorRows, preparedRows, transitionJournal, touched, kaIds),
      );

      let appliedHeadStatus: 'applied' | 'existing';
      let headCommitDisposition: 'predecessor' | 'target' | 'indeterminate' =
        historyDisposition === 'replay' ? 'target' : 'predecessor';
      let precommitFinalized = false;
      const finalizeTargetTransition = async (): Promise<void> => {
        if (precommitFinalized) return;
        // Set the fence before invoking operator code. A throwing commit hook
        // cannot make a known-durable target safe to roll back to its predecessor.
        precommitFinalized = true;
        await precommitLifecycle.transaction?.commit();
      };
      const rollbackRejectedTransition = async (cause: unknown): Promise<void> => {
        const rollbackFailures: unknown[] = [];
        try {
          await this.rollbackAppliedHeadPrecommitV1(precommitLifecycle.transaction, cause);
        } catch (rollbackCause) {
          rollbackFailures.push(rollbackCause);
        }
        try {
          await restoreExactPredecessorAfterFailure(cause, 'catalog applied-head precommit');
        } catch (rollbackCause) {
          rollbackFailures.push(rollbackCause);
        }
        if (rollbackFailures.length > 0) {
          fail(
            'catalog-native-receiver-activation',
            'rejected catalog head could not restore one exact SWM/VM predecessor',
            new AggregateError([cause, ...rollbackFailures]),
          );
        }
      };
      try {
        if (historyDisposition === 'replay') {
          if (currentAppliedHead!.appliedInventoryDigest !== completion.inventoryDigest) {
            fail(
              'catalog-native-receiver-history',
              'durable applied-head digest differs from exact semantic post-read',
            );
          }
          appliedHeadStatus = 'existing';
        } else {
          try {
            throwIfAborted(signal);
            const casResult = this.options.inventory.compareAndSwapAppliedCatalogHeadV1({
              catalogScopeDigest,
              authorAddress: head.payload.authorAddress,
              expectedCurrentCatalogHeadDigest: historyDisposition === 'cold-bootstrap'
                ? null
                : currentAppliedHead!.currentCatalogHeadDigest,
              currentCatalogHeadDigest: head.objectDigest as Digest32V1,
              appliedInventoryDigest: completion.inventoryDigest,
              catalogVersion: head.payload.version,
              inventoryRowCount: head.payload.totalRows,
            });
            headCommitDisposition = 'target';
            appliedHeadStatus = casResult.status;
          } catch (cause) {
            if (signal?.aborted && cause === signal.reason) throw cause;
            // The CAS adapter can throw after its durable write. Until its exact
            // state is read, predecessor rollback is unsafe.
            headCommitDisposition = 'indeterminate';
            let reconciled: ReturnType<
              typeof this.options.inventory.readAppliedCatalogHeadV1
            >;
            try {
              reconciled = this.options.inventory.readAppliedCatalogHeadV1(
                catalogScopeDigest,
                head.payload.authorAddress,
              );
            } catch (reconciliationCause) {
              fail(
                'catalog-native-receiver-history',
                'applied-head CAS outcome is indeterminate; target SWM/VM state is retained',
                new AggregateError([cause, reconciliationCause]),
              );
            }
            if (
              reconciled === null
              || reconciled.currentCatalogHeadDigest !== head.objectDigest
              || !isExactAppliedSuccessorSnapshot(
                reconciled,
                head,
                completion.inventoryDigest,
              )
            ) {
              headCommitDisposition = 'predecessor';
              fail(
                'catalog-native-receiver-history',
                'applied-head CAS lost outside the serialized receiver; semantic state requires repair',
                cause,
              );
            }
            headCommitDisposition = 'target';
            appliedHeadStatus = 'existing';
          }
        }
        // Once the exact target head is known durable, SWM and VM are the target
        // generation. Finalize that recovery unit before a diagnostic post-read:
        // a later read fault must never restore VM behind the committed head.
        // What the list lacks is noted first: it is the applied one from here on, whatever fails after this.
        this.options.openPublishes?.note(catalogScopeDigest, head.objectDigest, left);
        await finalizeTargetTransition();
        const durablePostRead = this.options.inventory.readAppliedCatalogHeadV1(
          catalogScopeDigest,
          head.payload.authorAddress,
        );
        if (!isExactAppliedSuccessorSnapshot(
          durablePostRead,
          head,
          completion.inventoryDigest,
        )) {
          fail(
            'catalog-native-receiver-history',
            'successor durable post-read differs in head, digest, version, or exact row count',
          );
        }
      } catch (cause) {
        if (headCommitDisposition === 'predecessor') {
          await rollbackRejectedTransition(cause);
        } else {
          // A confirmed or possibly committed CAS fences predecessor rollback.
          // Keep both semantic journals on the target for exact durable repair.
          this.options.openPublishes?.note(catalogScopeDigest, head.objectDigest, left);
          await finalizeTargetTransition();
        }
        throw cause;
      }

      // This is intentionally outside the transaction/CAS catch. At this point
      // the exact head and primary transaction are durable and the post-read has
      // succeeded. A cleanup failure is retryable by replay, never by restoring
      // the predecessor behind an already-committed head.
      const afterAppliedHeadEvidence = await precommitLifecycle.afterAppliedHead?.(
        committedHeadTokenV1(
          head.objectDigest as Digest32V1,
          completion.inventoryDigest,
        ),
      );
      await legacySwmBoundaryLease.retireAppliedAssets(preparedRows.map((prepared) => (
        Object.freeze({
          kaUal: prepared.projectionMetadata.kaUal,
          assertionVersion: prepared.row.assertionVersion,
        })
      )));
      this.options.openPublishes?.assertComplete(left);

      if (activatedRows.length === 1) {
        const [only] = activatedRows;
        if (only === undefined) {
          fail('catalog-native-receiver-activation', 'one-row completion lost its activation row');
        }
        return Object.freeze({
          inventoryDigest: completion.inventoryDigest,
          catalogHeadDigest: head.objectDigest as Digest32V1,
          catalogRowDigest: only.catalogRowDigest,
          contentDigest: only.contentDigest,
          bundleDigest: only.bundleDigest,
          kaUal: only.kaUal,
          inventoryRowCount: 1 as const,
          activatedTripleCount: only.activatedTripleCount,
          swmGraph: only.swmGraph,
          authorship: only.authorship,
          removedRows: Object.freeze(removedRows),
          removedRowCount: removedRows.length,
          appliedHeadStatus,
          ...(afterAppliedHeadEvidence === undefined
            ? {}
            : { postAppliedHeadExtension: afterAppliedHeadEvidence }),
        });
      }
      return Object.freeze({
        inventoryDigest: completion.inventoryDigest,
        catalogHeadDigest: head.objectDigest as Digest32V1,
        inventoryRowCount: activatedRows.length,
        activatedTripleCount,
        rows: Object.freeze(activatedRows),
        removedRows: Object.freeze(removedRows),
        removedRowCount: removedRows.length,
        appliedHeadStatus,
        ...(afterAppliedHeadEvidence === undefined
          ? {}
          : { postAppliedHeadExtension: afterAppliedHeadEvidence }),
      });
    } finally {
      legacySwmBoundaryLease.release();
    }
  }

  private async fetchDirectAuthorCatalogIssuerDelegation(
    remotePeerId: string,
    scope: Rfc64PublicCatalogNativeFetchScopeV1,
    head: SignedAuthorCatalogHeadEnvelopeV1,
    trustedCatalogScope: Readonly<AuthorCatalogScopeV1>,
    signal: AbortSignal | undefined,
  ): Promise<FetchedRfc64PublicCatalogObjectV1 & {
    readonly envelope: SignedAuthorCatalogIssuerDelegationEnvelopeV1;
  }> {
    let fetched: FetchedRfc64PublicCatalogObjectV1 | null;
    try {
      fetched = await this.fetchCatalogObjectWithCacheV1(
        remotePeerId,
        scope,
        AUTHOR_CATALOG_ISSUER_DELEGATION_OBJECT_TYPE_V1,
        head.payload.catalogIssuerDelegationDigest,
        signal,
      );
    } catch (cause) {
      if (signal?.aborted) throw signal.reason;
      fail(
        'catalog-native-receiver-authorization',
        'catalog issuer delegation fetch or generic signature verification failed',
        cause,
      );
    }
    if (fetched === null) {
      fail('catalog-native-receiver-not-found', 'catalog issuer delegation was not found');
    }
    throwIfAborted(signal);
    try {
      assertRfc64ExactIssuerSignatureProofV1(
        fetched.envelope,
        fetched.issuerSignature,
      );
      assertSignedAuthorCatalogIssuerDelegationEnvelopeV1(fetched.envelope);
      assertDirectAuthorCatalogIssuerDelegationBindingV1(
        fetched.envelope,
        head,
        trustedCatalogScope,
      );
    } catch (cause) {
      fail(
        'catalog-native-receiver-authorization',
        'catalog issuer delegation is not the exact direct-author authority for this head',
        cause,
      );
    }
    await this.stageVerifiedControlObjectV1(
      fetched,
      'verified catalog issuer delegation could not be staged for restart-safe recovery',
    );
    return Object.freeze({
      envelope: fetched.envelope,
      issuerSignature: fetched.issuerSignature,
    });
  }

  private async classifyAndProveSuccessorHistoryV1(
    remotePeerId: string,
    scope: Rfc64PublicCatalogNativeFetchScopeV1,
    current: AppliedCatalogHeadSnapshotV1 | null,
    target: SignedAuthorCatalogHeadEnvelopeV1,
    expectedRowCount: number,
    trustedCatalogScope: Readonly<AuthorCatalogScopeV1>,
    signal: AbortSignal | undefined,
  ): Promise<Rfc64SuccessorHistoryDispositionV1> {
    if (
      current === null
      || current.currentCatalogHeadDigest === target.objectDigest
      || BigInt(current.catalogVersion) + 1n === BigInt(target.payload.version)
    ) {
      return classifySuccessorHistory(current, target, expectedRowCount);
    }

    const currentVersion = BigInt(current.catalogVersion);
    const targetVersion = BigInt(target.payload.version);
    if (
      targetVersion <= currentVersion
      || targetVersion - currentVersion - 1n
        > BigInt(RFC64_CATALOG_HEAD_LINEAGE_WINDOW_V1)
    ) {
      fail(
        'catalog-native-receiver-history',
        'coalesced successor is outside the bounded signed-lineage window',
      );
    }

    let lineage: Awaited<ReturnType<typeof walkRfc64BoundedCatalogHeadLineageV1<
      FetchedRfc64PublicCatalogObjectV1
    >>>;
    try {
      lineage = await walkRfc64BoundedCatalogHeadLineageV1({
        target,
        catalogScope: trustedCatalogScope,
        anchorHeadDigest: current.currentCatalogHeadDigest,
        readPredecessor: async (predecessorDigest) => {
          throwIfAborted(signal);
          const fetched = await this.fetchCatalogObjectWithCacheV1(
            remotePeerId,
            scope,
            AUTHOR_CATALOG_HEAD_OBJECT_TYPE_V1,
            predecessorDigest,
            signal,
          );
          if (fetched === null) return null;
          assertSignedAuthorCatalogHeadEnvelopeV1(fetched.envelope);
          return Object.freeze({ head: fetched.envelope, evidence: fetched });
        },
      });
    } catch (cause) {
      fail(
        'catalog-native-receiver-history',
        'coalesced successor has an invalid signed predecessor lineage',
        cause,
      );
    }

    if (
      lineage.disposition !== 'anchor'
      || BigInt(lineage.terminalChild.payload.version) !== currentVersion + 1n
    ) {
      if (lineage.disposition === 'missing') {
        fail('catalog-native-receiver-not-found', 'coalesced successor predecessor head was not found');
      }
      fail(
        'catalog-native-receiver-history',
        'coalesced successor does not descend from the durable current head',
      );
    }
    try {
      for (
        let offset = 0;
        offset < lineage.ancestors.length;
        offset += RFC64_CONTROL_OBJECT_STORE_MAX_STAGE_OBJECTS
      ) {
        await this.options.controlObjects.stageVerifiedObjects(lineage.ancestors.map(
          ({ evidence }) => evidence,
        ).slice(
          offset,
          offset + RFC64_CONTROL_OBJECT_STORE_MAX_STAGE_OBJECTS,
        ));
      }
    } catch (cause) {
      fail(
        'catalog-native-receiver-catalog',
        'verified coalesced successor lineage could not be staged',
        cause,
      );
    }
    return 'monotonic-successor';
  }

  private async fetchCatalogHeadWithCacheV1(
    remotePeerId: string,
    announcement: Rfc64PublicCatalogHeadAnnouncementV1,
    signal: AbortSignal | undefined,
  ): Promise<FetchedRfc64PublicCatalogHeadV1 | null> {
    const cached = this.options.controlObjects.getVerifiedObject === undefined
      ? await this.options.controlObjects.getVerifiedObjectByDigest({
        objectDigest: announcement.catalogHeadObjectDigest,
        verifyIssuerSignature: this.#verifyIssuerSignature,
      })
      : await this.options.controlObjects.getVerifiedObject({
        objectDigest: announcement.catalogHeadObjectDigest,
        signatureVariantDigest: announcement.signatureVariantDigest,
        verifyIssuerSignature: this.#verifyIssuerSignature,
      });
    if (cached !== null) {
      assertSignedAuthorCatalogHeadEnvelopeV1(cached.envelope);
      const signatureVariantDigest = computeControlSignatureVariantDigestHex(
        cached.envelope.objectDigest,
        cached.envelope.signature,
      );
      if (signatureVariantDigest === announcement.signatureVariantDigest) {
        this.#controlObjectCacheHits += 1;
        return Object.freeze({
          envelope: cached.envelope,
          issuerSignature: cached.issuerSignature,
        });
      }
    }
    this.#controlObjectNetworkFetches += 1;
    return this.options.headTransport.fetchCatalogHead(
      remotePeerId,
      announcement,
      { timeoutMs: this.#timeoutMs, signal },
    );
  }

  private async fetchCatalogObjectWithCacheV1(
    remotePeerId: string,
    scope: Rfc64PublicCatalogNativeFetchScopeV1,
    targetObjectType: string,
    targetObjectDigest: Digest32V1,
    signal: AbortSignal | undefined,
  ): Promise<FetchedRfc64PublicCatalogObjectV1 | null> {
    const cached = await this.options.controlObjects.getVerifiedObjectByDigest({
      objectDigest: targetObjectDigest,
      verifyIssuerSignature: this.#verifyIssuerSignature,
    });
    if (cached !== null && cached.envelope.objectType === targetObjectType) {
      this.#controlObjectCacheHits += 1;
      return Object.freeze({
        envelope: cached.envelope,
        issuerSignature: cached.issuerSignature,
      });
    }
    this.#controlObjectNetworkFetches += 1;
    return this.options.contentTransport.fetchCatalogObject(
      remotePeerId,
      {
        ...scope,
        kind: RFC64_PUBLIC_CATALOG_OBJECT_FETCH_KIND_V1,
        targetObjectType,
        targetObjectDigest,
      },
      { timeoutMs: this.#timeoutMs, signal },
    );
  }

  private async fetchKaBundleWithCacheV1(
    remotePeerId: string,
    scope: Rfc64PublicCatalogNativeFetchScopeV1,
    blobDigest: Digest32V1,
    byteLength: string,
    signal: AbortSignal | undefined,
  ): Promise<Uint8Array | null> {
    const cached = this.options.kaBundles.readKaBundleByDigest === undefined
      ? null
      : await this.options.kaBundles.readKaBundleByDigest(blobDigest);
    if (cached !== null) {
      this.#kaBundleCacheHits += 1;
      this.#kaBundleCacheBytes += cached.byteLength;
      return cached;
    }
    this.#kaBundleNetworkFetches += 1;
    const fetched = await this.options.contentTransport.fetchKaBundle(
      remotePeerId,
      {
        ...scope,
        kind: RFC64_PUBLIC_CATALOG_BUNDLE_FETCH_KIND_V1,
        blobDigest,
        byteLength: byteLength as never,
      },
      { timeoutMs: this.#timeoutMs, signal },
    );
    if (fetched !== null) this.#kaBundleNetworkBytes += fetched.byteLength;
    return fetched;
  }

  private async stageVerifiedControlObjectV1(
    object: FetchedRfc64PublicCatalogObjectV1 | FetchedRfc64PublicCatalogHeadV1,
    failureMessage: string,
  ): Promise<void> {
    try {
      await this.options.controlObjects.stageVerifiedObjects([object]);
    } catch (cause) {
      fail('catalog-native-receiver-catalog', failureMessage, cause);
    }
  }

  private async withScopeSerialization<T>(
    key: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.#scopeSynchronizations.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.catch(() => undefined).then(() => gate);
    this.#scopeSynchronizations.set(key, tail);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.#scopeSynchronizations.get(key) === tail) {
        this.#scopeSynchronizations.delete(key);
      }
    }
  }
}

function snapshotTrustedBoundedPublicRootScope(
  input: AuthorCatalogScopeV1,
  announcement: Rfc64PublicCatalogHeadAnnouncementV1,
): Readonly<AuthorCatalogScopeV1> {
  const scope = Object.freeze({
    networkId: input.networkId,
    contextGraphId: input.contextGraphId,
    governanceChainId: input.governanceChainId,
    governanceContractAddress: input.governanceContractAddress,
    ownershipTransitionDigest: input.ownershipTransitionDigest,
    subGraphName: input.subGraphName,
    authorAddress: input.authorAddress,
    era: input.era,
    bucketCount: input.bucketCount,
  });
  try {
    assertAuthorCatalogScopeV1(scope);
    if (
      scope.subGraphName !== null
      || scope.bucketCount !== '1'
    ) {
      throw new Error('bounded public catalog synchronization requires the root one-bucket lane');
    }
    if (
      announcement.networkId !== scope.networkId
      || announcement.contextGraphId !== scope.contextGraphId
      || announcement.subGraphName !== scope.subGraphName
      || announcement.authorAddress !== scope.authorAddress
      || announcement.catalogEra !== scope.era
    ) {
      throw new Error('announcement differs from the locally trusted catalog scope');
    }
  } catch (cause) {
    fail(
      'catalog-native-receiver-authorization',
      'catalog request is not bound to the locally accepted bounded public root scope',
      cause,
    );
  }
  return scope;
}

function snapshotTrustedDeployment(
  input: CatalogSealDeploymentProfileV1,
  trustedCatalogScope: Readonly<AuthorCatalogScopeV1>,
): Readonly<CatalogSealDeploymentProfileV1> {
  const deployment = Object.freeze({
    networkId: input.networkId,
    assertedAtChainId: input.assertedAtChainId,
    assertedAtKav10Address: input.assertedAtKav10Address,
  });
  try {
    assertNetworkIdV1(deployment.networkId);
    assertCanonicalChainId(deployment.assertedAtChainId, 'assertedAtChainId');
    if (
      !ethers.isAddress(deployment.assertedAtKav10Address)
      || deployment.assertedAtKav10Address !== deployment.assertedAtKav10Address.toLowerCase()
    ) {
      throw new Error('assertedAtKav10Address is not a canonical EVM address');
    }
    if (deployment.networkId !== trustedCatalogScope.networkId) {
      throw new Error('deployment network differs from the locally trusted catalog scope');
    }
  } catch (cause) {
    fail(
      'catalog-native-receiver-authorization',
      'locally resolved deployment is not bound to the accepted catalog scope',
      cause,
    );
  }
  return deployment;
}

function assertFetchedHeadMatchesTrustedScope(
  head: SignedAuthorCatalogHeadEnvelopeV1,
  trustedCatalogScope: Readonly<AuthorCatalogScopeV1>,
): void {
  try {
    assertAuthorCatalogHeadScopeBindingV1(head.payload, trustedCatalogScope);
  } catch (cause) {
    fail(
      'catalog-native-receiver-authorization',
      'fetched catalog head differs from the locally accepted bounded public root scope',
      cause,
    );
  }
}

function claimsGenesisHistory(head: SignedAuthorCatalogHeadEnvelopeV1): boolean {
  return head.payload.version === '0' || head.payload.previousHeadDigest === null;
}

function assertEmptyGenesisHead(head: SignedAuthorCatalogHeadEnvelopeV1): void {
  if (
    head.payload.subGraphName !== null
    || head.payload.era !== '0'
    || head.payload.bucketCount !== '1'
    || head.payload.directoryHeight !== '0'
    || head.payload.totalRows !== '0'
    || head.payload.version !== '0'
    || head.payload.previousHeadDigest !== null
  ) {
    fail(
      'catalog-native-receiver-slice',
      'genesis bootstrap requires the canonical empty bounded public root catalog',
    );
  }
}

function assertEmptyGenesisHistory(
  current: AppliedCatalogHeadSnapshotV1 | null,
  head: SignedAuthorCatalogHeadEnvelopeV1,
  inventoryDigest: Digest32V1,
): boolean {
  if (current === null) return false;
  if (!isExactEmptyGenesisSnapshot(current, head, inventoryDigest)) {
    fail(
      'catalog-native-receiver-history',
      'genesis cannot replace or diverge from existing durable applied history',
    );
  }
  return true;
}

function isExactEmptyGenesisSnapshot(
  current: AppliedCatalogHeadSnapshotV1 | null,
  head: SignedAuthorCatalogHeadEnvelopeV1,
  inventoryDigest: Digest32V1,
): boolean {
  return current !== null
    && current.catalogScopeDigest === computeAuthorCatalogScopeDigestV1(
      deriveAuthorCatalogScopeFromHeadV1(head.payload),
    )
    && current.authorAddress === head.payload.authorAddress
    && current.currentCatalogHeadDigest === head.objectDigest
    && current.appliedInventoryDigest === inventoryDigest
    && current.catalogVersion === '0'
    && current.inventoryRowCount === '0';
}

type Rfc64SuccessorHistoryDispositionV1 =
  | 'cold-bootstrap'
  | 'monotonic-successor'
  | 'replay';

function classifySuccessorHistory(
  current: AppliedCatalogHeadSnapshotV1 | null,
  head: SignedAuthorCatalogHeadEnvelopeV1,
  expectedRowCount: number,
): Rfc64SuccessorHistoryDispositionV1 {
  if (current === null) return 'cold-bootstrap';
  if (current.currentCatalogHeadDigest === head.objectDigest) {
    if (
      current.catalogVersion !== head.payload.version
      || current.inventoryRowCount !== expectedRowCount.toString()
    ) {
      fail('catalog-native-receiver-history', 'replayed head differs from its durable applied state');
    }
    return 'replay';
  }
  if (
    current.currentCatalogHeadDigest !== head.payload.previousHeadDigest
    || BigInt(current.catalogVersion) + 1n !== BigInt(head.payload.version)
  ) {
    fail(
      'catalog-native-receiver-history',
      'successor does not monotonically extend the durable current head',
    );
  }
  return 'monotonic-successor';
}

function assertBoundedSuccessorHead(head: SignedAuthorCatalogHeadEnvelopeV1): number {
  let totalRows = 0;
  try {
    totalRows = Number(BigInt(head.payload.totalRows));
  } catch {}
  if (
    head.payload.subGraphName !== null
    || head.payload.bucketCount !== '1'
    || head.payload.directoryHeight !== '0'
    || !Number.isSafeInteger(totalRows)
    || totalRows < 0
    || totalRows > MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1
    || head.payload.version === '0'
    || head.payload.previousHeadDigest === null
  ) {
    fail(
      'catalog-native-receiver-slice',
      `bounded receiver requires 0..${MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1} root-lane rows in one non-genesis successor`,
    );
  }
  return totalRows;
}

function isExactAppliedSuccessorSnapshot(
  current: AppliedCatalogHeadSnapshotV1 | null,
  head: SignedAuthorCatalogHeadEnvelopeV1,
  inventoryDigest: Digest32V1,
): boolean {
  return current !== null
    && current.catalogScopeDigest === computeAuthorCatalogScopeDigestV1(
      deriveAuthorCatalogScopeFromHeadV1(head.payload),
    )
    && current.authorAddress === head.payload.authorAddress
    && current.currentCatalogHeadDigest === head.objectDigest
    && current.appliedInventoryDigest === inventoryDigest
    && current.catalogVersion === head.payload.version
    && current.inventoryRowCount === head.payload.totalRows;
}

function nativeScope(
  announcement: Rfc64PublicCatalogHeadAnnouncementV1,
  trustedCatalogScope: Readonly<AuthorCatalogScopeV1>,
  head: SignedAuthorCatalogHeadEnvelopeV1,
): Rfc64PublicCatalogNativeFetchScopeV1 {
  return Object.freeze({
    networkId: trustedCatalogScope.networkId,
    contextGraphId: trustedCatalogScope.contextGraphId,
    subGraphName: trustedCatalogScope.subGraphName,
    authorAddress: trustedCatalogScope.authorAddress,
    catalogEra: trustedCatalogScope.era,
    catalogVersion: head.payload.version,
    policyDigest: announcement.policyDigest,
    catalogHeadObjectDigest: head.objectDigest as Digest32V1,
  });
}

async function loadExactAppliedCatalogRowsForSnapshotV1(
  controlObjects: Pick<Rfc64ControlObjectOperationsV1, 'getVerifiedObjectByDigest'>,
  current: AppliedCatalogHeadSnapshotV1 | null,
  trustedCatalogScope: Readonly<AuthorCatalogScopeV1>,
  verifyIssuerSignature: (
    envelope: SignedControlEnvelopeV1,
  ) => Promise<VerifiedControlEnvelopeIssuerSignatureV1>,
): Promise<readonly Readonly<AuthorCatalogRowV1>[]> {
  if (current === null) {
    fail('catalog-native-receiver-history', 'successor has no durable applied predecessor');
  }
  try {
    const storedHead = await controlObjects.getVerifiedObjectByDigest({
      objectDigest: current.currentCatalogHeadDigest,
      verifyIssuerSignature,
    });
    if (storedHead === null) throw new Error('applied predecessor head is not staged');
    assertSignedAuthorCatalogHeadEnvelopeV1(storedHead.envelope);
    const predecessorHead = storedHead.envelope;
    if (
      predecessorHead.objectDigest !== current.currentCatalogHeadDigest
      || predecessorHead.payload.version !== current.catalogVersion
      || predecessorHead.payload.totalRows !== current.inventoryRowCount
      || BigInt(predecessorHead.payload.totalRows) > BigInt(MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1)
    ) {
      throw new Error('applied predecessor identity, version, or row count differs from durable state');
    }
    assertAuthorCatalogHeadScopeBindingV1(predecessorHead.payload, trustedCatalogScope);
    return await loadExactCatalogRowsForHeadV1(
      controlObjects,
      storedHead,
      trustedCatalogScope,
      verifyIssuerSignature,
    );
  } catch (cause) {
    fail(
      'catalog-native-receiver-history',
      'exact applied predecessor catalog closure could not authorize removals',
      cause,
    );
  }
}

async function assertColdBootstrapHasNoOmittedSemanticStateV1(
  store: TripleStore,
  scope: Readonly<AuthorCatalogScopeV1>,
  targets: readonly Readonly<Rfc64SemanticTransitionLocationV1>[],
  resolveLegacySwmGraphAllowlist: ((
    scope: Readonly<AuthorCatalogScopeV1>,
  ) => Promise<ReadonlySet<string>>) | undefined,
): Promise<void> {
  const allowedGraphs = new Set(targets.map((target) => target.swmGraph));
  const swmPrefix = `${contextGraphWorkspaceGraphUri(scope.contextGraphId)}`
    + `/${scope.authorAddress}/`;
  let existingGraphs: string[];
  try {
    existingGraphs = store.listGraphsByPrefix === undefined
      ? (await store.listGraphs({ source: 'rfc64-cold-bootstrap-namespace-proof' }))
        .filter((graph) => graph.startsWith(swmPrefix))
      : await store.listGraphsByPrefix(
        swmPrefix,
        { source: 'rfc64-cold-bootstrap-namespace-proof' },
      );
  } catch (cause) {
    fail(
      'catalog-native-receiver-history',
      'cold bootstrap could not prove the author SWM namespace is exact',
      cause,
    );
  }
  const omittedGraphs = existingGraphs.filter((graph) => !allowedGraphs.has(graph));
  let legacySwmGraphAllowlist: ReadonlySet<string> = new Set();
  if (omittedGraphs.length > 0 && resolveLegacySwmGraphAllowlist !== undefined) {
    try {
      legacySwmGraphAllowlist = await withSignedCopyGraphsV1(store, scope, await resolveLegacySwmGraphAllowlist(scope));
      if (typeof legacySwmGraphAllowlist?.has !== 'function') {
        throw new Error('legacy SWM graph allowlist is malformed');
      }
    } catch (cause) {
      fail(
        'catalog-native-receiver-history',
        'cold bootstrap could not prove omitted legacy SWM materialization',
        cause,
      );
    }
  }
  if (
    existingGraphs.length
      > MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1 + legacySwmGraphAllowlist.size
    || omittedGraphs.some((graph) => !legacySwmGraphAllowlist.has(graph))
  ) {
    fail(
      'catalog-native-receiver-history',
      'cold bootstrap found author SWM materialization omitted by the fetched exact head',
    );
  }

  await assertNoOmittedAuthorSealsV1(store, scope, new Set(targets.map((target) => target.sealSubject)));
}

async function resolveLegacySwmBoundaryEvidenceV1(
  scope: Readonly<AuthorCatalogScopeV1>,
  resolveEvidence: Rfc64PublicCatalogNativeReceiverOptionsV1[
    'resolveLegacySwmBoundaryEvidence'
  ],
  resolveLegacySwmGraphAllowlist: Rfc64PublicCatalogNativeReceiverOptionsV1[
    'resolveColdBootstrapLegacySwmGraphAllowlist'
  ],
): Promise<Readonly<{
  graphAllowlist: ReadonlySet<string>;
  lateAssertionVersionByKaUal: ReadonlyMap<string, string>;
}>> {
  try {
    if (resolveEvidence === undefined) {
      return Object.freeze({
        graphAllowlist: resolveLegacySwmGraphAllowlist === undefined
          ? new Set<string>()
          : new Set(await resolveLegacySwmGraphAllowlist(scope)),
        lateAssertionVersionByKaUal: new Map<string, string>(),
      });
    }
    return normalizeLegacySwmBoundaryEvidenceV1(scope, await resolveEvidence(scope));
  } catch (cause) {
    fail(
      'catalog-native-receiver-history',
      'receiver could not prove the durable legacy SWM boundary',
      cause,
    );
  }
}

async function acquireLegacySwmBoundaryReceiverLeaseV1(
  scope: Readonly<AuthorCatalogScopeV1>,
  acquireLease: Rfc64PublicCatalogNativeReceiverOptionsV1['acquireLegacySwmBoundaryLease'],
  resolveEvidence: Rfc64PublicCatalogNativeReceiverOptionsV1['resolveLegacySwmBoundaryEvidence'],
  resolveLegacySwmGraphAllowlist: Rfc64PublicCatalogNativeReceiverOptionsV1[
    'resolveColdBootstrapLegacySwmGraphAllowlist'
  ],
  replay: boolean,
): Promise<Readonly<{
  evidence: Readonly<{
    graphAllowlist: ReadonlySet<string>;
    lateAssertionVersionByKaUal: ReadonlyMap<string, string>;
  }>;
  retireAppliedAssets: (assets: readonly Readonly<{
    kaUal: string;
    assertionVersion: string;
  }>[]) => Promise<void>;
  release: () => void;
}>> {
  if (acquireLease === undefined) {
    return Object.freeze({
      evidence: await resolveLegacySwmBoundaryEvidenceV1(
        scope,
        resolveEvidence,
        resolveLegacySwmGraphAllowlist,
      ),
      retireAppliedAssets: async () => undefined,
      release: () => undefined,
    });
  }
  let lease: Awaited<ReturnType<NonNullable<typeof acquireLease>>> | undefined;
  try {
    lease = await acquireLease(scope, { replay });
    if (
      typeof lease?.retireAppliedAssets !== 'function'
      || typeof lease?.release !== 'function'
    ) {
      throw new Error('legacy SWM boundary lease is malformed');
    }
    return Object.freeze({
      evidence: normalizeLegacySwmBoundaryEvidenceV1(scope, lease.evidence),
      retireAppliedAssets: lease.retireAppliedAssets,
      release: lease.release,
    });
  } catch (cause) {
    lease?.release?.();
    fail(
      'catalog-native-receiver-history',
      'receiver could not acquire the durable legacy SWM boundary lease',
      cause,
    );
  }
}

function normalizeLegacySwmBoundaryEvidenceV1(
  scope: Readonly<AuthorCatalogScopeV1>,
  evidence: Readonly<{
    graphAllowlist: ReadonlySet<string>;
    lateAssertionVersionByKaUal: ReadonlyMap<string, string>;
  }>,
): Readonly<{
  graphAllowlist: ReadonlySet<string>;
  lateAssertionVersionByKaUal: ReadonlyMap<string, string>;
}> {
  if (
    typeof evidence?.graphAllowlist?.[Symbol.iterator] !== 'function'
    || typeof evidence?.lateAssertionVersionByKaUal?.[Symbol.iterator] !== 'function'
  ) {
    throw new Error('legacy SWM boundary evidence is malformed');
  }
  const graphAllowlist = new Set<string>();
  for (const graph of evidence.graphAllowlist) {
    if (typeof graph !== 'string') {
      throw new Error('legacy SWM graph allowlist entry is malformed');
    }
    graphAllowlist.add(graph);
  }
  const lateAssertionVersionByKaUal = new Map<string, string>();
  for (const [kaUal, assertionVersion] of evidence.lateAssertionVersionByKaUal) {
    const identity = assertCanonicalDeterministicUalV1(kaUal);
    assertCanonicalDecimalU64(
      assertionVersion,
      'legacy SWM boundary assertionVersion',
    );
    if (
      identity.chainId !== scope.networkId
      || identity.agentAddress !== scope.authorAddress
      || BigInt(assertionVersion) < 1n
    ) {
      throw new Error('legacy SWM version floor is outside the exact root author scope');
    }
    const previous = lateAssertionVersionByKaUal.get(identity.ual);
    if (previous === undefined || BigInt(assertionVersion) > BigInt(previous)) {
      lateAssertionVersionByKaUal.set(identity.ual, assertionVersion);
    }
  }
  return Object.freeze({ graphAllowlist, lateAssertionVersionByKaUal });
}

function transitionLocationFromTarget(
  head: SignedAuthorCatalogHeadEnvelopeV1,
  row: Readonly<AuthorCatalogRowV1>,
  binding: VerifiedCatalogSealBindingSnapshotV1,
): Readonly<Rfc64SemanticTransitionLocationV1> {
  return Object.freeze({
    swmGraph: derivePublicSwmGraph(head.payload.contextGraphId, row.kaId),
    sealMetaGraph: binding.placement.metaGraph,
    sealSubject: binding.placement.subject,
  });
}

/**
 * Capture only the exact graph/subject pairs this verified transition may
 * mutate. The journal is deliberately in-memory: it closes returned-failure
 * consistency, while process-death recovery remains a Gate-4 durable protocol.
 */
async function activateExactPublicProjection(
  store: TripleStore,
  head: SignedAuthorCatalogHeadEnvelopeV1,
  row: AuthorCatalogRowV1,
  kaUal: string,
  projectionBytes: Uint8Array,
  expectedTripleCount: number,
  sealBinding: VerifiedCatalogSealBindingSnapshotV1,
): Promise<{
  readonly swmGraph: string;
  readonly publicQuadsDigest: string;
  readonly evidence: Rfc64PublicCatalogInventoryEvidenceRowV1;
}> {
  let projectionText: string;
  let quads;
  try {
    projectionText = UTF8.decode(projectionBytes);
    quads = parseNQuads(projectionText);
  } catch (cause) {
    fail('catalog-native-receiver-activation', 'verified projection could not be materialized', cause);
  }
  if (
    !Number.isSafeInteger(expectedTripleCount)
    || expectedTripleCount < 1
    || quads.length !== expectedTripleCount
    || quads.some((quad) => quad.graph !== '')
  ) {
    fail('catalog-native-receiver-activation', 'projection/parser triple count or graph scope changed');
  }
  const swmGraph = derivePublicSwmGraph(head.payload.contextGraphId, row.kaId);
  const graphQuads = quads.map((quad) => ({ ...quad, graph: swmGraph }));
  let replaced: boolean;
  try {
    replaced = await tryReplaceGraphAndSubjectAtomically(
      store,
      swmGraph,
      graphQuads,
      sealBinding.placement.metaGraph,
      sealBinding.placement.subject,
      [...sealBinding.sealRows],
      {
        source: 'rfc64-public-catalog-native-activation',
      },
    );
  } catch (cause) {
    fail(
      'catalog-native-receiver-activation',
      `atomic SWM projection and author-seal replace failed for ${kaUal}`,
      cause,
    );
  }
  if (!replaced) {
    fail(
      'catalog-native-receiver-activation',
      'store lacks atomic named-graph and author-seal replacement',
    );
  }
  // #2079: `derivePublicSwmGraph` resolves to the byte-identical URI the
  // catch-up materialization witness keys on, and this is a REPLACE — so the
  // count gate cannot see it, and a standing memo would certify content that is
  // gone. Activation merges its selected CGs into `syncContextGraphs`, so where
  // `rfc64PublicCatalog` is enabled the two lanes land on the same graph by
  // construction; and the catalog seal writes `{scope}/_meta` rather than the
  // SWM head, so the version guard does not intervene.
  //
  // This site was missed for four review rounds because the tripwire in
  // `swm-materialization-witness.ts` named `tryReplaceGraphAtomically`, and this
  // path uses `tryReplaceGraphAndSubjectAtomically`. That comment now names the
  // shape rather than one token.
  //
  // Best-effort, like every other invalidate: never fail an activation that has
  // already committed in order to drop a memo.
  await invalidateSwmMaterializationWitness(store, swmGraph, {
    source: 'rfc64-public-catalog-native-activation.witnessInvalidate',
  }).catch(() => {});

  let readBack;
  try {
    readBack = await readExactGraph(store, swmGraph, {
      profile: 'bounded-single-result',
      askSizeFirst: true,
      expectedQuadCount: expectedTripleCount,
      maxQuadCount: expectedTripleCount,
      // The store may return a term in a longer form than the canonical one.
      maxNQuadsBytes: projectionReadBackByteLimitV1(projectionText, expectedTripleCount),
      outputGraph: '',
      queryOptions: { source: 'rfc64-public-catalog-native-post-read' },
    });
  } catch (cause) {
    fail('catalog-native-receiver-activation', 'exact SWM post-read failed', cause);
  }
  if (!readBackHoldsProjectionV1(projectionBytes, readBack)) {
    const readBackText = `${quadsToNQuads(readBack).split('\n').sort().join('\n')}\n`;
    const digest = (value: string) => createHash('sha256').update(value).digest('hex');
    fail(
      'catalog-native-receiver-activation',
      `exact SWM post-read differs from verified projection for ${kaUal}`
        + ` expectedTriples=${expectedTripleCount} actualTriples=${readBack.length}`
        + ` expectedBytes=${Buffer.byteLength(projectionText)}`
        + ` actualBytes=${Buffer.byteLength(readBackText)}`
        + ` expectedSha256=${digest(projectionText)}`
        + ` actualSha256=${digest(readBackText)}`
        + ' canonicalSetEqual=false',
    );
  }
  await assertExactAuthorSealPostRead(store, sealBinding);
  return {
    swmGraph,
    // The digest of what the store holds, in the store's own spelling: later
    // reads of this graph and of its verified copy are compared with it.
    publicQuadsDigest: workspacePublicQuadsDigest(readBack),
    evidence: Object.freeze({
      kaId: row.kaId,
      catalogRowDigest: sealBinding.catalogRowDigest,
      contentDigest: row.projectionDigest,
      sealDigest: sealBinding.sealDigest,
      bundleDigest: row.transfer.blobDigest,
      kaUal,
      activatedTripleCount: expectedTripleCount,
    }),
  };
}

async function assertExactAuthorSealPostRead(
  store: TripleStore,
  binding: VerifiedCatalogSealBindingSnapshotV1,
): Promise<void> {
  const expected = binding.sealRows;
  let result;
  try {
    result = await store.query(
      `SELECT ?p ?o WHERE { GRAPH <${binding.placement.metaGraph}> { `
        + `<${binding.placement.subject}> ?p ?o } } ORDER BY ?p ?o `
        + `LIMIT ${expected.length + 1}`,
      {
        source: 'rfc64-public-catalog-native-seal-post-read',
        maxResponseBytes: 64 * 1024,
      },
    );
  } catch (cause) {
    fail('catalog-native-receiver-activation', 'exact author-seal post-read failed', cause);
  }
  if (result.type !== 'bindings' || result.bindings.length !== expected.length) {
    fail('catalog-native-receiver-activation', 'author-seal post-read cardinality changed');
  }
  const actual = result.bindings.map((row) => {
    if (typeof row.p !== 'string' || typeof row.o !== 'string') {
      fail('catalog-native-receiver-activation', 'author-seal post-read row is incomplete');
    }
    return {
      subject: binding.placement.subject,
      predicate: row.p,
      object: row.o,
      graph: binding.placement.metaGraph,
    };
  });
  if (!holdsSealRowsV1(actual, expected)) {
    fail(
      'catalog-native-receiver-activation',
      'author-seal post-read differs from verified seal',
    );
  }
}

export function rfc64CatalogSignatureVariantDigestV1(
  envelope: SignedAuthorCatalogHeadEnvelopeV1,
): Digest32V1 {
  return computeControlSignatureVariantDigestHex(
    envelope.objectDigest,
    envelope.signature,
  ) as Digest32V1;
}

/**
 * Preserve the package-root receiver contract while keeping the pure
 * attestation capability free of receiver-specific error translation.
 */
export function assertRecoverableAuthorAttestationV1(
  binding: VerifiedCatalogSealBindingSnapshotV1,
): void {
  try {
    assertRecoverableAuthorAttestationCapabilityV1(binding);
  } catch (cause) {
    if (cause instanceof Rfc64PublicCatalogNativeReceiverErrorV1) throw cause;
    fail(
      'catalog-native-receiver-transfer',
      cause instanceof Error
        ? cause.message
        : 'author attestation does not recover the catalog author',
      cause,
    );
  }
}

function isPrecommitTransactionV1(
  value: unknown,
): value is Rfc64PublicCatalogNativePrecommitTransactionV1 {
  return value !== null
    && typeof value === 'object'
    && typeof (value as Rfc64PublicCatalogNativePrecommitTransactionV1).commit === 'function'
    && typeof (value as Rfc64PublicCatalogNativePrecommitTransactionV1).rollback === 'function';
}

function isAppliedHeadLifecycleV1<TPostHeadExtension extends object>(
  value: unknown,
): value is Rfc64PublicCatalogNativeAppliedHeadLifecycleV1<TPostHeadExtension> {
  if (
    value === null
    || typeof value !== 'object'
    || (value as Rfc64PublicCatalogNativeAppliedHeadLifecycleV1<TPostHeadExtension>).kind
      !== 'rfc64-public-catalog-native-applied-head-lifecycle-v1'
  ) {
    return false;
  }
  const lifecycle = value as Rfc64PublicCatalogNativeAppliedHeadLifecycleV1<TPostHeadExtension>;
  return (lifecycle.transaction === null || isPrecommitTransactionV1(lifecycle.transaction))
    && (lifecycle.afterAppliedHead === null || typeof lifecycle.afterAppliedHead === 'function');
}

function committedHeadTokenV1(
  catalogHeadDigest: Digest32V1,
  inventoryDigest: Digest32V1,
): Readonly<Rfc64PublicCatalogNativeCommittedHeadTokenV1> {
  return Object.freeze({
    kind: 'rfc64-public-catalog-native-committed-head-token-v1',
    catalogHeadDigest,
    inventoryDigest,
  });
}
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw signal.reason;
}
