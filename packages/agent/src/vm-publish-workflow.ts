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

/** Finalize returns an existing seal as it is, so the content has to become an unsealed draft first. */
const STALE_SEAL_RECOVERY = ' Finalizing again keeps this seal. Its author can replace it: re-open the shared asset with '
  + 'wm/pull-from (layer "swm"), or, if it was never shared, discard the draft, create it again and write its content. '
  + 'Then finalize, share and publish it.';

/** Bind both live and queued seals to the same deployment before any transaction. */
export async function validateVmPublishDeployment(chain: DKGAgent['chain'],
  seal: AssertionSeal, source: 'publishQueuedKnowledgeAssetVmPublish' | 'publishFromFinalizedAssertion'): Promise<void> {
  if (!chain.getEvmChainId || !chain.getKnowledgeAssetsLifecycleAddress) return;
  const chainId = await chain.getEvmChainId();
  const address = await chain.getKnowledgeAssetsLifecycleAddress();
  if (chainId !== seal.chainId) {
    throw new Error(`${source}: seal binds chainId=${seal.chainId} but daemon is configured for chainId=${chainId}.`
      + (source === 'publishFromFinalizedAssertion' ? ' The author signature is not valid against this chain.' : '')
      + STALE_SEAL_RECOVERY);
  }
  if (address.toLowerCase() !== seal.kav10Address.toLowerCase()) {
    throw new Error(`${source}: seal binds KAv10=${seal.kav10Address} but daemon is configured for KAv10=${address}.`
      + (source === 'publishFromFinalizedAssertion' ? ' The signature is not valid against this deployment.' : '')
      + STALE_SEAL_RECOVERY);
  }
}
