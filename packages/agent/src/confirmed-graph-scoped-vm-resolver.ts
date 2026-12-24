import { createGraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import {
  readConfirmedGraphKnowledgeAssetMetadataEnvelope,
  workspacePublicQuadsDigest,
  type ConfirmedGraphKnowledgeAssetMetadataEnvelope,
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
  | ConfirmedGraphScopedVmMismatchReason
  | 'content-count'
  | 'content-merkle';

/** The reasons that the metadata alone can give. */
export type ConfirmedGraphScopedVmMismatchReason = 'metadata' | 'identity' | 'not-current';

/** Confirmed metadata that names the KA, version and root asked for. It says nothing about the stored content. */
export interface MatchedConfirmedGraphScopedVm {
  status: 'matched';
  envelope: ConfirmedGraphKnowledgeAssetMetadataEnvelope;
  scope: ReturnType<typeof createGraphKnowledgeAssetScope>;
}

export type ConfirmedGraphScopedVmMatch =
  | { status: 'absent' }
  | { status: 'invalid'; reason: ConfirmedGraphScopedVmMismatchReason }
  | MatchedConfirmedGraphScopedVm;

export type ConfirmedGraphScopedVmResolution =
  | { status: 'absent' }
  | { status: 'invalid'; reason: ConfirmedGraphScopedVmInvalidReason }
  | {
      status: 'verified';
      envelope: ConfirmedGraphKnowledgeAssetMetadataEnvelope;
      scope: ReturnType<typeof createGraphKnowledgeAssetScope>;
      quads: Quad[];
      publicQuadsDigest: string;
    };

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

async function resolveConfirmedGraphScopedVmAgainst(
  store: TripleStore,
  input: Omit<ConfirmedGraphScopedVmResolutionInput, 'merkleRoot'>,
  chainMerkleRoot: Uint8Array | undefined,
): Promise<ConfirmedGraphScopedVmResolution> {
  const match = await matchConfirmedGraphScopedVm(
    store, input, chainMerkleRoot, readConfirmedGraphKnowledgeAssetMetadataEnvelope,
  );
  return match.status === 'matched' ? verifyMatchedConfirmedGraphScopedVm(store, match) : match;
}

/**
 * The first step of that recognition: whether the metadata names the copy asked
 * for. It reads no content. The caller chooses the reader, and with it which
 * metadata counts as confirmed.
 */
export async function matchConfirmedGraphScopedVm(
  store: TripleStore,
  input: Omit<ConfirmedGraphScopedVmResolutionInput, 'merkleRoot'>,
  chainMerkleRoot: Uint8Array | undefined,
  readMetadata: typeof readConfirmedGraphKnowledgeAssetMetadataEnvelope,
): Promise<ConfirmedGraphScopedVmMatch> {
  const stored = await readMetadata(store, {
    contextGraphId: input.contextGraphId,
    ual: input.ual,
  });
  if (stored.state === 'absent') return { status: 'absent' };
  if (stored.state === 'invalid') {
    return { status: 'invalid', reason: 'metadata' };
  }

  const { envelope } = stored;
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
  return { status: 'matched', envelope, scope };
}

/** The second step: whether the stored content is what the matched metadata commits to. */
export async function verifyMatchedConfirmedGraphScopedVm(
  store: TripleStore,
  { envelope, scope }: MatchedConfirmedGraphScopedVm,
): Promise<ConfirmedGraphScopedVmResolution> {
  const content = await verifyExactGraphContent(store, {
    graphUri: envelope.assertionGraph,
    publicTripleCount: envelope.publicTripleCount,
    ...(envelope.privateMerkleRoot
      ? { privateMerkleRoot: envelope.privateMerkleRoot }
      : {}),
    expectedMerkleRoot: envelope.merkleRoot,
    source: 'agent.finalization.resolveConfirmedGraphScopedVm',
  });
  if (content.status === 'count-mismatch') {
    return { status: 'invalid', reason: 'content-count' };
  }
  if (content.status !== 'verified') {
    return { status: 'invalid', reason: 'content-merkle' };
  }
  return {
    status: 'verified',
    envelope,
    scope,
    quads: content.quads,
    publicQuadsDigest: workspacePublicQuadsDigest(content.quads),
  };
}
