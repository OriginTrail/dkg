// SPDX-License-Identifier: Apache-2.0

import {
  AUTHOR_CATALOG_BUCKET_OBJECT_TYPE_V1,
  AUTHOR_CATALOG_DIRECTORY_NODE_OBJECT_TYPE_V1,
  ZERO_DIGEST32_V1,
  assertAuthorCatalogBucketScopeBindingV1,
  assertAuthorCatalogDirectoryNodeScopeBindingV1,
  assertAuthorCatalogHeadScopeBindingV1,
  assertSignedAuthorCatalogBucketEnvelopeV1,
  assertSignedAuthorCatalogDirectoryNodeEnvelopeV1,
  assertSignedAuthorCatalogHeadEnvelopeV1,
  assertSignedAuthorCatalogIssuerDelegationEnvelopeV1,
  canonicalizeAuthorCatalogBucketPayloadBytesV1,
  computeAuthorCatalogScopeDigestV1,
  deriveAuthorCatalogScopeFromHeadV1,
  readVerifiedAuthorCatalogBucketDescriptorV1,
  verifyAuthorCatalogDirectoryPathV1,
  type AuthorCatalogBucketDescriptorV1,
  type AuthorCatalogBucketV1,
  type AuthorCatalogDirectoryNodeV1,
  type AuthorCatalogRowV1,
  type AuthorCatalogScopeV1,
  type ContextGraphIdV1,
  type Digest32V1,
  type SignedAuthorCatalogHeadEnvelopeV1,
  type SignedAuthorCatalogIssuerDelegationEnvelopeV1,
  type SignedControlEnvelopeV1,
} from '@origintrail-official/dkg-core';
import {
  verifyControlEnvelopeIssuerSignatureV1,
  type VerifiedControlEnvelopeIssuerSignatureV1,
} from '@origintrail-official/dkg-chain';
import type { TripleStore } from '@origintrail-official/dkg-storage';

import {
  readVerifiedAuthorCatalogRowAuthorshipV1,
  verifyAuthorCatalogBucketRowAuthorshipsV1,
} from './catalog-row-authorship.js';
import type {
  Rfc64ControlObjectOperationsV1,
  StoredVerifiedControlObjectV1,
} from './control-object-store-v1.js';
import type {
  AppliedCatalogHeadSnapshotV1,
  Rfc64InventoryV1OperationsV1,
} from './inventory-v1/index.js';
import {
  deactivateRfc64CatalogOwnedProjectionIfStillOwnedV1,
  planRfc64CatalogOwnedRowRemovalV1,
  restoreRfc64SemanticTransitionV1,
  snapshotRfc64SemanticTransitionV1,
  transitionLocationFromRfc64RemovalV1,
  type Rfc64CatalogOwnedRowRemovalV1,
  type Rfc64SemanticTransitionPreimageV1,
} from './catalog-semantic-authority-transition-v1.js';

export interface DeactivateRfc64AppliedCatalogAuthorityInputV1 {
  readonly store: TripleStore;
  readonly controlObjects: Pick<
    Rfc64ControlObjectOperationsV1,
    'getVerifiedObjectByDigest'
  >;
  readonly inventory: Pick<Rfc64InventoryV1OperationsV1, 'deleteAppliedCatalogHeadV1'>;
  readonly appliedHead: AppliedCatalogHeadSnapshotV1;
  readonly verifyIssuerSignature?: (
    envelope: SignedControlEnvelopeV1,
  ) => Promise<VerifiedControlEnvelopeIssuerSignatureV1>;
}

export interface PreparedRfc64AppliedCatalogAuthorityDeactivationV1 {
  readonly contextGraphId: ContextGraphIdV1;
  readonly appliedHead: AppliedCatalogHeadSnapshotV1;
  readonly removals: readonly Readonly<Rfc64CatalogOwnedRowRemovalV1>[];
  readonly journal: readonly Readonly<Rfc64SemanticTransitionPreimageV1>[];
}

/** Gate 1 accepts only an author-signed issuer grant with no parent-agent hop. */
export function assertDirectAuthorCatalogIssuerDelegationBindingV1(
  delegation: SignedAuthorCatalogIssuerDelegationEnvelopeV1,
  head: SignedAuthorCatalogHeadEnvelopeV1,
  trustedCatalogScope: Readonly<AuthorCatalogScopeV1>,
): void {
  const left = delegation.payload;
  const right = head.payload;
  if (
    delegation.objectDigest !== right.catalogIssuerDelegationDigest
    || delegation.issuer !== left.authorAddress
    || left.authorAuthorityEvidenceDigest !== null
    || left.catalogIssuerKey !== head.issuer
  ) {
    throw new Error(
      'delegation digest, direct author issuer, null parent evidence, or catalog issuer key differs',
    );
  }
  if (
    left.networkId !== right.networkId
    || left.contextGraphId !== right.contextGraphId
    || left.governanceChainId !== right.governanceChainId
    || left.governanceContractAddress !== right.governanceContractAddress
    || left.ownershipTransitionDigest !== right.ownershipTransitionDigest
    || left.subGraphName !== right.subGraphName
    || left.authorAddress !== right.authorAddress
    || left.catalogEra !== right.era
  ) {
    throw new Error('delegation scope, governance tuple, author, lane, or era differs from head');
  }
  if (
    left.networkId !== trustedCatalogScope.networkId
    || left.contextGraphId !== trustedCatalogScope.contextGraphId
    || left.governanceChainId !== trustedCatalogScope.governanceChainId
    || left.governanceContractAddress !== trustedCatalogScope.governanceContractAddress
    || left.ownershipTransitionDigest !== trustedCatalogScope.ownershipTransitionDigest
    || left.subGraphName !== trustedCatalogScope.subGraphName
    || left.authorAddress !== trustedCatalogScope.authorAddress
    || left.catalogEra !== trustedCatalogScope.era
  ) {
    throw new Error('delegation differs from the locally trusted bounded public root catalog scope');
  }
  if (
    (left.catalogEra === '0') !== (left.previousDelegationDigest === null)
    || BigInt(right.issuedAt) < BigInt(left.effectiveAt)
    || BigInt(right.issuedAt) >= BigInt(left.expiresAt)
  ) {
    throw new Error('delegation history or half-open validity interval does not authorize head');
  }
}

export async function readRfc64AppliedCatalogContextGraphIdV1(
  input: Pick<
    DeactivateRfc64AppliedCatalogAuthorityInputV1,
    'controlObjects' | 'appliedHead' | 'verifyIssuerSignature'
  >,
): Promise<ContextGraphIdV1> {
  const storedHead = await readValidatedAppliedHeadV1(input);
  return deriveAuthorCatalogScopeFromHeadV1(storedHead.envelope.payload).contextGraphId;
}

/**
 * The scope of an applied head and, with `readRows`, its rows, from this node's
 * own files. Rejects if one is missing or not as signed. The head is verified
 * again. The directory and the rows are bound to it by their digests, and the
 * proofs of the rows were checked before the head was applied: walking a long
 * list again for each of them would hold up everything else on this thread.
 */
export async function readRfc64AppliedCatalogV1(
  { controlObjects, appliedHead }: Readonly<{
    controlObjects: Pick<Rfc64ControlObjectOperationsV1, 'getVerifiedObjectByDigest' | 'getContentByDigest'>;
    appliedHead: AppliedCatalogHeadSnapshotV1;
  }>,
): Promise<Readonly<{ scope: Readonly<AuthorCatalogScopeV1>; readRows: () => Promise<readonly Readonly<AuthorCatalogRowV1>[]> }>> {
  const { envelope: head } = await readValidatedAppliedHeadV1({ controlObjects, appliedHead });
  const scope = deriveAuthorCatalogScopeFromHeadV1(head.payload);
  const read = async (digest: Digest32V1, objectType: string): Promise<unknown> => {
    const stored = await controlObjects.getContentByDigest(digest);
    if (stored?.objectType !== objectType || stored.issuer !== head.issuer) throw new Error('an object of the applied catalog is missing or is another one');
    return stored.payload;
  };
  return {
    scope,
    readRows: async () => {
      if (head.payload.totalRows === '0') return [];
      const { level, entries } = await read(head.payload.directoryRootDigest, AUTHOR_CATALOG_DIRECTORY_NODE_OBJECT_TYPE_V1) as AuthorCatalogDirectoryNodeV1;
      const bucket = entries[0] as AuthorCatalogBucketDescriptorV1 | undefined;
      if (level !== '0' || bucket?.rowCount !== head.payload.totalRows) throw new Error('catalog directory row count differs from its head');
      const { catalogScopeDigest, rows } = await read(bucket.bucketDigest, AUTHOR_CATALOG_BUCKET_OBJECT_TYPE_V1) as AuthorCatalogBucketV1;
      if (catalogScopeDigest !== appliedHead.catalogScopeDigest || String(rows.length) !== bucket.rowCount) {
        throw new Error('catalog bucket differs from its descriptor');
      }
      return rows;
    },
  };
}

/**
 * Remove one exact catalog-owned semantic closure before yielding authority.
 * Semantic deletion precedes applied-ref deletion; rollback restores the exact
 * preimage for every returned failure.
 */
export async function deactivateRfc64AppliedCatalogAuthorityV1(
  input: DeactivateRfc64AppliedCatalogAuthorityInputV1,
): Promise<Readonly<{ contextGraphId: ContextGraphIdV1; removedRows: number }>> {
  const prepared = await prepareRfc64AppliedCatalogAuthorityDeactivationV1(input);
  return commitPreparedRfc64AppliedCatalogAuthorityDeactivationsV1({
    store: input.store,
    inventory: {
      deleteAppliedCatalogHeadsV1: (heads) => {
        for (const head of heads) input.inventory.deleteAppliedCatalogHeadV1(head);
      },
    },
    prepared: [prepared],
  });
}

/** Validate and snapshot one complete applied head before any mutation begins. */
export async function prepareRfc64AppliedCatalogAuthorityDeactivationV1(
  input: Omit<DeactivateRfc64AppliedCatalogAuthorityInputV1, 'inventory'>,
): Promise<PreparedRfc64AppliedCatalogAuthorityDeactivationV1> {
  const verifyIssuerSignature = input.verifyIssuerSignature
    ?? verifyControlEnvelopeIssuerSignatureV1;
  const storedHead = await readValidatedAppliedHeadV1({
    ...input,
    verifyIssuerSignature,
  });
  const scope = deriveAuthorCatalogScopeFromHeadV1(storedHead.envelope.payload);
  const rows = await loadExactAppliedCatalogRowsV1(
    input.controlObjects,
    storedHead,
    scope,
    verifyIssuerSignature,
  );
  const removals = rows.map((row) => planRfc64CatalogOwnedRowRemovalV1(scope, row));
  const journal = await snapshotRfc64SemanticTransitionV1(
    input.store,
    removals.map(transitionLocationFromRfc64RemovalV1),
  );
  return Object.freeze({
    contextGraphId: scope.contextGraphId,
    appliedHead: input.appliedHead,
    removals: Object.freeze(removals),
    journal,
  });
}

/** Commit one context graph's prepared semantic and inventory transition. */
export async function commitPreparedRfc64AppliedCatalogAuthorityDeactivationsV1(
  input: Readonly<{
    readonly store: TripleStore;
    readonly inventory: Pick<Rfc64InventoryV1OperationsV1, 'deleteAppliedCatalogHeadsV1'>;
    readonly prepared: readonly PreparedRfc64AppliedCatalogAuthorityDeactivationV1[];
  }>,
): Promise<Readonly<{ contextGraphId: ContextGraphIdV1; removedRows: number }>> {
  const contextGraphIds = new Set(input.prepared.map(({ contextGraphId }) => contextGraphId));
  if (contextGraphIds.size !== 1) {
    throw new Error('prepared catalog authority batch must contain one context graph');
  }
  const combinedJournal = Object.freeze(input.prepared.flatMap(({ journal }) => journal));
  let mutationAttempted = false;
  let removedRows = 0;
  try {
    for (const current of input.prepared) {
      for (let index = 0; index < current.removals.length; index += 1) {
        const removal = current.removals[index];
        const preimage = current.journal[index];
        if (!removal || !preimage) throw new Error('prepared semantic journal is incomplete');
        mutationAttempted = true;
        const result = await deactivateRfc64CatalogOwnedProjectionIfStillOwnedV1(
          input.store,
          removal,
          preimage,
        );
        if (result === 'removed') removedRows += 1;
      }
    }
    input.inventory.deleteAppliedCatalogHeadsV1(input.prepared.map(({ appliedHead }) => ({
      catalogScopeDigest: appliedHead.catalogScopeDigest,
      authorAddress: appliedHead.authorAddress,
      expectedCurrentCatalogHeadDigest: appliedHead.currentCatalogHeadDigest,
    })));
  } catch (cause) {
    if (mutationAttempted) {
      await restoreRfc64SemanticTransitionV1(input.store, combinedJournal);
    }
    throw new Error('RFC-64 catalog semantic authority deactivation failed', { cause });
  }
  const contextGraphId = input.prepared[0]?.contextGraphId;
  if (!contextGraphId) throw new Error('prepared catalog authority batch is empty');
  return Object.freeze({ contextGraphId, removedRows });
}

export async function loadExactAppliedCatalogRowsV1(
  controlObjects: Pick<Rfc64ControlObjectOperationsV1, 'getVerifiedObjectByDigest'>,
  storedHead: StoredVerifiedControlObjectV1,
  trustedCatalogScope: Readonly<AuthorCatalogScopeV1>,
  verifyIssuerSignature: (
    envelope: SignedControlEnvelopeV1,
  ) => Promise<VerifiedControlEnvelopeIssuerSignatureV1>,
): Promise<readonly Readonly<AuthorCatalogRowV1>[]> {
  assertSignedAuthorCatalogHeadEnvelopeV1(storedHead.envelope);
  const head = storedHead.envelope;
  assertAuthorCatalogHeadScopeBindingV1(head.payload, trustedCatalogScope);
  const storedDelegation = await controlObjects.getVerifiedObjectByDigest({
    objectDigest: head.payload.catalogIssuerDelegationDigest,
    verifyIssuerSignature,
  });
  if (storedDelegation === null) throw new Error('catalog delegation is not staged');
  assertSignedAuthorCatalogIssuerDelegationEnvelopeV1(storedDelegation.envelope);
  assertDirectAuthorCatalogIssuerDelegationBindingV1(
    storedDelegation.envelope,
    head,
    trustedCatalogScope,
  );
  const storedDirectory = await controlObjects.getVerifiedObjectByDigest({
    objectDigest: head.payload.directoryRootDigest,
    verifyIssuerSignature,
  });
  if (storedDirectory === null) throw new Error('catalog directory root is not staged');
  assertSignedAuthorCatalogDirectoryNodeEnvelopeV1(
    storedDirectory.envelope,
    head.payload.bucketCount,
  );
  const directory = storedDirectory.envelope;
  assertAuthorCatalogDirectoryNodeScopeBindingV1(directory.payload, trustedCatalogScope);
  if (directory.objectDigest !== head.payload.directoryRootDigest || directory.issuer !== head.issuer) {
    throw new Error('catalog directory identity or issuer differs from its head');
  }
  const directoryPathProof = verifyAuthorCatalogDirectoryPathV1(head, [directory], '0' as never);
  const descriptor = readVerifiedAuthorCatalogBucketDescriptorV1(directoryPathProof, head);
  if (descriptor.rowCount !== head.payload.totalRows) {
    throw new Error('catalog directory row count differs from its head');
  }
  if (head.payload.totalRows === '0') {
    if (
      descriptor.bucketDigest !== ZERO_DIGEST32_V1
      || descriptor.byteLength !== '0'
      || descriptor.rowCount !== '0'
    ) throw new Error('empty catalog descriptor is not canonical');
    return Object.freeze([]);
  }
  if (descriptor.bucketDigest === ZERO_DIGEST32_V1) {
    throw new Error('non-empty catalog has an empty bucket digest');
  }
  const storedBucket = await controlObjects.getVerifiedObjectByDigest({
    objectDigest: descriptor.bucketDigest,
    verifyIssuerSignature,
  });
  if (storedBucket === null) throw new Error('catalog bucket is not staged');
  assertSignedAuthorCatalogBucketEnvelopeV1(storedBucket.envelope);
  const bucket = storedBucket.envelope;
  assertAuthorCatalogBucketScopeBindingV1(bucket.payload, trustedCatalogScope);
  if (
    bucket.objectDigest !== descriptor.bucketDigest
    || bucket.issuer !== head.issuer
    || bucket.payload.bucketId !== descriptor.bucketId
    || bucket.payload.rows.length.toString() !== descriptor.rowCount
    || canonicalizeAuthorCatalogBucketPayloadBytesV1(bucket.payload).byteLength.toString()
      !== descriptor.byteLength
  ) throw new Error('catalog bucket differs from its verified descriptor');
  // The authorized rows are the verifier's frozen snapshots, in bucket order.
  const authorships = verifyAuthorCatalogBucketRowAuthorshipsV1({
    catalogIssuerDelegation: storedDelegation.envelope,
    catalogIssuerDelegationSignature: storedDelegation.issuerSignature,
    parentAuthorAgentEvidence: null,
    catalogHead: head,
    catalogHeadSignature: storedHead.issuerSignature,
    directoryPathEnvelopes: [directory],
    directoryPathSignatures: [storedDirectory.issuerSignature],
    directoryPathProof,
    catalogBucket: bucket,
    catalogBucketSignature: storedBucket.issuerSignature,
  });
  return Object.freeze(authorships.map((authorship) => (
    readVerifiedAuthorCatalogRowAuthorshipV1(authorship).row
  )));
}

async function readValidatedAppliedHeadV1(input: Pick<
  DeactivateRfc64AppliedCatalogAuthorityInputV1,
  'controlObjects' | 'appliedHead' | 'verifyIssuerSignature'
>): Promise<StoredVerifiedControlObjectV1 & {
  readonly envelope: SignedAuthorCatalogHeadEnvelopeV1;
}> {
  const storedHead = await input.controlObjects.getVerifiedObjectByDigest({
    objectDigest: input.appliedHead.currentCatalogHeadDigest,
    verifyIssuerSignature: input.verifyIssuerSignature
      ?? verifyControlEnvelopeIssuerSignatureV1,
  });
  if (storedHead === null) {
    throw new Error('durable applied catalog head is missing its staged signed object');
  }
  assertSignedAuthorCatalogHeadEnvelopeV1(storedHead.envelope);
  const head = storedHead.envelope;
  const scope = deriveAuthorCatalogScopeFromHeadV1(head.payload);
  if (
    head.objectDigest !== input.appliedHead.currentCatalogHeadDigest
    || computeAuthorCatalogScopeDigestV1(scope) !== input.appliedHead.catalogScopeDigest
    || scope.authorAddress !== input.appliedHead.authorAddress
    || head.payload.version !== input.appliedHead.catalogVersion
    || head.payload.totalRows !== input.appliedHead.inventoryRowCount
  ) throw new Error('durable applied catalog head differs from its signed catalog closure');
  return storedHead as never;
}
