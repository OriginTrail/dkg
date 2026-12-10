import type { DKGAgent } from './dkg-agent.js';
// SPDX-License-Identifier: Apache-2.0
import { executeSealedKnowledgeAssetVmUpdate, validateVmPublishDeployment } from './vm-publish-workflow.js';
import { admitQueuedCatalogPublicationV1 } from './internal/queued-catalog-publication-admission.js';
import { finalizeQueuedKnowledgeAssetVmPublish } from './queued-publish-finalization.js';
import { planKnowledgeAssetVmPublication, assertionSealFromQueuedKnowledgeAssetVmPublishRequest } from './internal/knowledge-asset-vm-publish-request.js';
import { contextGraphMetaUri, assertionLifecycleUri, contextGraphAssertionUri, createOperationContext, type AssertionSeal, GRAPH_KA_CONTENT_SCOPE_VERSION, LegacyKnowledgeAssetReadOnlyError, createGraphKnowledgeAssetScope, type OperationContext } from '@origintrail-official/dkg-core';
import { DKGPublisher, computeFlatKCRootV10 as computeFlatKCRoot, computePrivateRootV10 as computePrivateRoot, skolemizeKnowledgeAssetParts, type PublishOptions, type PublishResult, type AsyncKnowledgeAssetVmPublishExecutionResult, type PhaseCallback, KA_ID_PRED, VM_CURRENT_ASSERTION_PRED, type KnowledgeAssetVmPublishRequest } from '@origintrail-official/dkg-publisher';
import { pickPublishLifecycleHooks, type LiftJobTailStepObserver, type PublishLifecycleHooks } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { normalizeOptionalContextGraphId, prepareQueuedKnowledgeAssetVmPublishOptions, queuedKnowledgeAssetAccessEnvelope, INTERNAL_QUEUED_UPDATE_OPERATION } from './vm-publish-workflow-helpers.js';
import type { VmPublishDependencies } from './vm-publish-workflow.js';

interface QueuedVmPublishDependencies {
  readonly agent: VmPublishDependencies<
    '_buildPrecomputedUpdateAttestationForSeal' | '_resolveInlineEncryption' | '_stampPointer' | '_stampPointerIfDivergedFromVm' | '_stampQueuedKnowledgeAssetVmPublishedLifecycle' | '_writeQueuedKnowledgeAssetVmPublishReceipt' | 'admitConfirmedCatalogPublicationV1' | 'createV10ACKProvider' | 'getContextGraphOnChainId' | 'gossip' | 'peerId' | 'publisher' | 'retireLegacySwmAfterVerifiedVmTwin' | 'store' | 'update'>;
  readonly chain: DKGAgent['chain'];
  readonly afterConfirmedGraphScopedVmPublishV1: OmitThisParameter<DKGAgent['afterConfirmedGraphScopedVmPublishV1']>;
  readonly defaultAgentAddress: DKGAgent['defaultAgentAddress'];
  readonly log: DKGAgent['log'];
}

export async function publishQueuedKnowledgeAssetVmPublish(
    host: QueuedVmPublishDependencies,
    inputRequest: KnowledgeAssetVmPublishRequest,
    publishOptions: PublishOptions,
    opts?: {
      operationCtx?: OperationContext;
      onPhase?: PhaseCallback;
      publisherOverride?: DKGPublisher;
      /** GH#3081 — observation only: where the queue hears of each step that ends after the confirmation. */
      onPostConfirmationStep?: LiftJobTailStepObserver;
    },
  ): Promise<AsyncKnowledgeAssetVmPublishExecutionResult & { assertionUri: string; seal: AssertionSeal }> {
    const { graphScopedRequest: request } = admitQueuedCatalogPublicationV1(host.agent, inputRequest);
    const ctx = opts?.operationCtx ?? publishOptions.operationCtx ?? createOperationContext('publishFromSWM');
    const publisher = opts?.publisherOverride ?? host.agent.publisher;
    // GH#2270 PR-3 r4 — the cross-cutting execution hooks, gathered ONCE and threaded UNCHANGED
    // through whichever branch (create publish / update) executes the queued transaction. The
    // update branch used to name its forwarded fields one by one and simply omitted
    // `onBeforeBroadcast` — so every named-KA update sent its transaction with no durable
    // write-ahead. One object, spread into both branches, makes "the branch dropped a hook" a
    // structural impossibility rather than a review item; computed per-branch fields stay
    // explicit where they are.
    // r10 (3877910013) — ONE typed extraction of the lifecycle hooks (adding a hook happens
    // in the shared type + picker, never in per-boundary field lists); only the queued
    // onPhase override precedence is applied on top.
    const executionHooks: PublishLifecycleHooks = {
      ...pickPublishLifecycleHooks(publishOptions),
      onPhase: opts?.onPhase ?? publishOptions.onPhase,
    };
    const capturedPricingPolicy = inputRequest.pricingPolicy ?? 'network-visible';
    const executionPricingPolicy = publishOptions.pricingPolicy ?? capturedPricingPolicy;
    if (executionPricingPolicy !== capturedPricingPolicy) {
      throw Object.assign(
        new Error(
          `Queued VM publish for "${inputRequest.name}" has pricingPolicy=${executionPricingPolicy}, `
            + `but its immutable request captured pricingPolicy=${capturedPricingPolicy}.`,
        ),
        { code: 'PUBLISH_INTENT_STALE' },
      );
    }
    if (inputRequest.contentScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION) {
      throw new LegacyKnowledgeAssetReadOnlyError();
    }
    if (!request) {
      throw new Error('Queued graph-scoped VM publish has an incomplete KA content envelope');
    }
    const graphScope = createGraphKnowledgeAssetScope(
      request.kaUal,
      request.assertionVersion,
    );
    const agentAddress = request.agentAddress ?? host.defaultAgentAddress ?? host.agent.peerId;
    const assertionUri = contextGraphAssertionUri(
      request.contextGraphId,
      agentAddress,
      request.name,
      request.subGraphName,
    );
    const lifecycleUri = assertionLifecycleUri(
      request.contextGraphId,
      agentAddress,
      request.name,
      request.subGraphName,
    );
    const metaGraph = contextGraphMetaUri(request.contextGraphId);

    const seal = assertionSealFromQueuedKnowledgeAssetVmPublishRequest(request);
    const queuedMerkleRoot = ethers.hexlify(seal.merkleRoot).toLowerCase();
    if (queuedMerkleRoot !== request.sealMerkleRoot.toLowerCase()) {
      throw Object.assign(
        new Error(
          `Queued VM publish for "${request.name}" has inconsistent seal roots: ` +
            `${request.sealMerkleRoot} != ${queuedMerkleRoot}.`,
        ),
        { code: 'PUBLISH_INTENT_STALE' },
      );
    }

    await validateVmPublishDeployment(host, seal, 'publishQueuedKnowledgeAssetVmPublish');

    const snapshotParts = await skolemizeKnowledgeAssetParts(
      publishOptions.quads.map((q) => ({ ...q, graph: '' })),
      (publishOptions.privateQuads ?? []).map((q) => ({ ...q, graph: '' })),
      { allowCanonicalSkolemTerms: true },
    );
    const snapshotQuads = snapshotParts.publicQuads;
    const snapshotPrivateQuads = snapshotParts.privateQuads;
    if (snapshotQuads.length === 0 && snapshotPrivateQuads.length === 0) {
      throw new Error(
        `No queued shared-memory snapshot quads for context graph ${request.contextGraphId} ` +
          `share operation ${request.shareOperationId}`,
      );
    }
    if (
      snapshotQuads.length !== seal.publicTripleCount
      || snapshotPrivateQuads.length !== seal.privateTripleCount
    ) {
      throw new Error(
        `Queued graph-scoped VM publish triple-count mismatch for ${graphScope.ual}: ` +
          `seal=${seal.publicTripleCount}/${seal.privateTripleCount}, ` +
          `snapshot=${snapshotQuads.length}/${snapshotPrivateQuads.length}`,
      );
    }
    const snapshotPrivateRoot = computePrivateRoot(snapshotPrivateQuads);
    const privateRootMatches = seal.privateMerkleRoot === undefined
      ? snapshotPrivateRoot === undefined
      : snapshotPrivateRoot !== undefined
        && seal.privateMerkleRoot.length === snapshotPrivateRoot.length
        && seal.privateMerkleRoot.every((byte, index) => byte === snapshotPrivateRoot[index]);
    if (!privateRootMatches) {
      throw new Error(`Queued graph-scoped VM publish private Merkle mismatch for ${graphScope.ual}`);
    }
    const snapshotMerkleRoot = computeFlatKCRoot(
      snapshotQuads,
      snapshotPrivateRoot ? [snapshotPrivateRoot] : [],
    );
    if (
      snapshotMerkleRoot.length !== seal.merkleRoot.length
      || !snapshotMerkleRoot.every((byte, index) => byte === seal.merkleRoot[index])
    ) {
      throw new Error(`Queued graph-scoped VM publish Merkle mismatch for ${graphScope.ual}`);
    }

    const pointerRes = await host.agent.store.query(
      `SELECT ?vm ?kaNum WHERE { GRAPH <${metaGraph}> {
        OPTIONAL { <${lifecycleUri}> <${VM_CURRENT_ASSERTION_PRED}> ?vm }
        OPTIONAL { <${lifecycleUri}> <${KA_ID_PRED}> ?kaNum }
      } } LIMIT 1`,
      { source: 'agent.asyncVmPublish.lifecyclePointer' },
    );
    const stripLit = (v?: string) => v?.replace(/^"/, '').replace(/"(\^\^<[^>]+>)?$/, '');
    const pointerRow = pointerRes.type === 'bindings' ? pointerRes.bindings[0] : undefined;
    const vmCurrent = request.vmCurrentAssertion ?? stripLit(pointerRow?.['vm']);
    const operationPlan = planKnowledgeAssetVmPublication({
      vmCurrentAssertion: vmCurrent,
      pricingPolicy: request.pricingPolicy,
    });
    const stampedNumberStr = request.kaNumber ?? stripLit(pointerRow?.['kaNum']);

    if (graphScope.agentAddress.toLowerCase() !== seal.authorAddress.toLowerCase()) {
      throw new Error(
        `Queued graph-scoped seal author ${seal.authorAddress} does not match UAL author ${graphScope.agentAddress}`,
      );
    }
    if (
      stampedNumberStr !== undefined
      && stampedNumberStr !== ''
      && BigInt(stampedNumberStr) !== BigInt(graphScope.kaNumber)
    ) {
      throw new Error(
        `Queued lifecycle kaId number ${stampedNumberStr} does not match UAL number ${graphScope.kaNumber}`,
      );
    }
    const packedKaId =
      (BigInt(graphScope.agentAddress) << 96n)
      | BigInt(graphScope.kaNumber);
    if (seal.reservedKaId !== undefined && seal.reservedKaId !== packedKaId) {
      throw new Error(
        `Queued seal reservedKaId ${seal.reservedKaId} does not match UAL-derived kaId ${packedKaId}`,
      );
    }
    let result: PublishResult;
    const onChainCapable =
      typeof host.chain.getEvmChainId === 'function' &&
      typeof host.chain.getKnowledgeAssetsLifecycleAddress === 'function';
    let queuedOnChainContextGraphId: string | undefined;

    if (operationPlan.kind === 'update') {
    result = await executeSealedKnowledgeAssetVmUpdate({
      host: host.agent, publisher, seal, packedKaId, contextGraphId: request.contextGraphId,
      publicQuads: snapshotQuads, privateQuads: snapshotPrivateQuads,
      privateRoot: snapshotPrivateRoot, scope: graphScope,
      updateOptions: { operationCtx: ctx, ...executionHooks, subGraphName: request.subGraphName,
        [INTERNAL_QUEUED_UPDATE_OPERATION]: { shareOperationId: request.shareOperationId,
          publisherPeerId: publishOptions.publisherPeerId ?? host.agent.peerId },
        ...queuedKnowledgeAssetAccessEnvelope(request) },
    });
    } else {
      const recoveredReservedKaId = seal.reservedKaId ?? packedKaId;
      if (recoveredReservedKaId === undefined && onChainCapable) {
        throw new Error(
          `publishQueuedKnowledgeAssetVmPublish: cannot recover the reservedKaId for <${assertionUri}>. ` +
            `Re-finalize the assertion before publishing asynchronously.`,
        );
      }
      const queuedSnapshotOnChainContextGraphId = normalizeOptionalContextGraphId(publishOptions.publishContextGraphId);
      if (onChainCapable) {
        try {
          queuedOnChainContextGraphId = normalizeOptionalContextGraphId(
            await host.agent.getContextGraphOnChainId(request.contextGraphId),
          ) ?? queuedSnapshotOnChainContextGraphId;
        } catch (err) {
          if (!queuedSnapshotOnChainContextGraphId) throw err;
          host.log.warn(
            ctx,
            `Could not verify queued on-chain cgId ${queuedSnapshotOnChainContextGraphId} for "${request.contextGraphId}" ` +
              `before async VM publish; using the immutable queued snapshot binding: ${
                err instanceof Error ? err.message : String(err)
              }`,
          );
          queuedOnChainContextGraphId = queuedSnapshotOnChainContextGraphId;
        }
      }
      if (onChainCapable && !queuedOnChainContextGraphId) {
        throw Object.assign(
          new Error(`Context graph "${request.contextGraphId}" is not registered on-chain.`),
          { code: 'CG_NOT_REGISTERED' },
        );
      }
      const publisherPublishOptions = { ...publishOptions };
      delete publisherPublishOptions.publishContextGraphId;
      const publishBindingOptions = queuedOnChainContextGraphId
        ? { aeadBindingContextGraphId: queuedOnChainContextGraphId }
        : undefined;
      const { encryptInlinePayload: resolvedEncryptInlinePayload, encryptInlineChunked: resolvedEncryptInlineChunked } = await host.agent._resolveInlineEncryption(
        request.contextGraphId, request.subGraphName, undefined, undefined, publishBindingOptions,
      );
      // #1670 — finalized V2 private assertions seal only the exact submitted
      // RDF. Queued execution must still supply the deterministic catalog
      // capability so the publisher can build independent catalog commitment
      // and staging bytes; it must not append those rows to the snapshot.
      //
      // The queued preparation boundary requires both a verified on-chain CG binding
      // and a live curated-policy encryption result. That keeps local-only and
      // public CGs untouched and prevents queued mapper placeholders from
      // manufacturing trusted catalog triples. The shared preparation boundary
      // returns the unchanged snapshot and exact trust allow-list together so
      // queued/update/sync paths cannot drift independently.
      const queuedPublishPreparation = prepareQueuedKnowledgeAssetVmPublishOptions({
        contextGraphId: request.contextGraphId,
        snapshotQuads,
        onChainContextGraphId: queuedOnChainContextGraphId,
        resolvedEncryptInlinePayload,
        resolvedEncryptInlineChunked,
        queuedEncryptInlinePayload: publishOptions.encryptInlinePayload,
        queuedEncryptInlineChunked: publishOptions.encryptInlineChunked,
      });
      result = await publisher.publish({
        ...publisherPublishOptions,
        contextGraphId: request.contextGraphId,
        quads: queuedPublishPreparation.quads,
        privateQuads: snapshotPrivateQuads.length > 0 ? snapshotPrivateQuads : undefined,
        publisherPeerId: publishOptions.publisherPeerId ?? host.agent.peerId,
        subGraphName: request.subGraphName,
        contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
        kaUal: graphScope.ual,
        assertionVersion: graphScope.assertionVersion,
        publicTripleCount: seal.publicTripleCount,
        ...(snapshotPrivateRoot ? { privateMerkleRoot: snapshotPrivateRoot } : {}),
        privateTripleCount: seal.privateTripleCount,
        operationCtx: ctx,
        // GH#2270 PR-3 r4 — the same ONE hooks object the update branch spreads. This branch used
        // to get `onBeforeBroadcast` for free through `publisherPublishOptions` and only re-derive
        // `onPhase`; spreading the shared object makes the two branches' hook wiring identical by
        // construction.
        ...executionHooks,
        skipContextGraphEnsure: true,
        v10ACKProvider: publishOptions.v10ACKProvider ?? host.agent.createV10ACKProvider(request.contextGraphId, {
          shareOperationId: request.shareOperationId,
          publisherPeerId: publishOptions.publisherPeerId ?? host.agent.peerId,
          kaUal: request.kaUal,
          assertionVersion: request.assertionVersion,
          accessPolicy: request.accessPolicy ?? 'ownerOnly',
          allowedPeers: request.allowedPeers ?? [],
        }),
        publishEpochs: request.publishEpochs ?? publishOptions.publishEpochs,
        pricingPolicy: operationPlan.pricingPolicy,
        publisherNodeIdentityIdOverride: request.publisherNodeIdentityIdOverride !== undefined
          ? BigInt(request.publisherNodeIdentityIdOverride)
          : publishOptions.publisherNodeIdentityIdOverride,
        precomputedAttestation: {
          expectedMerkleRoot: seal.merkleRoot,
          authorAddress: seal.authorAddress,
          signature: { r: seal.authorAttestationR, vs: seal.authorAttestationVS },
          schemeVersion: seal.authorSchemeVersion,
          reservedKaId: recoveredReservedKaId ?? 0n,
        },
        onChainContextGraphId: queuedOnChainContextGraphId,
        encryptInlinePayload: queuedPublishPreparation.encryptInlinePayload,
        encryptInlineChunked: queuedPublishPreparation.encryptInlineChunked,
        ...(queuedPublishPreparation.trustedNonManifestCatalogTriples
          ? {
              trustedNonManifestCatalogTriples:
                queuedPublishPreparation.trustedNonManifestCatalogTriples,
            }
          : {}),
      });
    }

    const finalized = await finalizeQueuedKnowledgeAssetVmPublish({
      request, seal, result, operationPlan, effectiveAuthor: agentAddress,
      snapshotPrivateRoot, queuedOnChainContextGraphId, onChainCapable, ctx,
    }, {
      agent: host.agent, publisher, log: host.log,
      observeConfirmedCatalog: host.afterConfirmedGraphScopedVmPublishV1,
      onPostConfirmationStep: opts?.onPostConfirmationStep,
    });

    return { ...finalized, assertionUri, seal };
  }
