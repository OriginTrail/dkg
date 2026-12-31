import { isRecoveryOperationId } from './promote-operation-intent.js';
import {
  CanonicalGraphScopedAuthorSealError, computeCanonicalGraphScopedAuthorSealDigestV1, assertCanonicalGraphScopedAuthorSealV1, canonicalGraphScopedAuthorSealFromAssertionSealV1,
  type AssertionSeal, type CanonicalGraphScopedAuthorSealV1,
} from '@origintrail-official/dkg-core';
import type { PromoteRequest } from './async-promote-queue-types.js';
import { normalizePromoteAgentLane } from './async-promote-queue-utils.js';

/** Produced under the publisher lifecycle lock, never accepted from a share request. */
export interface ShareCompletionEvidence {
  readonly version: 1;
  readonly contextGraphId: string;
  readonly assertionName: string;
  readonly agentAddress: string;
  readonly subGraphName?: string;
  readonly entities: 'all';
  readonly shareOperationId: string;
  readonly seal: Readonly<CanonicalGraphScopedAuthorSealV1>;
}

/** Strict versioned decoding is separate from legacy queue-job decoding. */
export function readShareCompletionEvidence(value: unknown): ShareCompletionEvidence {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid share completion evidence');
  const v = value as Record<string, unknown>;
  for (const field of ['contextGraphId', 'assertionName', 'agentAddress', 'shareOperationId']) {
    if (typeof v[field] !== 'string' || !(v[field] as string).trim() || (v[field] as string).length > 2048)
      throw new Error('Invalid share completion evidence scope');
  }
  if (v.version !== 1 || v.entities !== 'all'
    || (v.subGraphName !== undefined && (typeof v.subGraphName !== 'string' || !v.subGraphName || v.subGraphName.length > 2048))
    || !isRecoveryOperationId(v.shareOperationId))
    throw new Error('Unsupported share completion evidence');
  assertCanonicalGraphScopedAuthorSealV1(v.seal);
  return Object.freeze({ version: 1, contextGraphId: v.contextGraphId as string,
    assertionName: v.assertionName as string, agentAddress: normalizePromoteAgentLane(v.agentAddress as string),
    ...(v.subGraphName === undefined ? {} : { subGraphName: v.subGraphName as string }),
    entities: 'all', shareOperationId: v.shareOperationId as string, seal: Object.freeze({ ...v.seal }),
  });
}

export function tryCreateShareCompletionEvidence(
  contextGraphId: string, assertionName: string, agentAddress: string,
  subGraphName: string | undefined, seal: AssertionSeal, shareOperationId: string,
): ShareCompletionEvidence | undefined {
  let canonicalSeal: Readonly<CanonicalGraphScopedAuthorSealV1>;
  try { canonicalSeal = canonicalGraphScopedAuthorSealFromAssertionSealV1(seal); }
  catch (error) {
    if (error instanceof CanonicalGraphScopedAuthorSealError) return undefined;
    throw error;
  }
  // Only recognized unsupported seal formats use the compatibility fallback.
  // Invalid producer scope/operation and implementation errors must surface before commit.
  return readShareCompletionEvidence({ version: 1, contextGraphId, assertionName, agentAddress,
    subGraphName, entities: 'all', shareOperationId, seal: canonicalSeal });
}

export function shareEvidenceMatchesRequest(evidence: ShareCompletionEvidence, request: PromoteRequest): boolean {
  return evidence.contextGraphId === request.contextGraphId && evidence.assertionName === request.assertionName
    && evidence.subGraphName === request.subGraphName && request.entities === 'all'
    && !!request.agentAddress?.trim() && evidence.agentAddress === normalizePromoteAgentLane(request.agentAddress)
    && (!request.authorAgentAddress || evidence.seal.authorAddress === request.authorAgentAddress.toLowerCase())
    && (!request.recoveryBinding || (evidence.shareOperationId === request.recoveryBinding.intent.operationId
      && computeCanonicalGraphScopedAuthorSealDigestV1(evidence.seal) === request.recoveryBinding.sealDigest));
}
