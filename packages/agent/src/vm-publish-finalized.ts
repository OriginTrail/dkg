import { afterConfirmedGraphScopedVmPublishV1 } from './internal/confirmed-publish-tail.js';
import { notFullShareError } from './vm-publish-workflow-helpers.js';
import type { DKGAgent } from './dkg-agent.js';
import { executeSealedKnowledgeAssetVmUpdate, validateVmPublishDeployment } from './vm-publish-workflow.js';
import { clearSharedCopyAfterConfirmedUpdate } from './queued-publish-finalization.js';
import { planKnowledgeAssetVmPublication, type FinalizedAssertionVmPublishOptions } from './internal/knowledge-asset-vm-publish-request.js';
import { assertConfirmedCatalogSealAdmissionV1 } from './internal/confirmed-catalog-obligation.js';
import { forgetUnconfirmedPublishes, isPublishOpen, onePublishAtATime, publishKeepingTransactions, settleBeforeReplacing, settleEarlierPublish, watchTransactions } from './late-publish-record.js';
import { storeAdmissionRetrier } from './store-admission-retry.js';
import { contextGraphMetaUri, assertionLifecycleUri, contextGraphAssertionUri, createOperationContext, buildAssertionPublishReceiptQuads, parseAssertionSealQuads, type AssertionSeal, GRAPH_KA_CONTENT_SCOPE_VERSION, LegacyKnowledgeAssetReadOnlyError, createGraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import { GraphManager, PrivateContentStore, type SharedMemoryGraphScope } from '@origintrail-official/dkg-storage';
import { refuseBesideQueuedTransaction, validateSealedKnowledgeAssetPayload, resolveKnowledgeAssetWorkspaceHead, assertionLifecycleWriteLockKey, withKeyedLocks, type PublishResult, KA_ID_PRED, VM_CURRENT_ASSERTION_PRED } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { DKGAgentBase } from './dkg-agent-base.js';
import { finishConfirmedPublish, recordPublishElsewhere } from './finish-confirmed-publish.js';
import { findOwnAsset, type ConfirmedVersionRef, type OwnAsset } from './sync/own-asset-records.js';
import { clearSharesOfGraph } from './internal/clear-shares-beside-publish.js';
import { leaveToOwnPublish, whileOwnPublishRuns } from './internal/left-to-own-publish.js';
import { lookBesideOtherWork } from './internal/published-elsewhere-queue.js';
import { afterSharesBeingWritten, isAnyPublishOpen, waitForOpenPublish, type NewContent } from './internal/open-publish-wait.js';
import { stampPublishedVersion } from './named-ka-vm-lifecycle.js';
import { keepCatalogShareAuthorSeal } from './catalog-share-author-seal.js';

type FinalizedVmPublishResult = PublishResult & { assertionUri: string; seal: AssertionSeal; sharedMemoryClearError?: string };

export class FinalizedVmPublishMethods extends DKGAgentBase {
  /** Mark an asset, by default one of the default agent, as published when the chain confirmed it and only that step is missing. */
  async finishConfirmedPublish(this: DKGAgent, contextGraphId: string, name: string, owner?: { agentAddress: string; subGraphName?: string }): Promise<boolean> {
    return finishConfirmedPublish(
      { ...this.confirmedPublishHost(), forgetTransactions: (kaUal, merkleRoot) => forgetUnconfirmedPublishes(this, kaUal, merkleRoot) },
      { contextGraphId, name, agentAddress: owner?.agentAddress ?? this.defaultAgentAddress ?? this.peerId, subGraphName: owner?.subGraphName },
    );
  }

  private confirmedPublishHost(this: DKGAgent) {
    return { store: this.store, writeLocks: this.writeLocks, stampPublishedLifecycle: this.publishedNamedKaVmLifecycleWriter };
  }

  /** Whether a publish of the asset runs on this node, or has sent a transaction whose result is not known. */
  isAnyPublishOpen(this: DKGAgent, contextGraphId: string, kaUal: string): Promise<boolean> {
    return isAnyPublishOpen(this, contextGraphId, kaUal).catch((error: unknown) => {
      // Whoever asks takes that for "yes": a store that never answers would hold back every later share, and nothing would say why.
      this.log.warn(createOperationContext('share'), `Cannot read whether a publish of ${kaUal} is open, so its later shares wait: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    });
  }

  /**
   * Bring this node's record of an own asset up to date with what another node has published. What this node publishes
   * right now is looked at again after that, and what fails now, or `signal` ends, is done with the next sync: then this
   * returns `false`. Never throws.
   */
  private async recordPublishElsewhere(this: DKGAgent, asset: OwnAsset, signal: AbortSignal): Promise<boolean> {
    return recordPublishElsewhere({
      ...this.confirmedPublishHost(), publisher: this.publisher, chain: this.chain, ownAuthors: () => this.ownAuthors(),
      isPublishOpen: (kaUal, whenRunning, chainSays) => isPublishOpen(this, kaUal, whenRunning, chainSays),
      watchTransactions: kaUal => watchTransactions(this, kaUal),
      leaveToPublish: runsUnder => leaveToOwnPublish(this, runsUnder, asset), signal,
    }, asset).catch((error: unknown) => {
      if (!signal.aborted) this.warnNotRecorded(asset.name, error);
      return false;
    });
  }

  /**
   * The same for assets that others may have published, without keeping the caller waiting for the chain: a few at a time
   * in the whole node. What has not begun when the node stops, or still waits for the chain, is left to the next sync.
   */
  recordPublishesElsewhere(this: DKGAgent, assets: readonly OwnAsset[]): void {
    const { signal } = this.workLifetime;
    for (const asset of assets) {
      lookBesideOtherWork(this, assertionLifecycleWriteLockKey(asset.contextGraphId, asset.name, asset.agentAddress, asset.subGraphName),
        async () => { if (!signal.aborted) await this.recordPublishElsewhere(asset, signal); });
    }
  }

  /**
   * A version is confirmed in this node's store, and its shared copy cleared away. A sync says so each time for what the
   * node holds, so that a record that could not be written is written then. Does not keep the caller waiting: it can hold
   * locks of the asset.
   */
  onVersionConfirmed(this: DKGAgent, version: ConfirmedVersionRef): void {
    this.workLifetime.track(this.findConfirmed(version).then(found => { if (found?.asset) this.recordPublishesElsewhere([found.asset]); }));
  }

  /**
   * Record the version of an own asset that is confirmed in this node's store, if there is one, for a caller that needs
   * the result: it does not queue behind what the syncs bring. Asks the chain until the node stops. Never throws.
   * Returns `false` when something failed or was stopped, or is left to a publish that runs, so that it is worth another try.
   */
  async recordVersionConfirmed(this: DKGAgent, version: ConfirmedVersionRef): Promise<boolean> {
    const { signal } = this.workLifetime;
    const found = await this.findConfirmed(version);
    return found?.asset ? this.recordPublishElsewhere(found.asset, signal) : found !== undefined;
  }

  /** `undefined` when the store gives no answer. */
  private async findConfirmed(this: DKGAgent, version: ConfirmedVersionRef): Promise<{ readonly asset?: OwnAsset } | undefined> {
    try {
      return { asset: await findOwnAsset(this.store, version, () => this.ownAuthors()) };
    } catch (error) {
      this.warnNotRecorded(version.ual, error);
      return undefined;
    }
  }

  private warnNotRecorded(this: DKGAgent, asset: string, error: unknown): void {
    this.log.warn(createOperationContext('sync'), `"${asset}" is not recorded as published yet: ${error instanceof Error ? error.message : String(error)}`);
  }

  /**
   * Call this before replacing the content of an asset: a publish whose wait ended can still be mined. Returns whether
   * such a publish is recorded now, and throws while that is open.
   */
  async settleOpenPublish(this: DKGAgent, kaUal: string): Promise<boolean> {
    return settleBeforeReplacing(this, kaUal);
  }

  /**
   * Call this before writing content that is finalized in the same request: waits for the result of an open publish of
   * the asset, and throws `KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS` when that takes too long.
   */
  async waitForOpenPublish(this: DKGAgent, content: NewContent): Promise<void> {
    return waitForOpenPublish(this, content);
  }

  async publishFromFinalizedAssertion(this: DKGAgent,
    contextGraphId: string,
    name: string,
    opts?: FinalizedAssertionVmPublishOptions,
  ): Promise<FinalizedVmPublishResult> {
    const catalogObligationRequired = this.admitConfirmedCatalogPublicationV1({ contextGraphId, assertionCoordinate: name, subGraphName: opts?.subGraphName });
    // A catalog share leaves its author's seal in the graph's catalog metadata: from here on it is in `_meta`.
    const agentAddress = await keepCatalogShareAuthorSeal(this.catalogShareSealHost(), { contextGraphId, name, subGraphName: opts?.subGraphName },
      await this.resolveFinalizedAssertionPublishAuthor(contextGraphId, name, opts));
    const lifecycleKey = assertionLifecycleWriteLockKey(contextGraphId, name, agentAddress, opts?.subGraphName);
    return whileOwnPublishRuns(this, lifecycleKey,
      () => onePublishAtATime<FinalizedVmPublishResult>(this, { contextGraphId, subGraphName: opts?.subGraphName }, opts, (claim) =>
        FinalizedVmPublishMethods.prototype.publishFinalizedAssertionAs.call(this, claim, agentAddress, catalogObligationRequired, contextGraphId, name, opts)));
  }

  protected async publishFinalizedAssertionAs(this: DKGAgent,
    claim: (seal: AssertionSeal) => Promise<FinalizedVmPublishResult> | undefined,
    agentAddress: string,
    catalogObligationRequired: boolean,
    contextGraphId: string,
    name: string,
    opts?: FinalizedAssertionVmPublishOptions,
  ): Promise<FinalizedVmPublishResult> {
    const publisher = opts?.publisherOverride ?? this.publisher;
    const assertionUri = contextGraphAssertionUri(
      contextGraphId,
      agentAddress,
      name,
      opts?.subGraphName,
    );
    const metaGraph = contextGraphMetaUri(contextGraphId);
    const clearRemainingShares = async (kaUal: string): Promise<{ sharedMemoryClearError?: string }> => {
      const ctx = opts?.operationCtx ?? createOperationContext('publishFromSWM');
      try {
        return await clearSharesOfGraph(this, publisher, { contextGraphId, subGraphName: opts?.subGraphName }, kaUal, ctx);
      } catch (err) {
        const sharedMemoryClearError = err instanceof Error ? err.message : String(err);
        const lifecycle = assertionLifecycleUri(contextGraphId, agentAddress, name, opts?.subGraphName);
        this.log.warn(ctx, `Failed to clear remaining SWM after confirmed publish of <${lifecycle}>: ${sharedMemoryClearError}`);
        return { sharedMemoryClearError };
      }
    };

    // 1. Read the seal from _meta.
    const metaResult = await this.store.query(
      `CONSTRUCT { <${assertionUri}> ?p ?o } WHERE { GRAPH <${metaGraph}> { <${assertionUri}> ?p ?o } }`,
      { source: 'agent.vmPublish.seal' },
    );
    const metaQuads = metaResult.type === 'quads' ? metaResult.quads : [];
    const seal = parseAssertionSealQuads(metaQuads, assertionUri);
    if (!seal) {
      throw new Error(
        `publishFromFinalizedAssertion: assertion <${assertionUri}> is not finalized. ` +
          `Call /api/knowledge-assets/${name}/wm/finalize before publishing.`,
      );
    }
    if (seal.contentScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION) {
      throw new LegacyKnowledgeAssetReadOnlyError();
    }
    assertConfirmedCatalogSealAdmissionV1(catalogObligationRequired, seal);
    if (
      seal.kaUal === undefined
      || seal.assertionVersion === undefined
      || seal.publicTripleCount === undefined
    ) {
      throw new Error(`Graph-scoped assertion seal for <${assertionUri}> is incomplete`);
    }
    const graphScope = createGraphKnowledgeAssetScope(
      seal.kaUal,
      seal.assertionVersion,
    );

    const running = await claim(seal);
    if (running) {
      return {
        ...running,
        // That is the answer to the other request.
        sharedMemoryClearError: undefined,
        ...(running.status === 'confirmed' && opts?.clearSharedMemoryAfter === true ? await clearRemainingShares(seal.kaUal) : {}),
      };
    }

    await afterSharesBeingWritten(this, { contextGraphId, subGraphName: opts?.subGraphName, kaUal: seal.kaUal });

    // #2976 — an earlier transaction for this version may have been mined after its publish stopped
    // waiting. Before the marker gate, because recording that publish uses up the share.
    const earlier = await settleEarlierPublish(this, seal.kaUal, seal.assertionVersion, seal.merkleRoot);
    if (earlier) {
      return {
        kaId: earlier.batchId, ual: graphScope.ual, merkleRoot: seal.merkleRoot, kaManifest: [],
        status: 'confirmed', onChainResult: earlier, assertionUri, seal,
        ...(opts?.clearSharedMemoryAfter === true ? await clearRemainingShares(seal.kaUal) : {}),
      };
    }

    await refuseBesideQueuedTransaction(this.store,
      { contextGraphId, name, agentAddress, subGraphName: opts?.subGraphName }, seal.assertionVersion);

    // #1116 (round 9, reviewer 🔴 #1/#2) — MARKER GATE. A valid seal is no longer
    // SUFFICIENT to publish: it must be backed by a LIVE complete full share
    // resident in SWM (the swmShareComplete marker). This closes the whole
    // seal-staleness class at the consumer: a stale full seal that survived a
    // subset re-share (subset never re-seals) or an already-consumed share
    // (confirmed publish drains SWM + clears the marker, round 9 step 3) would
    // otherwise be publishable via the merkle-still-matches path under the KA
    // name. Placed AFTER the seal-read (so a genuinely-unfinalized asset still
    // throws "is not finalized" — preserving that precondition) and BEFORE the
    // create-vs-update routing + SWM gather, so it covers BOTH the MINT and UPDATE
    // paths. A legitimate full-share publish has the marker (assertionPromote set
    // it on the full share); an UPDATE re-publish re-sets it via the required
    // re-promote (a confirmed publish drained SWM, so a re-publish MUST re-share).
    if (!(await publisher.hasSwmShareComplete(contextGraphId, name, agentAddress, opts?.subGraphName))) {
      throw notFullShareError(contextGraphId, name);
    }

    // 2. Cross-check chain target — refuse to publish a sig signed
    //    against a different deployment than this daemon currently
    //    points at. This is the cross-deployment safety the EIP-712
    //    domain is buying us; surface as an early 4xx-equivalent
    //    rather than a tx revert. After the marker gate, because
    //    replacing the seal starts from the shared copy.
    await validateVmPublishDeployment(this.chain, seal, 'publishFromFinalizedAssertion');

    // Current graph-scoped shares retain the operation identity needed to
    // fence an exact late SWM replay. Older finalized fixtures and migrated
    // stores may not have a workspace head, so confirmation remains valid
    // without installing an over-broad tombstone for those records.
    const rfc64WorkspaceHead = await resolveKnowledgeAssetWorkspaceHead({
      store: this.store,
      graphManager: new GraphManager(this.store),
      contextGraphId,
      kaUal: graphScope.ual,
      subGraphName: opts?.subGraphName,
    });
    // Merge note (PR #1107 ← main): #1097's "auto-promote a sealed-but-unstaged
    // assertion before publish" was dropped here. main reworked the memory
    // model so that publishing a finalized-but-unshared assertion is an
    // explicit caller precondition — `publishFromFinalizedAssertion` surfaces
    // the actionable "No quads in shared memory" error and the vm/publish route
    // maps it to a clean 409 VM_PUBLISH_PRECONDITION (see
    // packages/cli/test/knowledge-assets-route.test.ts). Auto-promoting here
    // defeats that precondition (it stages the data, so the publish proceeds
    // instead of returning 409), so main's explicit share→publish contract
    // supersedes the PR's auto-promote approach to the same issue.

    // ── OT-RFC-43 A2 (decision 3) — CREATE-VS-UPDATE ROUTING ──
    //
    // BEFORE minting, read the per-layer VM pointer + the stamped kaId off the
    // LIFECYCLE URN. If dkg:vmCurrentAssertion is SET this name has already
    // been confirmed on-chain → this is an UPDATE (publish the SAME name
    // twice), so call the update path with the existing kaId instead of a
    // fresh mint. Otherwise → MINT, reusing the finalize-stamped kaId.
    //
    // This is the LOCAL named-lifecycle path only; the gossip-receiver
    // "Complexity C" path (resolveUalByBatchId / update-handler.ts) is
    // untouched.
    const lifecycleUri = assertionLifecycleUri(contextGraphId, agentAddress, name, opts?.subGraphName);
    const pointerRes = await this.store.query(
      `SELECT ?vm ?kaNum WHERE { GRAPH <${metaGraph}> {
        OPTIONAL { <${lifecycleUri}> <${VM_CURRENT_ASSERTION_PRED}> ?vm }
        OPTIONAL { <${lifecycleUri}> <${KA_ID_PRED}> ?kaNum }
      } } LIMIT 1`,
      { source: 'agent.vmPublish.lifecyclePointer' },
    );
    const stripLit = (v?: string) => v?.replace(/^"/, '').replace(/"(\^\^<[^>]+>)?$/, '');
    const pointerRow = pointerRes.type === 'bindings' ? pointerRes.bindings[0] : undefined;
    const vmCurrent = stripLit(pointerRow?.['vm']);
    const operationPlan = planKnowledgeAssetVmPublication({
      vmCurrentAssertion: vmCurrent,
      pricingPolicy: opts?.pricingPolicy,
    });
    const stampedNumberStr = stripLit(pointerRow?.['kaNum']);

    if (graphScope.agentAddress.toLowerCase() !== seal.authorAddress.toLowerCase()) {
      throw new Error(
        `Graph-scoped seal author ${seal.authorAddress} does not match UAL author ${graphScope.agentAddress}`,
      );
    }
    const packedKaId =
      (BigInt(graphScope.agentAddress) << 96n)
      | BigInt(graphScope.kaNumber);
    if (
      stampedNumberStr !== undefined
      && stampedNumberStr !== ''
      && BigInt(stampedNumberStr) !== BigInt(graphScope.kaNumber)
    ) {
      throw new Error(
        `Lifecycle kaId number ${stampedNumberStr} does not match graph-scoped UAL number ${graphScope.kaNumber}`,
      );
    }
    const newMerkleHexBare = ethers.hexlify(seal.merkleRoot).slice(2);
    const recoveredReservedKaId = seal.reservedKaId ?? packedKaId;
    if (recoveredReservedKaId !== packedKaId) {
      throw new Error(
        `Graph-scoped seal reservedKaId ${recoveredReservedKaId} does not match UAL-derived kaId ${packedKaId}`,
      );
    }
    const sharedMemoryScope: SharedMemoryGraphScope = {
      kind: 'named-lifecycle',
      identity: {
        agentAddress: graphScope.agentAddress,
        kaNumber: BigInt(graphScope.kaNumber),
      },
    };
    const scopedSwmQuads = await this._loadSelectedSWMQuads(
      contextGraphId,
      'all',
      opts?.subGraphName,
      sharedMemoryScope,
    );
    const privateStore = new PrivateContentStore(this.store, new GraphManager(this.store));
    const scopedPrivateQuads = await privateStore.getKnowledgeAssetPrivateTriples(
      contextGraphId,
      graphScope,
      opts?.subGraphName,
    );
    if (scopedSwmQuads.length === 0 && scopedPrivateQuads.length === 0) {
      throw new Error(
        `No quads in shared memory for context graph ${contextGraphId} matching graph-scoped ` +
          `KA ${graphScope.ual} (neither public nor private content is present)`,
      );
    }
    const {
      normalizedPublicQuads: canonicalSwmQuads,
      normalizedPrivateQuads: canonicalPrivateQuads,
      privateMerkleRoot,
    } = await validateSealedKnowledgeAssetPayload(seal, scopedSwmQuads, scopedPrivateQuads, {
      countMismatch: (part, publicCount, privateCount) => part === 'public'
        ? new Error(`Graph-scoped SWM triple count mismatch for ${graphScope.ual}: ` +
            `seal=${seal.publicTripleCount}, store=${publicCount}`)
        : new Error(`Graph-scoped private triple count mismatch for ${graphScope.ual}: ` +
            `seal=${seal.privateTripleCount}, store=${privateCount}`),
      privateRootMismatch: root => new Error(
        `Graph-scoped private Merkle root mismatch for ${graphScope.ual}: ` +
          `seal=${seal.privateMerkleRoot ? ethers.hexlify(seal.privateMerkleRoot) : '(none)'}, ` +
          `store=${root ? ethers.hexlify(root) : '(none)'}`,
      ),
      rootMismatch: root => new Error(
        `Graph-scoped SWM Merkle root mismatch for ${graphScope.ual}: ` +
          `seal=${ethers.hexlify(seal.merkleRoot)}, store=${ethers.hexlify(root)}`,
      ),
    });

    let result: PublishResult;
    if (operationPlan.kind === 'update') {
    result = await publishKeepingTransactions(this, { contextGraphId, name, kaUal: seal.kaUal, assertionVersion: seal.assertionVersion, merkleRoot: seal.merkleRoot, isUpdate: true, opts },
      (onPhase) => executeSealedKnowledgeAssetVmUpdate({
        host: this, publisher, seal, packedKaId, contextGraphId,
        publicQuads: canonicalSwmQuads, privateQuads: canonicalPrivateQuads,
        privateRoot: privateMerkleRoot, scope: graphScope,
        updateOptions: { operationCtx: opts?.operationCtx, onPhase, subGraphName: opts?.subGraphName },
      }));

      if (result.status === 'confirmed') {
        const ctx = opts?.operationCtx ?? createOperationContext('publishFromSWM');
        await clearSharedCopyAfterConfirmedUpdate(this, publisher, this.log, ctx, {
          contextGraphId, subGraphName: opts?.subGraphName, sharedMemoryScope,
          kaUal: graphScope.ual, assertionVersion: graphScope.assertionVersion, label: lifecycleUri,
          confirmed: { publicQuads: canonicalSwmQuads, privateMerkleRoot },
        });
      }

    } else {
        result = await publishKeepingTransactions(this, { contextGraphId, name, kaUal: seal.kaUal, assertionVersion: seal.assertionVersion, merkleRoot: seal.merkleRoot, isUpdate: false, opts },
        (onPhase) => this.publishFromSharedMemory(
        contextGraphId,
        'all',
        {
          operationCtx: opts?.operationCtx,
          onPhase,
          subGraphName: opts?.subGraphName,
          publisherNodeIdentityIdOverride: opts?.publisherNodeIdentityIdOverride,
          publishEpochs: opts?.publishEpochs,
          pricingPolicy: operationPlan.pricingPolicy,
          reservedKaId: recoveredReservedKaId,
          sharedMemoryScope,
          contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
          kaUal: graphScope.ual,
          assertionVersion: graphScope.assertionVersion,
          publicTripleCount: seal.publicTripleCount,
          ...(privateMerkleRoot ? { privateMerkleRoot } : {}),
          privateTripleCount: seal.privateTripleCount,
          // Wired through to the inner publisher.publish() via
          // publishFromSharedMemory's `precomputedAttestation` option.
          // Skips the publisher's signing entirely.
          precomputedAttestation: {
            expectedMerkleRoot: seal.merkleRoot,
            authorAddress: seal.authorAddress,
            signature: { r: seal.authorAttestationR, vs: seal.authorAttestationVS },
            schemeVersion: seal.authorSchemeVersion,
            // §F2 — the exact packed id the seal's signature committed to. The
            // throw above guarantees this is defined whenever the publish is
            // going on-chain; the `?? 0n` only survives for mock/no-chain runs
            // where it is never submitted.
            reservedKaId: recoveredReservedKaId ?? 0n,
          },
          publisherOverride: publisher,
        },
      ));

      // On confirmed mint, stamp VM pointer + publish receipt on _meta.
      if (result.status === 'confirmed' && result.onChainResult) {
        try {
          const receiptQuads = buildAssertionPublishReceiptQuads({
            assertionUri,
            metaGraph,
            txHash: result.onChainResult.txHash ?? '',
            blockNumber: BigInt(result.onChainResult.blockNumber ?? 0),
            kaId: result.onChainResult.batchId ?? 0n,
          });
          await this.store.insert(receiptQuads);
        } catch (err) {
          this.log.warn(
            opts?.operationCtx ?? createOperationContext('publishFromSWM'),
            `Failed to write publish receipt for <${assertionUri}>: ` +
              (err instanceof Error ? err.message : String(err)),
          );
        }
      }
    }

    // OT-RFC-43 A2 (decision 2) — stamp the VM pointer on the lifecycle URN
    // together with update lineage and WM convergence.
    if (result.status === 'confirmed' || result.status === 'tentative') {
      // Nothing puts this record right later, so try again while the store is only busy. Whoever wants to
      // change the asset waits: a late write would remove the pointer of a version sealed meanwhile.
      const admitStamp = storeAdmissionRetrier(`VM publish of <${lifecycleUri}>`,
        (line) => this.log.info(opts?.operationCtx ?? createOperationContext('publishFromSWM'), line));
      try {
        const lifecycleKey = assertionLifecycleWriteLockKey(contextGraphId, name, agentAddress, opts?.subGraphName);
        await withKeyedLocks(this.writeLocks, [lifecycleKey], () => admitStamp(() => stampPublishedVersion(this.store, this.publishedNamedKaVmLifecycleWriter, {
          contextGraphId, agentAddress, name, subGraphName: opts?.subGraphName,
          publishedUal: result.ual || undefined, merkleRoot: newMerkleHexBare,
          priorAssertion: operationPlan.kind === 'update' ? operationPlan.vmCurrentAssertion : undefined,
          // Tentative results do not yet own a durable VM graph.
          packedKaId: result.status === 'confirmed' && result.onChainResult ? packedKaId : undefined,
        })));
        // A failed stamp keeps the transaction, so the next timer turn records the asset.
        if (result.status === 'confirmed') await forgetUnconfirmedPublishes(this, seal.kaUal, newMerkleHexBare);
      } catch (err) {
        this.log.warn(
          opts?.operationCtx ?? createOperationContext('publishFromSWM'),
          `Failed to stamp VM lifecycle marker for <${lifecycleUri}>: ` +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }

    // #1116 (round 9, reviewer 🔴 #2) — a CONFIRMED publish CONSUMES the SWM full
    // share: the mint path (publishFromSharedMemory) and the update path both
    // DRAIN the published roots from SWM after on-chain confirmation. The
    // swmShareComplete marker asserts "a complete full share is resident in SWM",
    // which no longer holds once SWM is drained. Clear it (best-effort, after the
    // chain commit) so a post-publish finalize(layer:"swm") can't pass the gate
    // against an empty SWM, and the next publish requires a fresh full share (which
    // re-sets the marker via assertionPromote). Covers BOTH MINT and UPDATE.
    if (result.status === 'confirmed') {
      try {
        await publisher.clearSwmShareComplete(contextGraphId, name, agentAddress, opts?.subGraphName);
      } catch (err) {
        this.log.warn(
          opts?.operationCtx ?? createOperationContext('publishFromSWM'),
          `Failed to clear swmShareComplete after confirmed publish of <${lifecycleUri}>: ` +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }

    await afterConfirmedGraphScopedVmPublishV1(this, {
      status: result.status,
      confirmedTransaction: result.onChainResult,
      contextGraphId, catalogObligationRequired,
      subGraphName: opts?.subGraphName,
      assertionCoordinate: name,
      shareOperationId: rfc64WorkspaceHead?.shareOperationId,
      seal,
      assertionUri,
      ctx: opts?.operationCtx ?? createOperationContext('publishFromSWM'),
      publicationLabel: 'publish',
    });

    // Exact scope owns published-root cleanup. A caller's explicit request to
    // clear every remaining share is a separate family-wide destructive action
    // that runs only after a confirmed publish/update. If it fails, the publish
    // stays confirmed and the result tells the caller.
    const clearFailure = result.status === 'confirmed' && opts?.clearSharedMemoryAfter === true
      ? await clearRemainingShares(seal.kaUal) : {};

    return { ...result, assertionUri, seal, ...clearFailure };
  }
}
