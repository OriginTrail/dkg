// SPDX-License-Identifier: Apache-2.0
import type { DKGAgent } from './dkg-agent.js';

/** Each phase names only the capabilities it uses; the original object remains the method receiver. */
export type VmPublishDependencies<K extends keyof DKGAgent> = {
  readonly [P in K]: OmitThisParameter<DKGAgent[P]>;
};

import type { AssertionSeal } from '@origintrail-official/dkg-core';
import type { PublishResult, DKGPublisher } from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';
import { GRAPH_KA_CONTENT_SCOPE_VERSION } from '@origintrail-official/dkg-core';
import { INTERNAL_ROOTLESS_UPDATE_ORIGIN } from './vm-publish-workflow-helpers.js';

type UpdateOptions = NonNullable<Parameters<DKGAgent['update']>[4]>;

/** Bind the shared sealed update envelope; each workflow owns its create/update decision. */
export async function executeSealedKnowledgeAssetVmUpdate(input: {
  host: VmPublishDependencies<'_buildPrecomputedUpdateAttestationForSeal' | 'update'>;
  publisher: DKGPublisher;
  seal: AssertionSeal;
  packedKaId: bigint;
  contextGraphId: string;
  publicQuads: Quad[];
  privateQuads: Quad[];
  privateRoot?: Uint8Array;
  scope: { ual: string; assertionVersion: string };
  updateOptions: UpdateOptions;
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

/** Bind both live and queued seals to the same deployment before any transaction. */
export async function validateVmPublishDeployment(host: { readonly chain: DKGAgent['chain'] },
  seal: AssertionSeal, source: 'publishQueuedKnowledgeAssetVmPublish' | 'publishFromFinalizedAssertion'): Promise<void> {
  if (!host.chain.getEvmChainId || !host.chain.getKnowledgeAssetsLifecycleAddress) return;
  const chainId = await host.chain.getEvmChainId();
  const address = await host.chain.getKnowledgeAssetsLifecycleAddress();
  if (chainId !== seal.chainId) {
    throw new Error(`${source}: seal binds chainId=${seal.chainId} but daemon is configured for chainId=${chainId}. `
      + (source === 'publishFromFinalizedAssertion' ? 'The author signature is not valid against this chain. ' : '')
      + 'Re-finalize the assertion against the target chain.');
  }
  if (address.toLowerCase() !== seal.kav10Address.toLowerCase()) {
    throw new Error(`${source}: seal binds KAv10=${seal.kav10Address} but daemon is configured for KAv10=${address}.`
      + (source === 'publishFromFinalizedAssertion' ? ' The signature is not valid against this deployment.' : ''));
  }
}
