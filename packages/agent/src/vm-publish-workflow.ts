// SPDX-License-Identifier: Apache-2.0
import type { DKGAgent } from './dkg-agent.js';


import type { AssertionSeal, OperationContext } from '@origintrail-official/dkg-core';
import type { PublishResult, DKGPublisher, PublishLifecycleHooks, PublishOptions } from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';
import { GRAPH_KA_CONTENT_SCOPE_VERSION } from '@origintrail-official/dkg-core';
import { INTERNAL_ROOTLESS_UPDATE_ORIGIN, INTERNAL_QUEUED_UPDATE_OPERATION } from './internal/vm-update-markers.js';

import { packKnowledgeAssetIdFromIdentity, type KnowledgeAssetIdentity } from './ka-identity.js';

/** A mint binds the UAL to the seal author. For a transfer the UAL stays
 * with the issuer and update() checks the signer against the current owner. */
export function vmPublishAssetId(
  route: 'direct' | 'queued', kind: 'initial' | 'update', scope: KnowledgeAssetIdentity,
  seal: AssertionSeal, stampedNumber?: string,
): bigint {
  const queued = route === 'queued';
  if (kind === 'initial' && scope.agentAddress.toLowerCase() !== seal.authorAddress.toLowerCase()) {
    throw new Error(`${queued ? 'Queued graph-scoped' : 'Graph-scoped'} seal author ${seal.authorAddress} does not match UAL author ${scope.agentAddress}`);
  }
  if (stampedNumber !== undefined && stampedNumber !== '' && BigInt(stampedNumber) !== BigInt(scope.kaNumber)) {
    const label = queued ? 'Queued lifecycle' : 'Lifecycle';
    throw new Error(`${label} kaId number ${stampedNumber} does not match ${queued ? '' : 'graph-scoped '}UAL number ${scope.kaNumber}`);
  }
  const id = packKnowledgeAssetIdFromIdentity(scope);
  if (seal.reservedKaId !== undefined && seal.reservedKaId !== id) {
    throw new Error(`${queued ? 'Queued' : 'Graph-scoped'} seal reservedKaId ${seal.reservedKaId} does not match UAL-derived kaId ${id}`);
  }
  return id;
}

export interface SealedVmUpdateOptions extends PublishLifecycleHooks {
  operationCtx?: OperationContext;
  subGraphName?: string;
  accessPolicy?: PublishOptions['accessPolicy'];
  allowedPeers?: PublishOptions['allowedPeers'];
  [INTERNAL_QUEUED_UPDATE_OPERATION]?: Readonly<{ shareOperationId: string; publisherPeerId: string }>;
}

/** The update workflow retains the original receiver while requiring only its two capabilities. */
export interface SealedVmUpdateHost {
  _buildPrecomputedUpdateAttestationForSeal: OmitThisParameter<DKGAgent['_buildPrecomputedUpdateAttestationForSeal']>;
  update: OmitThisParameter<DKGAgent['update']>;
}

/** Bind the shared sealed update envelope; each workflow owns its create/update decision. */
export async function executeSealedKnowledgeAssetVmUpdate(input: {
  host: SealedVmUpdateHost;
  publisher: DKGPublisher;
  seal: AssertionSeal;
  packedKaId: bigint;
  contextGraphId: string;
  publicQuads: Quad[];
  privateQuads: Quad[];
  privateRoot?: Uint8Array;
  scope: { ual: string; assertionVersion: string };
  updateOptions: SealedVmUpdateOptions;
}): Promise<PublishResult> {
  const precomputedUpdateAttestation = await input.host._buildPrecomputedUpdateAttestationForSeal(
    input.packedKaId, input.seal, input.publisher,
  );
  return input.host.update(input.packedKaId, input.contextGraphId,
    input.publicQuads.map(quad => ({ ...quad, graph: '' })),
    input.privateQuads.map(quad => ({ ...quad, graph: '' })), {
      ...input.updateOptions,
      precomputedUpdateAttestation,
      publisherOverride: input.publisher,
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      kaUal: input.scope.ual,
      assertionVersion: input.scope.assertionVersion,
      publicTripleCount: input.seal.publicTripleCount,
      ...(input.privateRoot ? { privateMerkleRoot: input.privateRoot } : {}),
      privateTripleCount: input.seal.privateTripleCount,
      [INTERNAL_ROOTLESS_UPDATE_ORIGIN]: true,
    });
}

/** `PUBLISH_INTENT_STALE` lets a queued job keep the message and the publish route answer 409. */
function foreignSealError(message: string): Error {
  return Object.assign(new Error(message), { code: 'PUBLISH_INTENT_STALE' as const });
}

/**
 * Bind both live and queued seals to the same deployment before any transaction. Call it for an asset with a complete
 * share only: a new seal starts from the shared copy, and a confirmed publish uses that copy up.
 */
export async function validateVmPublishDeployment(chain: DKGAgent['chain'],
  seal: AssertionSeal, source: 'publishQueuedKnowledgeAssetVmPublish' | 'publishFromFinalizedAssertion'): Promise<void> {
  if (!chain.getEvmChainId || !chain.getKnowledgeAssetsLifecycleAddress) return;
  const chainId = await chain.getEvmChainId();
  const address = await chain.getKnowledgeAssetsLifecycleAddress();
  if (chainId !== seal.chainId) {
    // Not re-sealed for this chain: the asset would keep a number that its author may have used here already.
    throw foreignSealError(`${source}: seal binds chainId=${seal.chainId} but daemon is configured for chainId=${chainId}. `
      + (source === 'publishFromFinalizedAssertion' ? 'The author signature is not valid against this chain. ' : '')
      + 'An asset stays with the chain it was sealed for, and finalizing it again keeps this seal. '
      + 'Check which chain this node is configured for, or create a new asset to publish on this chain.');
  }
  if (address.toLowerCase() !== seal.kav10Address.toLowerCase()) {
    // A new seal keeps the asset's number. That is right when a deployment replaces this contract, because its assets
    // stay in their own storage. A separate deployment (another Hub) has its own assets, and one of them may have the
    // number already. The seal doesn't say which deployment it was made for, so the message leaves that to the operator.
    // Keep the message short: a job record cuts it at 512 characters.
    //
    // Finalize returns an existing seal as it is. Only pull-from opens the content for a new one without losing any of
    // it, but it replaces the draft, so newer edits have to be shared first.
    throw foreignSealError(`${source}: seal binds KAv10=${seal.kav10Address} but daemon is configured for KAv10=${address}. `
      + (source === 'publishFromFinalizedAssertion' ? 'The signature is not valid against this deployment. ' : '')
      + 'First check which deployment (Hub) this node is configured for. If it moved on purpose, create a new asset. '
      + 'If only the contract was replaced, the author can replace the seal: share any newer edits, re-open the shared copy '
      + 'with wm/pull-from (layer "swm"), then finalize, share and publish. Finalizing alone keeps this seal.');
  }
}
