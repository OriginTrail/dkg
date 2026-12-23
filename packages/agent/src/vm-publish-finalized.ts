import { INTERNAL_QUEUED_UPDATE_OPERATION, INTERNAL_MINT_ACK_HEAD } from './internal/vm-update-markers.js';
import { rememberQueuedPredecessor } from './internal/staged-update-retirement.js';
import { afterConfirmedGraphScopedVmPublishV1 } from './internal/confirmed-publish-tail.js';
import { PUBLISH_NOT_FULL_SHARE_CODE } from '@origintrail-official/dkg-core';
import type { DKGAgent } from './dkg-agent.js';
import { executeSealedKnowledgeAssetVmUpdate, validateVmPublishDeployment } from './vm-publish-workflow.js';
import { retireLegacySwmAfterConfirmedLocalPublish } from './queued-publish-finalization.js';
import { readVmLifecyclePointers, resolveVmPredecessor, planKnowledgeAssetVmPublication, type FinalizedAssertionVmPublishOptions } from './internal/knowledge-asset-vm-publish-request.js';
import { assertConfirmedCatalogSealAdmissionV1 } from './internal/confirmed-catalog-obligation.js';
import { contextGraphMetaUri, assertionLifecycleUri, contextGraphAssertionUri, createOperationContext, buildAssertionPublishReceiptQuads, parseAssertionSealQuads, type AssertionSeal, GRAPH_KA_CONTENT_SCOPE_VERSION, LegacyKnowledgeAssetReadOnlyError, createGraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import { GraphManager, PrivateContentStore, type SharedMemoryGraphScope } from '@origintrail-official/dkg-storage';
import { validateSealedKnowledgeAssetPayload, resolveKnowledgeAssetWorkspaceHead, type PublishResult } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { DKGAgentBase } from './dkg-agent-base.js';

export class FinalizedVmPublishMethods extends DKGAgentBase {
  async publishFromFinalizedAssertion(this: DKGAgent,
    contextGraphId: string,
    name: string,
    opts?: FinalizedAssertionVmPublishOptions,
  ): Promise<PublishResult & { assertionUri: string; seal: AssertionSeal }> {
    const catalogObligationRequired = this.admitConfirmedCatalogPublicationV1({ contextGraphId, assertionCoordinate: name, subGraphName: opts?.subGraphName });
    const agentAddress = await this.resolveFinalizedAssertionPublishAuthor(contextGraphId, name, opts);
    const publisher = opts?.publisherOverride ?? this.publisher;
    const assertionUri = contextGraphAssertionUri(
      contextGraphId,
      agentAddress,
      name,
      opts?.subGraphName,
    );
    const metaGraph = contextGraphMetaUri(contextGraphId);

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

    // 2. Cross-check chain target — refuse to publish a sig signed
    //    against a different deployment than this daemon currently
    //    points at. This is the cross-deployment safety the EIP-712
    //    domain is buying us; surface as an early 4xx-equivalent
    //    rather than a tx revert.
    await validateVmPublishDeployment(this.chain, seal, 'publishFromFinalizedAssertion');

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
      throw Object.assign(
        new Error(
          `Cannot publish "${name}" in context graph "${contextGraphId}": it is not a complete full share ` +
            `resident in Shared Memory (a subset/partial share, an explicitly-unsealed share, or an ` +
            `already-consumed/published share). Seal and share the full asset (entities:"all") before publishing.`,
        ),
        { code: PUBLISH_NOT_FULL_SHARE_CODE },
      );
    }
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
    const pointers = await readVmLifecyclePointers(this.store, metaGraph, lifecycleUri, 'agent.vmPublish.lifecyclePointer');
    const vmCurrent = await resolveVmPredecessor(this.store, contextGraphId, graphScope,
      pointers.vm, { reservedUal: pointers.reservedUal, subGraphName: opts?.subGraphName });
    const operationPlan = planKnowledgeAssetVmPublication({
      vmCurrentAssertion: vmCurrent,
      pricingPolicy: opts?.pricingPolicy,
    });
    const stampedNumberStr = pointers.kaNumber;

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

    // Draining SWM removes the evidence that two operation IDs describe the
    // same share. Pin the lifecycle claim before either mint or update can drain it.
    let admittedShare: Parameters<typeof publisher.stampQueuedPublication>[0] | undefined;
    if (rfc64WorkspaceHead?.shareOperationId) {
      if (String(rfc64WorkspaceHead.assertionVersion) !== String(graphScope.assertionVersion))
        throw Object.assign(new Error('The staged share version changed before synchronous publication'), { code: 'PUBLISH_INTENT_STALE' });
      const target = { contextGraphId, agentAddress, name, subGraphName: opts?.subGraphName,
        graphScope, shareOperationId: rfc64WorkspaceHead.shareOperationId };
      await publisher.withCurrentPublishedShare(target, async alias => {
        admittedShare = alias ? { ...target, shareOperationId: alias } : target;
      });
      if (!admittedShare) throw Object.assign(new Error('The staged share changed before synchronous publication'), { code: 'PUBLISH_INTENT_STALE' });
    }

    let result: PublishResult;
    if (operationPlan.kind === 'update') {
    result = await executeSealedKnowledgeAssetVmUpdate({
      host: this, publisher, seal, packedKaId, contextGraphId,
      publicQuads: canonicalSwmQuads, privateQuads: canonicalPrivateQuads,
      privateRoot: privateMerkleRoot, scope: graphScope,
      updateOptions: {
        operationCtx: opts?.operationCtx, onPhase: opts?.onPhase, subGraphName: opts?.subGraphName,
        // Use the same immutable snapshot on every attempt. Re-staging with a
        // fresh operation ID would orphan the named claim on a pre-submit error.
        ...(rfc64WorkspaceHead ? {
          [INTERNAL_QUEUED_UPDATE_OPERATION]: {
            shareOperationId: rfc64WorkspaceHead.shareOperationId,
            publisherPeerId: rfc64WorkspaceHead.publisherPeerId,
            workspaceAccess: rfc64WorkspaceHead.access,
          },
        } : {}),
      },
    });

      // #1099: the update primitive (`publisher.update`) has no SWM-drain of
      // its own — only the mint path's `publishFromSharedMemory` cleans SWM
      // after chain confirmation. Without this, every edit-loop update left
      // the re-shared SWM copy in place forever (locally AND on every replica
      // that mirrored the share), so SWM and VM permanently disagreed.
      if (result.status === 'confirmed') {
        try {
          await publisher.clearPublishedKnowledgeAssetSwm(
            contextGraphId,
            sharedMemoryScope,
            opts?.subGraphName,
            opts?.operationCtx ?? createOperationContext('publishFromSWM'),
            graphScope.ual,
            graphScope.assertionVersion,
          );
          await retireLegacySwmAfterConfirmedLocalPublish(this, this.log,
            contextGraphId,
            graphScope.ual,
            graphScope.assertionVersion,
            opts?.subGraphName,
            opts?.operationCtx ?? createOperationContext('publishFromSWM'),
          );
        } catch (err) {
          this.log.warn(
            opts?.operationCtx ?? createOperationContext('publishFromSWM'),
            `Failed to clear SWM after confirmed update of <${lifecycleUri}>: ` +
              (err instanceof Error ? err.message : String(err)),
          );
        }
      }

    } else {
        result = await this.publishFromSharedMemory(
        contextGraphId,
        'all',
        {
          operationCtx: opts?.operationCtx,
          onPhase: opts?.onPhase,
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
          ...(rfc64WorkspaceHead ? {
            [INTERNAL_MINT_ACK_HEAD]: {
              shareOperationId: rfc64WorkspaceHead.shareOperationId,
              publisherPeerId: rfc64WorkspaceHead.publisherPeerId,
              kaUal: graphScope.ual,
              assertionVersion: String(graphScope.assertionVersion),
              expectedAccessKind: rfc64WorkspaceHead.access.kind,
              accessPolicy: rfc64WorkspaceHead.access.accessPolicy,
              allowedPeers: [...rfc64WorkspaceHead.access.allowedPeers],
            },
          } : {}),
          publisherOverride: publisher,
        },
      );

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

    // A delayed gossip tail can leave an older explicit SWM root in place.
    // Confirm the exact version under the same lifecycle and VM locks as queued stamps.
    const confirmedShare = result.status === 'confirmed' ? admittedShare : undefined;
    // Confirmation consumes the admitted share even if the next metadata read
    // fails. The independent clear rechecks operation ownership under lock.
    let clearConfirmedMarker = !!confirmedShare;
    if (result.status === 'confirmed' || result.status === 'tentative') {
      try {
        const stamp = {
          contextGraphId, agentAddress, name, subGraphName: opts?.subGraphName,
          publishedUal: result.ual || undefined, merkleRoot: newMerkleHexBare,
          priorAssertion: operationPlan.kind === 'update' ? operationPlan.vmCurrentAssertion : undefined,
          packedKaId: result.status === 'confirmed' && result.onChainResult ? packedKaId : undefined,
        };
        if (confirmedShare) {
          await publisher.stampQueuedPublication(confirmedShare, newMerkleHexBare, stamp.priorAssertion,
            async (preserveDraft, newerRoot, inheritedRoots, retirement) => {
              // Transfer ownership before any fallible retirement work.
              if (retirement === 'retire' || retirement === 'defer') clearConfirmedMarker = false;
              if (retirement === 'defer') {
                await rememberQueuedPredecessor(this.store, {
                  target: confirmedShare, root: newMerkleHexBare, prior: stamp.priorAssertion, publishedUal: result.ual,
                });
              }
              // A successful return authorizes retirement. Always persist the
              // root admitted by the locked version check before returning.
              await this.publishedNamedKaVmLifecycleWriter({
                ...stamp, merkleRoot: newerRoot ?? newMerkleHexBare,
                preserveDraft, inheritedRoots, consumeSwmPointer: !preserveDraft,
                retireOvertakenShare: retirement === 'retire',
              });
            });
        } else await this.publishedNamedKaVmLifecycleWriter(stamp);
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
        if (confirmedShare) {
          if (clearConfirmedMarker) await publisher.clearConfirmedShareMarker(confirmedShare);
        }
        else await publisher.clearSwmShareComplete(contextGraphId, name, agentAddress, opts?.subGraphName);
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
    // that runs only after a confirmed publish/update.
    if (result.status === 'confirmed' && opts?.clearSharedMemoryAfter === true) {
      await publisher.clearRemainingSharedMemory(
        contextGraphId,
        opts?.subGraphName,
        opts?.operationCtx ?? createOperationContext('publishFromSWM'),
      );
    }

    return { ...result, assertionUri, seal };
  }
}
