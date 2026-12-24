import { createGraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import {
  readConfirmedGraphKnowledgeAssetMetadataEnvelope,
  workspacePublicQuadsDigest,
  type ConfirmedGraphKnowledgeAssetMetadataEnvelope,
  type StoredConfirmedGraphKnowledgeAssetMetadataRead,
} from '@origintrail-official/dkg-publisher';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { verifyExactGraphContent } from './exact-graph-content-verifier.js';

export interface ConfirmedGraphScopedVmResolutionInput {
  contextGraphId: string;
  ual: string;
  assertionVersion?: bigint;
  merkleRoot: Uint8Array;
  kaId: bigint;
  batchId: bigint;
  subGraphName?: string;
}

/**
 * Why a stored confirmed copy does not answer the request. `not-current` is
 * the one expected in normal operation: the copy is intact and names the same
 * KA, but at another version or root than the one asked for (typically an
 * older version after an on-chain update).
 */
export type ConfirmedGraphScopedVmInvalidReason =
  | 'metadata'
  | 'identity'
  | 'not-current'
  | 'content-count'
  | 'content-merkle';

/**
 * What the metadata says beside the envelope. It is read with it and not judged
 * here: a copy is verified whatever its context binding and its access state.
 */
type StoredBesideEnvelope = Pick<
  Extract<StoredConfirmedGraphKnowledgeAssetMetadataRead, { state: 'confirmed' }>,
  'contextBound' | 'access'
>;

export type ConfirmedGraphScopedVmResolution =
  | { status: 'absent' }
  | { status: 'invalid'; reason: ConfirmedGraphScopedVmInvalidReason }
  | ({
      status: 'verified';
      envelope: ConfirmedGraphKnowledgeAssetMetadataEnvelope;
      scope: ReturnType<typeof createGraphKnowledgeAssetScope>;
      quads: Quad[];
      publicQuadsDigest: string;
    } & StoredBesideEnvelope);

/** The same answer from the metadata alone. `matched` says nothing about the stored content. */
export type ConfirmedGraphScopedVmMetadataMatch =
  | Exclude<ConfirmedGraphScopedVmResolution, { status: 'verified' }>
  | ({ status: 'matched' } & Pick<
      Extract<ConfirmedGraphScopedVmResolution, { status: 'verified' }>,
      'envelope' | 'scope' | keyof StoredBesideEnvelope
    >);

function equalBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length
    && left.every((byte, index) => byte === right[index]);
}

/**
 * Resolve one exact confirmed graph-scoped VM assertion from its immutable
 * metadata and stored content. Both chain reconciliation and inbox replay use
 * this resolver so they cannot apply different recognition rules.
 */
export async function resolveConfirmedGraphScopedVm(
  store: TripleStore,
  input: ConfirmedGraphScopedVmResolutionInput,
): Promise<ConfirmedGraphScopedVmResolution> {
  return resolveConfirmedGraphScopedVmAgainst(store, input, input.merkleRoot);
}

/**
 * The same recognition without a chain read: the stored content must still
 * verify against the root its own confirmed metadata recorded. The chain-driven
 * sweep uses this to settle an ordinal whose VM copy is already confirmed
 * locally, trusting the root that copy was confirmed at.
 */
export async function resolveLocallyConfirmedGraphScopedVm(
  store: TripleStore,
  input: Omit<ConfirmedGraphScopedVmResolutionInput, 'merkleRoot'>,
): Promise<ConfirmedGraphScopedVmResolution> {
  return resolveConfirmedGraphScopedVmAgainst(store, input, undefined);
}

/**
 * The first step of that recognition: whether confirmed metadata names the KA,
 * version and root asked for. It reads no content, so a caller can rule a copy
 * out cheaply; only the resolvers above can recognize one.
 */
export async function matchConfirmedGraphScopedVmMetadata(
  store: TripleStore,
  input: Omit<ConfirmedGraphScopedVmResolutionInput, 'merkleRoot'>,
  chainMerkleRoot: Uint8Array | undefined,
): Promise<ConfirmedGraphScopedVmMetadataMatch> {
  const stored = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, {
    contextGraphId: input.contextGraphId,
    ual: input.ual,
  });
  if (stored.state === 'absent') return { status: 'absent' };
  if (stored.state === 'invalid') {
    return { status: 'invalid', reason: 'metadata' };
  }

  const { envelope, contextBound, access } = stored;
  let scope: ReturnType<typeof createGraphKnowledgeAssetScope>;
  try {
    scope = createGraphKnowledgeAssetScope(input.ual, envelope.assertionVersion);
  } catch {
    return { status: 'invalid', reason: 'identity' };
  }
  const packedKaId = (BigInt(scope.agentAddress) << 96n) | BigInt(scope.kaNumber);
  if (
    scope.ual !== input.ual
    || packedKaId !== input.kaId
    || envelope.batchId !== input.batchId
    || input.subGraphName !== envelope.subGraphName
  ) {
    return { status: 'invalid', reason: 'identity' };
  }
  if (
    (input.assertionVersion !== undefined
      && BigInt(envelope.assertionVersion) !== input.assertionVersion)
    || (chainMerkleRoot !== undefined && !equalBytes(envelope.merkleRoot, chainMerkleRoot))
  ) {
    return { status: 'invalid', reason: 'not-current' };
  }
  return { status: 'matched', envelope, contextBound, access, scope };
}

async function resolveConfirmedGraphScopedVmAgainst(
  store: TripleStore,
  input: Omit<ConfirmedGraphScopedVmResolutionInput, 'merkleRoot'>,
  chainMerkleRoot: Uint8Array | undefined,
): Promise<ConfirmedGraphScopedVmResolution> {
  const match = await matchConfirmedGraphScopedVmMetadata(store, input, chainMerkleRoot);
  if (match.status !== 'matched') return match;
  const { envelope } = match;
  const content = await verifyExactGraphContent(store, {
    graphUri: envelope.assertionGraph,
    publicTripleCount: envelope.publicTripleCount,
    ...(envelope.privateMerkleRoot
      ? { privateMerkleRoot: envelope.privateMerkleRoot }
      : {}),
    expectedMerkleRoot: chainMerkleRoot ?? envelope.merkleRoot,
    source: 'agent.finalization.resolveConfirmedGraphScopedVm',
  });
  if (content.status === 'count-mismatch') {
    return { status: 'invalid', reason: 'content-count' };
  }
  if (content.status !== 'verified') {
    return { status: 'invalid', reason: 'content-merkle' };
  }
  return {
    ...match,
    status: 'verified',
    quads: content.quads,
    publicQuadsDigest: workspacePublicQuadsDigest(content.quads),
  };
}
