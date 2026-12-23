// SPDX-License-Identifier: Apache-2.0
import type { DKGAgent } from './dkg-agent.js';


import type { AssertionSeal, OperationContext } from '@origintrail-official/dkg-core';
import type { PublishResult, DKGPublisher, PublishLifecycleHooks, PublishOptions } from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';
import { GRAPH_KA_CONTENT_SCOPE_VERSION } from '@origintrail-official/dkg-core';
import { INTERNAL_ROOTLESS_UPDATE_ORIGIN, INTERNAL_QUEUED_UPDATE_OPERATION } from './internal/vm-update-markers.js';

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
    // Finalize returns an existing seal as it is. Only pull-from opens the content for a new one without losing any of
    // it, but it replaces the draft, so newer edits have to be shared first.
    throw foreignSealError(`${source}: seal binds KAv10=${seal.kav10Address} but daemon is configured for KAv10=${address}. `
      + (source === 'publishFromFinalizedAssertion' ? 'The signature is not valid against this deployment. ' : '')
      + 'Finalizing again keeps this seal. Its author can replace it: share the latest draft if it is not shared yet, '
      + 're-open it with wm/pull-from (layer "swm"), then finalize, share and publish it.');
  }
}
