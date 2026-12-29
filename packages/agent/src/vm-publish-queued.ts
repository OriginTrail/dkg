import { afterConfirmedGraphScopedVmPublishV1 } from './internal/confirmed-publish-tail.js';
import { runQueuedPublish } from './late-publish-record.js';
import { assertShareIsStored } from './internal/open-publish-wait.js';
import { clearSharesOfGraph } from './internal/clear-shares-beside-publish.js';
import { beforeFirstPublish, contextGraphNotRegisteredError, isNameWithSeveralNumbers } from './internal/registration-for-publish.js';
import type { QueuedKnowledgeAssetVmPublishExecutionOptions } from './internal/knowledge-asset-vm-publish-request.js';
import type { DKGAgent } from './dkg-agent.js';
import { executeSealedKnowledgeAssetVmUpdate, validateVmPublishDeployment } from './vm-publish-workflow.js';
import { admitQueuedCatalogPublicationV1 } from './internal/queued-catalog-publication-admission.js';
import { finalizeQueuedKnowledgeAssetVmPublish } from './queued-publish-finalization.js';
import { planKnowledgeAssetVmPublication, assertionSealFromQueuedKnowledgeAssetVmPublishRequest } from './internal/knowledge-asset-vm-publish-request.js';
import { contextGraphMetaUri, assertionLifecycleUri, contextGraphAssertionUri, createOperationContext, type AssertionSeal, GRAPH_KA_CONTENT_SCOPE_VERSION, LegacyKnowledgeAssetReadOnlyError, createGraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import { assertionLifecycleWriteLockKey, validateSealedKnowledgeAssetPayload, withKeyedLocks, type PublishOptions, type PublishResult, type AsyncKnowledgeAssetVmPublishExecutionResult, KA_ID_PRED, VM_CURRENT_ASSERTION_PRED, type KnowledgeAssetVmPublishRequest } from '@origintrail-official/dkg-publisher';
import { pickPublishLifecycleHooks, type PublishLifecycleHooks } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { normalizeOptionalContextGraphId, prepareQueuedKnowledgeAssetVmPublishOptions, queuedKnowledgeAssetAccessEnvelope } from './vm-publish-workflow-helpers.js';
import { INTERNAL_QUEUED_UPDATE_OPERATION } from './internal/vm-update-markers.js';
import { DKGAgentBase } from './dkg-agent-base.js';

export class QueuedVmPublishMethods extends DKGAgentBase {
  async publishQueuedKnowledgeAssetVmPublish(
    this: DKGAgent,
    request: KnowledgeAssetVmPublishRequest,
    publishOptions: PublishOptions,
    opts?: QueuedKnowledgeAssetVmPublishExecutionOptions,
  ): Promise<AsyncKnowledgeAssetVmPublishExecutionResult & { assertionUri: string; seal: AssertionSeal }> {
    return runQueuedPublish(this, request.kaUal, () =>
      QueuedVmPublishMethods.prototype.executeQueuedKnowledgeAssetVmPublish.call(this, request, publishOptions, opts),
    { graph: { contextGraphId: request.contextGraphId, subGraphName: request.subGraphName }, merkleRoot: request.sealMerkleRoot });
  }

  protected async executeQueuedKnowledgeAssetVmPublish(
    this: DKGAgent,
    inputRequest: KnowledgeAssetVmPublishRequest,
    publishOptions: PublishOptions,
    opts?: QueuedKnowledgeAssetVmPublishExecutionOptions,
  ): Promise<AsyncKnowledgeAssetVmPublishExecutionResult & { assertionUri: string; seal: AssertionSeal }> {
    const { graphScopedRequest: request } = admitQueuedCatalogPublicationV1(this, inputRequest);
    const ctx = opts?.operationCtx ?? publishOptions.operationCtx ?? createOperationContext('publishFromSWM');
    const publisher = opts?.publisherOverride ?? this.publisher;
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
    await assertShareIsStored(this, request, publishOptions.quads);
    const graphScope = createGraphKnowledgeAssetScope(
      request.kaUal,
      request.assertionVersion,
    );
    const agentAddress = request.agentAddress ?? this.defaultAgentAddress ?? this.peerId;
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

    await validateVmPublishDeployment(this.chain, seal, 'publishQueuedKnowledgeAssetVmPublish');

    const {
      normalizedPublicQuads: snapshotQuads,
      normalizedPrivateQuads: snapshotPrivateQuads,
      privateMerkleRoot: snapshotPrivateRoot,
    } = await validateSealedKnowledgeAssetPayload(
      seal,
      publishOptions.quads.map((q) => ({ ...q, graph: '' })),
      (publishOptions.privateQuads ?? []).map((q) => ({ ...q, graph: '' })),
      {
        emptyPayload: () => new Error(
          `No queued shared-memory snapshot quads for context graph ${request.contextGraphId} ` +
            `share operation ${request.shareOperationId}`,
        ),
        countMismatch: (_part, publicCount, privateCount) => new Error(
          `Queued graph-scoped VM publish triple-count mismatch for ${graphScope.ual}: ` +
            `seal=${seal.publicTripleCount}/${seal.privateTripleCount}, ` +
            `snapshot=${publicCount}/${privateCount}`,
        ),
        privateRootMismatch: () => new Error(`Queued graph-scoped VM publish private Merkle mismatch for ${graphScope.ual}`),
        rootMismatch: () => new Error(`Queued graph-scoped VM publish Merkle mismatch for ${graphScope.ual}`),
      },
    );

    const pointerRes = await this.store.query(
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
      typeof this.chain.getEvmChainId === 'function' &&
      typeof this.chain.getKnowledgeAssetsLifecycleAddress === 'function';
    let queuedOnChainContextGraphId: string | undefined;

    if (operationPlan.kind === 'update') {
    result = await executeSealedKnowledgeAssetVmUpdate({
      host: this, publisher, seal, packedKaId, contextGraphId: request.contextGraphId,
      publicQuads: snapshotQuads, privateQuads: snapshotPrivateQuads,
      privateRoot: snapshotPrivateRoot, scope: graphScope,
      updateOptions: { operationCtx: ctx, ...executionHooks, subGraphName: request.subGraphName,
        [INTERNAL_QUEUED_UPDATE_OPERATION]: { shareOperationId: request.shareOperationId,
          publisherPeerId: publishOptions.publisherPeerId ?? this.peerId },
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
      // A queued number does not count for a graph whose own registration isn't known yet.
      const queuedSnapshotOnChainContextGraphId = this.contextGraphBindingState.isWithheld(request.contextGraphId)
        ? undefined
        : normalizeOptionalContextGraphId(publishOptions.publishContextGraphId);
      if (onChainCapable) {
        try {
          queuedOnChainContextGraphId = normalizeOptionalContextGraphId(
            await beforeFirstPublish(request.contextGraphId, () => this.getContextGraphOnChainId(request.contextGraphId)),
          ) ?? queuedSnapshotOnChainContextGraphId;
        } catch (err) {
          // The queued number is from the store, not from the chain, so it can't say which of several numbers there is meant.
          if (!queuedSnapshotOnChainContextGraphId || isNameWithSeveralNumbers(err)) throw err;
          this.log.warn(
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
        throw contextGraphNotRegisteredError(request.contextGraphId);
      }
      const publisherPublishOptions = { ...publishOptions };
      delete publisherPublishOptions.publishContextGraphId;
      const publishBindingOptions = queuedOnChainContextGraphId
        ? { aeadBindingContextGraphId: queuedOnChainContextGraphId }
        : undefined;
      // This step fails too while the graph is being registered: when that began after the lookup above, or when the
      // job already has the id, which a registration stores a few writes before its end.
      const { encryptInlinePayload: resolvedEncryptInlinePayload, encryptInlineChunked: resolvedEncryptInlineChunked } = await beforeFirstPublish(request.contextGraphId, () => this._resolveInlineEncryption(
        request.contextGraphId, request.subGraphName, undefined, undefined, publishBindingOptions,
      ), () => this.contextGraphRegistrationsInFlight?.has(request.contextGraphId) === true);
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
        publisherPeerId: publishOptions.publisherPeerId ?? this.peerId,
        keepPrivateAccess: true,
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
        v10ACKProvider: publishOptions.v10ACKProvider ?? this.createV10ACKProvider(request.contextGraphId, {
          shareOperationId: request.shareOperationId,
          publisherPeerId: publishOptions.publisherPeerId ?? this.peerId,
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
      snapshotPublicQuads: snapshotQuads, snapshotPrivateRoot, queuedOnChainContextGraphId, onChainCapable, ctx,
    }, {
      agent: this, publisher, log: this.log,
      underLifecycleLock: run => withKeyedLocks(this.writeLocks,
        [assertionLifecycleWriteLockKey(request.contextGraphId, request.name, agentAddress, request.subGraphName)], run),
      clearSharesOfGraph: () => clearSharesOfGraph(this, publisher, request, graphScope.ual, ctx),
      observeConfirmedCatalog: input => afterConfirmedGraphScopedVmPublishV1(this, input),
      onPostConfirmationStep: opts?.onPostConfirmationStep,
    });

    return { ...finalized, assertionUri, seal };
  }
}
