// SPDX-License-Identifier: Apache-2.0
import { GRAPH_KA_CONTENT_SCOPE_VERSION } from '@origintrail-official/dkg-core';
import type { LegacyV10ACKProvider, PublishOptions, V10ACKProviderObject, V10ACKProviderParams, V10CoreNodeACK } from './publisher.js';

function isLegacyV10ACKProvider(
  provider: NonNullable<PublishOptions['v10ACKProvider']>,
): provider is LegacyV10ACKProvider {
  return provider.length > 1;
}

export async function invokeV10ACKProvider(
  provider: NonNullable<PublishOptions['v10ACKProvider']>,
  params: V10ACKProviderParams,
): Promise<V10CoreNodeACK[]> {
  if (!isLegacyV10ACKProvider(provider)) {
    return (provider as V10ACKProviderObject)(params);
  }

  if (params.contentScopeVersion === GRAPH_KA_CONTENT_SCOPE_VERSION) {
    throw new Error(
      'Graph-scoped V10 ACK collection requires object-form v10ACKProvider ' +
      'so the complete content and access envelopes reach ACK replicas.',
    );
  }

  if (params.ackMode.kind === 'folded-private') {
    throw new Error(
      'Folded-private V10 ACK collection requires object-form v10ACKProvider ' +
      'so privateMerkleRoots reach the ACK collector.',
    );
  }

  const catalogCommitment = params.ackMode.kind === 'curated-catalog'
    ? params.ackMode.catalogCommitment
    : undefined;
  return provider(
    params.merkleRoot,
    params.contextGraphId,
    params.kaCount,
    params.rootEntities,
    params.publicByteSize,
    params.stagingQuads,
    params.epochs,
    params.tokenAmount,
    params.swmGraphId,
    params.subGraphName,
    params.merkleLeafCount,
    params.ackMode.kind === 'curated-catalog' ? true : undefined,
    catalogCommitment,
  );
}
