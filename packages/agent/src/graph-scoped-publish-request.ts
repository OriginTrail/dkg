// SPDX-License-Identifier: Apache-2.0
import {
  createGraphKnowledgeAssetScope, GRAPH_KA_CONTENT_SCOPE_VERSION, type decodePublishRequest,
} from '@origintrail-official/dkg-core';
import { protobufScalarToBigInt } from './protobuf-scalars.js';

export interface GraphScopedPublishRequest {
  scope: ReturnType<typeof createGraphKnowledgeAssetScope>;
  publicTripleCount: number;
  privateTripleCount: number;
  privateMerkleRoot?: Uint8Array;
  accessPolicy: 'public' | 'ownerOnly' | 'allowList';
  allowedPeers: string[];
}

/** The graph-scoped envelope of a publish message, or undefined for a message in the old format. */
export function resolveGraphScopedPublishRequest(
  request: ReturnType<typeof decodePublishRequest>,
): GraphScopedPublishRequest | undefined {
  const privateMerkleRoot = request.privateMerkleRoot?.length
    ? new Uint8Array(request.privateMerkleRoot)
    : undefined;
  const hasGraphField =
    (request.contentScopeVersion ?? 0) !== 0
    || Boolean(request.assertionVersion)
    || (request.publicTripleCount ?? 0) > 0
    || privateMerkleRoot !== undefined
    || (request.privateTripleCount ?? 0) > 0
    || Boolean(request.accessPolicy)
    || (request.allowedPeers?.length ?? 0) > 0;
  if (!hasGraphField) return undefined;
  if (request.contentScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION) {
    throw new Error(
      `Graph-scoped gossip requires contentScopeVersion=${GRAPH_KA_CONTENT_SCOPE_VERSION}`,
    );
  }
  if (!request.ual) {
    throw new Error('Graph-scoped gossip requires a UAL');
  }
  if (!request.assertionVersion || request.kas.length !== 0) {
    throw new Error('Graph-scoped gossip requires assertionVersion and no legacy KA manifest');
  }
  const scope = createGraphKnowledgeAssetScope(request.ual, request.assertionVersion);
  if (
    scope.ual !== request.ual
    || scope.assertionVersion !== '1'
    || !request.chainId
    || scope.chainId !== request.chainId
  ) {
    throw new Error('Graph-scoped gossip has a non-canonical initial KA scope');
  }
  const kaNumber = BigInt(scope.kaNumber);
  if (kaNumber >= (1n << 96n)) {
    throw new Error('Graph-scoped gossip KA number exceeds the 96-bit author namespace');
  }
  const packedKaId = (BigInt(scope.agentAddress) << 96n) | kaNumber;
  const startKAId = protobufScalarToBigInt(request.startKAId ?? 0);
  const endKAId = protobufScalarToBigInt(request.endKAId ?? 0);
  if (startKAId !== packedKaId || endKAId !== packedKaId) {
    throw new Error(
      `Graph-scoped gossip UAL-derived kaId ${packedKaId} does not match ` +
        `published range ${startKAId}..${endKAId}`,
    );
  }
  const publicTripleCount = request.publicTripleCount ?? 0;
  const privateTripleCount = request.privateTripleCount ?? 0;
  if (
    !Number.isSafeInteger(publicTripleCount)
    || publicTripleCount < 0
    || !Number.isSafeInteger(privateTripleCount)
    || privateTripleCount < 0
    || (publicTripleCount === 0 && privateTripleCount === 0)
    || (privateTripleCount > 0 && privateMerkleRoot?.length !== 32)
    || (privateTripleCount === 0 && privateMerkleRoot !== undefined)
  ) {
    throw new Error('Graph-scoped gossip has an invalid content envelope');
  }
  const accessPolicy = request.accessPolicy;
  if (accessPolicy !== 'public' && accessPolicy !== 'ownerOnly' && accessPolicy !== 'allowList') {
    throw new Error(`Graph-scoped gossip has invalid accessPolicy: ${accessPolicy || '(empty)'}`);
  }
  const rawAllowedPeers = request.allowedPeers ?? [];
  const allowedPeers = [...new Set(rawAllowedPeers.map((peer) => peer.trim()).filter(Boolean))];
  if (
    allowedPeers.length !== rawAllowedPeers.length
    || (accessPolicy === 'allowList' && allowedPeers.length === 0)
    || (accessPolicy !== 'allowList' && allowedPeers.length > 0)
  ) {
    throw new Error('Graph-scoped gossip has an invalid access-policy peer envelope');
  }
  return {
    scope,
    publicTripleCount,
    privateTripleCount,
    ...(privateMerkleRoot ? { privateMerkleRoot } : {}),
    accessPolicy,
    allowedPeers,
  };
}
