// SPDX-License-Identifier: Apache-2.0
import type { DKGAgent } from './dkg-agent.js';

/** The publication workflow owns policy; the agent supplies bound capabilities. */
export interface KnowledgeAssetVmPublishHost {
  readonly store: DKGAgent['store'];
  readonly chain: DKGAgent['chain'];
  readonly publisher: DKGAgent['publisher'];
  readonly defaultAgentAddress: DKGAgent['defaultAgentAddress'];
  readonly peerId: DKGAgent['peerId'];
  readonly log: DKGAgent['log'];
  readonly assertion: DKGAgent['assertion'];
  readonly gossip: DKGAgent['gossip'];
  readonly stampPublishedLifecycle: DKGAgent['publishedNamedKaVmLifecycleWriter'];
  readonly retireLegacySwmAfterVerifiedVmTwin: OmitThisParameter<DKGAgent['retireLegacySwmAfterVerifiedVmTwin']>;
  readonly _writeQueuedKnowledgeAssetVmPublishReceipt: OmitThisParameter<DKGAgent['_writeQueuedKnowledgeAssetVmPublishReceipt']>;
  readonly _stampQueuedKnowledgeAssetVmPublishedLifecycle: OmitThisParameter<DKGAgent['_stampQueuedKnowledgeAssetVmPublishedLifecycle']>;
  readonly admitConfirmedCatalogPublicationV1: OmitThisParameter<DKGAgent['admitConfirmedCatalogPublicationV1']>;
  readonly resolveFinalizedAssertionPublishAuthor: OmitThisParameter<DKGAgent['resolveFinalizedAssertionPublishAuthor']>;
  readonly getCustodialAgentPrivateKey: OmitThisParameter<DKGAgent['getCustodialAgentPrivateKey']>;
  readonly _canReSignUpdateAttestationForAuthor: OmitThisParameter<DKGAgent['_canReSignUpdateAttestationForAuthor']>;
  readonly _nextUpdateVersionOrUndefined: OmitThisParameter<DKGAgent['_nextUpdateVersionOrUndefined']>;
  readonly _buildPrecomputedUpdateAttestationForSeal: OmitThisParameter<DKGAgent['_buildPrecomputedUpdateAttestationForSeal']>;
  readonly update: OmitThisParameter<DKGAgent['update']>;
  readonly getContextGraphOnChainId: OmitThisParameter<DKGAgent['getContextGraphOnChainId']>;
  readonly _resolveInlineEncryption: OmitThisParameter<DKGAgent['_resolveInlineEncryption']>;
  readonly createV10ACKProvider: OmitThisParameter<DKGAgent['createV10ACKProvider']>;
  readonly afterConfirmedGraphScopedVmPublishV1: OmitThisParameter<DKGAgent['afterConfirmedGraphScopedVmPublishV1']>;
  readonly _loadSelectedSWMQuads: OmitThisParameter<DKGAgent['_loadSelectedSWMQuads']>;
  readonly _stampPointer: OmitThisParameter<DKGAgent['_stampPointer']>;
  readonly _stampPointerIfDivergedFromVm: OmitThisParameter<DKGAgent['_stampPointerIfDivergedFromVm']>;
  readonly publishFromSharedMemory: OmitThisParameter<DKGAgent['publishFromSharedMemory']>;
}

import type { AssertionSeal } from '@origintrail-official/dkg-core';
import type { PublishResult, DKGPublisher } from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';
import type { planKnowledgeAssetVmPublication } from './internal/knowledge-asset-vm-publish-request.js';
import { GRAPH_KA_CONTENT_SCOPE_VERSION } from '@origintrail-official/dkg-core';
import { INTERNAL_ROOTLESS_UPDATE_ORIGIN } from './vm-publish-workflow-helpers.js';

type VmPublicationPlan = ReturnType<typeof planKnowledgeAssetVmPublication>;
type UpdateOptions = NonNullable<Parameters<KnowledgeAssetVmPublishHost['update']>[4]>;

/** Both entrypoints select the same physical operation and bind the same sealed update envelope. */
export async function executeKnowledgeAssetVmPublication(input: {
  host: KnowledgeAssetVmPublishHost;
  operationPlan: VmPublicationPlan;
  publisher: DKGPublisher;
  seal: AssertionSeal;
  packedKaId: bigint;
  contextGraphId: string;
  publicQuads: Quad[];
  privateQuads: Quad[];
  privateRoot?: Uint8Array;
  scope: { ual: string; assertionVersion: string };
  updateOptions: UpdateOptions;
  mint(plan: Extract<VmPublicationPlan, { kind: 'initial' }>): Promise<PublishResult>;
}): Promise<PublishResult> {
  if (input.operationPlan.kind === 'initial') return input.mint(input.operationPlan);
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
export async function validateVmPublishDeployment(host: Pick<KnowledgeAssetVmPublishHost, 'chain'>,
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
