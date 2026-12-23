import type { TripleStore } from '@origintrail-official/dkg-storage';
import { KA_ID_PRED, VM_CURRENT_ASSERTION_PRED, RESERVED_UAL_PRED, readGraphKnowledgeAssetMetadataEnvelope, type LiftJobTailStepObserver } from '@origintrail-official/dkg-publisher';
// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';
import { type AssertionSeal, type OperationContext, GRAPH_KA_CONTENT_SCOPE_VERSION, createGraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import { type PublishOptions, type DKGPublisher, type PhaseCallback, type KnowledgeAssetVmPublishRequest, assertPublicationPricingPolicyApplicable } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';

/** Author overrides exclude resolution hints; a caller hint and resident selection may coexist. */
export type PublishAuthorSelection =
  | { agentAddress: string; callerAgentAddress?: never; selectedAuthorAgentAddress?: never }
  | { agentAddress?: never; callerAgentAddress?: string; selectedAuthorAgentAddress?: string };

export type FinalizedAssertionVmPublishOptions = PublishAuthorSelection & {
  subGraphName?: string;
  operationCtx?: OperationContext;
  onPhase?: PhaseCallback;
  publisherNodeIdentityIdOverride?: bigint;
  publishEpochs?: number;
  pricingPolicy?: PublishOptions['pricingPolicy'];
  clearSharedMemoryAfter?: boolean;
  publisherOverride?: DKGPublisher;
};

type KnowledgeAssetVmPublicationOperationPlan =
  | {
      readonly kind: 'initial';
      readonly pricingPolicy: PublishOptions['pricingPolicy'];
    }
  | {
      readonly kind: 'update';
      readonly vmCurrentAssertion: string;
    };

/** One operation discriminator shared by admission, sync, and queued execution. */
export function planKnowledgeAssetVmPublication(input: {
  readonly vmCurrentAssertion?: string;
  readonly pricingPolicy?: PublishOptions['pricingPolicy'];
}): KnowledgeAssetVmPublicationOperationPlan {
  if (input.vmCurrentAssertion) {
    assertPublicationPricingPolicyApplicable(input.pricingPolicy, { kind: 'update' });
    return { kind: 'update', vmCurrentAssertion: input.vmCurrentAssertion };
  }
  assertPublicationPricingPolicyApplicable(input.pricingPolicy, {
    kind: 'initial',
    graphScoped: true,
  });
  return { kind: 'initial', pricingPolicy: input.pricingPolicy };
}

/** Required immutable envelope consumed by graph-scoped queued publication. */
export type GraphScopedKnowledgeAssetVmPublishRequest = KnowledgeAssetVmPublishRequest & {
  readonly contentScopeVersion: typeof GRAPH_KA_CONTENT_SCOPE_VERSION;
  readonly kaUal: string;
  readonly assertionVersion: string;
  readonly publicTripleCount: number;
  readonly privateTripleCount: number;
};

/** Narrow the existing persisted-envelope checks before any graph mutation. */
export function isGraphScopedKnowledgeAssetVmPublishRequest(
  request: KnowledgeAssetVmPublishRequest,
): request is GraphScopedKnowledgeAssetVmPublishRequest {
  return request.contentScopeVersion === GRAPH_KA_CONTENT_SCOPE_VERSION
    && request.kaUal !== undefined
    && request.assertionVersion !== undefined
    && request.publicTripleCount !== undefined
    && request.privateTripleCount !== undefined
    && request.roots.length === 0;
}

/** Rebuild the immutable graph-scoped seal carried by one queued VM request. */
export function assertionSealFromQueuedKnowledgeAssetVmPublishRequest(
  request: GraphScopedKnowledgeAssetVmPublishRequest,
): AssertionSeal {
  const graphScope = createGraphKnowledgeAssetScope(
    request.kaUal,
    request.assertionVersion,
  );
  return {
    merkleRoot: ethers.getBytes(request.seal.merkleRoot),
    authorAddress: ethers.getAddress(request.seal.authorAddress),
    authorAttestationR: ethers.getBytes(request.seal.signature.r),
    authorAttestationVS: ethers.getBytes(request.seal.signature.vs),
    authorSchemeVersion: request.seal.schemeVersion,
    chainId: BigInt(request.sealChainId),
    kav10Address: ethers.getAddress(request.sealKav10Address),
    finalizedAtIso: request.sealFinalizedAtIso,
    contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
    kaUal: graphScope.ual,
    assertionVersion: graphScope.assertionVersion,
    publicTripleCount: request.publicTripleCount,
    ...(request.privateMerkleRoot
      ? { privateMerkleRoot: ethers.getBytes(request.privateMerkleRoot) }
      : {}),
    privateTripleCount: request.privateTripleCount,
    rootEntities: [],
    ...(request.seal.reservedKaId !== undefined
      ? { reservedKaId: BigInt(request.seal.reservedKaId) }
      : {}),
  };
}

export type KnowledgeAssetVmPublishRequestWithoutIntentKey = Omit<
  KnowledgeAssetVmPublishRequest,
  'intentKey'
>;

/** Canonical immutable projection of the persisted queued-publish request. */
export function createKnowledgeAssetVmPublishIntentKey(
  request: KnowledgeAssetVmPublishRequestWithoutIntentKey,
): string {
  const canonicalIntent = {
    contextGraphId: request.contextGraphId,
    name: request.name,
    agentAddress: request.agentAddress ?? null,
    subGraphName: request.subGraphName ?? null,
    shareOperationId: request.shareOperationId,
    roots: request.roots,
    contentScopeVersion: request.contentScopeVersion ?? null,
    kaUal: request.kaUal ?? null,
    assertionVersion: request.assertionVersion ?? null,
    publicTripleCount: request.publicTripleCount ?? null,
    privateMerkleRoot: request.privateMerkleRoot?.toLowerCase() ?? null,
    privateTripleCount: request.privateTripleCount ?? null,
    accessPolicy: request.accessPolicy ?? null,
    allowedPeers: request.allowedPeers ?? [],
    entityProofs: request.entityProofs ?? null,
    sealMerkleRoot: request.sealMerkleRoot.toLowerCase(),
    seal: request.seal,
    sealChainId: request.sealChainId,
    sealKav10Address: request.sealKav10Address,
    sealFinalizedAtIso: request.sealFinalizedAtIso,
    wmCurrentAssertion: request.wmCurrentAssertion ?? null,
    swmCurrentAssertion: request.swmCurrentAssertion ?? null,
    vmCurrentAssertion: request.vmCurrentAssertion ?? null,
    kaNumber: request.kaNumber ?? null,
    reservedUal: request.reservedUal ?? null,
    publishEpochs: request.publishEpochs ?? null,
    // Keep the pre-feature canonical JSON unchanged when the policy is omitted.
    ...(request.pricingPolicy !== undefined
      ? { pricingPolicy: request.pricingPolicy }
      : {}),
    clearSharedMemoryAfter: request.clearSharedMemoryAfter ?? null,
    publisherNodeIdentityIdOverride:
      request.publisherNodeIdentityIdOverride ?? null,
  };
  return `sha256:${createHash('sha256').update(JSON.stringify(canonicalIntent)).digest('hex')}`;
}

export type FinalizedAssertionVmPublishIntentOptions = PublishAuthorSelection & {
  subGraphName?: string;
  publishEpochs?: number;
  pricingPolicy?: PublishOptions['pricingPolicy'];
  clearSharedMemoryAfter?: boolean;
  accessPolicy?: 'public' | 'ownerOnly' | 'allowList';
  allowedPeers?: readonly string[];
  entityProofs?: boolean;
  publisherNodeIdentityIdOverride?: bigint | `${bigint}`;
  publisherOverride?: DKGPublisher;
};

export interface QueuedKnowledgeAssetVmPublishExecutionOptions {
      operationCtx?: OperationContext;
      onPhase?: PhaseCallback;
      publisherOverride?: DKGPublisher;
      /** GH#3081 — observation only: where the queue hears of each step that ends after the confirmation. */
      onPostConfirmationStep?: LiftJobTailStepObserver;
    }

/** A later draft can be numbered from a confirmed record before the queued
 * predecessor's lifecycle write. Do not turn that interval into a second mint. */
export async function resolveVmPredecessor(
  store: TripleStore, contextGraphId: string, scope: ReturnType<typeof createGraphKnowledgeAssetScope>,
  namedRoot: string | undefined, binding: { reservedUal?: string; subGraphName?: string }, targetMetaGraphUri?: string,
): Promise<string | undefined> {
  // The first publication may already be confirmed while its named VM
  // pointer is still empty. In that gap even a v1 create needs proof of absence.
  if (namedRoot && BigInt(scope.assertionVersion) <= 1n) return namedRoot;
  const { ual } = scope;
  const current = await readGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId, ual });
  if (namedRoot) {
    // A direct update has no named tail to wait for. Bind the next update
    // to the confirmed predecessor even when its named pointer is behind.
    if (current.state !== 'confirmed'
      || BigInt(current.envelope.assertionVersion) + 1n !== BigInt(scope.assertionVersion)) return namedRoot;
    const root = ethers.hexlify(current.envelope.merkleRoot).slice(2);
    if (root === namedRoot.toLowerCase().replace(/^0x/, '')) return namedRoot;
    if (binding.reservedUal === ual && binding.subGraphName === current.envelope.subGraphName) return root;
  } else {
    // A completed local-only v1 leaves a valid tentative record without a chain mint.
    const canMint = (record: typeof current) => record.state === 'absent'
      || (record.state === 'tentative' && binding.subGraphName === record.envelope.subGraphName
        && BigInt(record.envelope.assertionVersion) === 1n && BigInt(scope.assertionVersion) === 1n);
    if (canMint(current) && (!targetMetaGraphUri || canMint(await readGraphKnowledgeAssetMetadataEnvelope(
      store, { contextGraphId, ual, targetMetaGraphUri })))) return;
  }
  throw Object.assign(new Error(`The preceding VM confirmation for ${ual} is pending. Retry after its lifecycle is updated.`),
    { code: 'KA_VM_CONFIRMATION_PENDING', retryable: true });
}

/** Both execution paths read the same lifecycle record before selecting create or update. */
export async function readVmLifecyclePointers(
  store: TripleStore, metaGraph: string, lifecycleUri: string,
  source: 'agent.vmPublish.lifecyclePointer' | 'agent.asyncVmPublish.lifecyclePointer',
) {
  const pointerRes = await store.query(
    `SELECT ?vm ?kaNum ?reservation WHERE { GRAPH <${metaGraph}> {
      OPTIONAL { <${lifecycleUri}> <${VM_CURRENT_ASSERTION_PRED}> ?vm }
      OPTIONAL { <${lifecycleUri}> <${KA_ID_PRED}> ?kaNum }
      OPTIONAL { <${lifecycleUri}> <${RESERVED_UAL_PRED}> ?reservation }
    } } LIMIT 1`,
    { source },
  );
  const stripLit = (v?: string) => v?.replace(/^"/, '').replace(/"(\^\^<[^>]+>)?$/, '');
  const pointerRow = pointerRes.type === 'bindings' ? pointerRes.bindings[0] : undefined;

  return {
    vm: stripLit(pointerRow?.['vm']),
    reservedUal: stripLit(pointerRow?.['reservation']),
    kaNumber: stripLit(pointerRow?.['kaNum']),
  };
}
