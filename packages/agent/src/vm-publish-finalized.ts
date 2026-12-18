import { isDeepStrictEqual } from 'node:util';
import { withRootlessUpdateLock, INTERNAL_PINNED_UPDATE, INTERNAL_QUEUED_UPDATE_OPERATION, type PinnedUpdateOwner } from './internal/vm-update-markers.js';
import { afterConfirmedGraphScopedVmPublishV1 } from './internal/confirmed-publish-tail.js';
import { PUBLISH_NOT_FULL_SHARE_CODE } from '@origintrail-official/dkg-core';
import type { DKGAgent } from './dkg-agent.js';
import { executeSealedKnowledgeAssetVmUpdate, validateVmPublishDeployment } from './vm-publish-workflow.js';
import { retireLegacySwmAfterConfirmedLocalPublish } from './queued-publish-finalization.js';
import { decodePublishPin } from '@origintrail-official/dkg-core';
import { planKnowledgeAssetVmPublication, type FinalizedAssertionVmPublishOptions } from './internal/knowledge-asset-vm-publish-request.js';
import { assertConfirmedCatalogSealAdmissionV1 } from './internal/confirmed-catalog-obligation.js';
import { latestShareOperationId, matchesPromotedShare } from './vm-publish-workflow-helpers.js';
import { sealedAttestation, sealedAuthorDigest } from './sealed-author-digest.js';
import { contextGraphMetaUri, assertionLifecycleUri, contextGraphAssertionUri, createOperationContext, buildAssertionPublishReceiptQuads, parseAssertionSealQuads, type AssertionSeal, GRAPH_KA_CONTENT_SCOPE_VERSION, LegacyKnowledgeAssetReadOnlyError, createGraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import { GraphManager, PrivateContentStore, type SharedMemoryGraphScope } from '@origintrail-official/dkg-storage';
import { readSignedFinalizeCandidates, validateSealedKnowledgeAssetPayload, resolveKnowledgeAssetWorkspaceHead, type PublishResult, KA_ID_PRED, VM_CURRENT_ASSERTION_PRED } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { DKGAgentBase } from './dkg-agent-base.js';

export class FinalizedVmPublishMethods extends DKGAgentBase {
  // Take the same KA gate as direct updates before either lifecycle or SWM.
  private withPinnedVmPublishLocks<T>(this: DKGAgent, contextGraphId: string, packedKaId: bigint,
    publisher: DKGAgent['publisher'], name: string, agentAddress: string, subGraphName: string | undefined,
    ual: string, submit: (consume: () => Promise<void>, owner: PinnedUpdateOwner) => Promise<T>): Promise<T> {
    return withRootlessUpdateLock(contextGraphId, packedKaId, undefined, update =>
      publisher.withPinnedAssertionPublish(contextGraphId, name, agentAddress, subGraphName, ual,
        (consume, swm) => submit(consume, { update, swm })));
  }

  async publishFromFinalizedAssertion(this: DKGAgent,
    contextGraphId: string,
    name: string,
    opts?: FinalizedAssertionVmPublishOptions,
  ): Promise<PublishResult & { assertionUri: string; seal: AssertionSeal }> {
    const decoded = decodePublishPin(opts);
    if (decoded === null) {
      throw Object.assign(new Error('Expected a signed author digest and share operation ID'), { code: 'PUBLISH_INTENT_STALE' });
    }
    // Caller-owned options may be changed while author resolution is pending.
    // Read the public fields once, including inherited accessors. Keep conflicting
    // selectors from untyped callers intact for the author resolver to reject.
    if (opts) {
      const { agentAddress, callerAgentAddress, selectedAuthorAgentAddress, subGraphName,
        operationCtx, onPhase, publisherNodeIdentityIdOverride, publishEpochs, pricingPolicy,
        clearSharedMemoryAfter, publisherOverride } = opts;
      opts = { agentAddress, callerAgentAddress, selectedAuthorAgentAddress, subGraphName,
        operationCtx, onPhase, publisherNodeIdentityIdOverride, publishEpochs, pricingPolicy,
        clearSharedMemoryAfter, publisherOverride, ...decoded } as FinalizedAssertionVmPublishOptions;
    }
    const catalogObligationRequired = this.admitConfirmedCatalogPublicationV1({ contextGraphId, assertionCoordinate: name, subGraphName: opts?.subGraphName });
    const metaGraph = contextGraphMetaUri(contextGraphId);

    const readResidentSeal = async (assertionUri: string) => {
      const result = await this.store.query(
        `CONSTRUCT { <${assertionUri}> ?p ?o } WHERE { GRAPH <${metaGraph}> { <${assertionUri}> ?p ?o } }`,
        { source: 'agent.vmPublish.seal' },
      );
      return parseAssertionSealQuads(result.type === 'quads' ? result.quads : [], assertionUri);
    };
    let agentAddress = await this.resolveFinalizedAssertionPublishAuthor(contextGraphId, name, opts);
    // Author selection establishes the wallet. A digest can disambiguate
    // stored spellings of that wallet, never select a different wallet.
    if (decoded && /^0x[0-9a-f]{40}$/i.test(agentAddress)) {
      const lanes = await readSignedFinalizeCandidates(this.store, contextGraphId, agentAddress, name, opts?.subGraphName);
      if (lanes.length === 1 && lanes[0]!.author.toLowerCase() === agentAddress.toLowerCase()) {
        // Use the stored URI spelling. The seal and both pin checks below
        // remain mandatory even for a wallet with just one reservation.
        agentAddress = lanes[0]!.author;
      } else if (lanes.length > 1) {
        const matches: typeof lanes = [];
        for (const lane of lanes) {
          const number = lane.record.number;
          if (number === undefined || lane.phase === 'discarded' || lane.author.toLowerCase() !== agentAddress.toLowerCase()) continue;
          const candidate = contextGraphAssertionUri(contextGraphId, lane.author, name, opts?.subGraphName);
          const active = await readResidentSeal(candidate);
          if (active && sealedAuthorDigest(active, (BigInt(agentAddress) << 96n) | number) === decoded.expectedAuthorDigest) {
            matches.push(lane);
          }
        }
        if (matches.length !== 1 || lanes.filter(lane => lane.record.number === matches[0]!.record.number).length !== 1) {
          throw Object.assign(new Error('Cannot select a unique pinned reservation'), { code: 'PUBLISH_INTENT_STALE' });
        }
        agentAddress = matches[0]!.author;
      }
    }
    const publisher = opts?.publisherOverride ?? this.publisher;
    const assertionUri = contextGraphAssertionUri(
      contextGraphId,
      agentAddress,
      name,
      opts?.subGraphName,
    );
    const readSeal = () => readResidentSeal(assertionUri);
    const seal = await readSeal();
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

    if (graphScope.agentAddress.toLowerCase() !== seal.authorAddress.toLowerCase()) {
      throw new Error(
        `Graph-scoped seal author ${seal.authorAddress} does not match UAL author ${graphScope.agentAddress}`,
      );
    }
    const packedKaId =
      (BigInt(graphScope.agentAddress) << 96n)
      | BigInt(graphScope.kaNumber);
    if (seal.reservedKaId !== undefined && seal.reservedKaId !== packedKaId) {
      throw new Error(
        `Graph-scoped seal reservedKaId ${seal.reservedKaId} does not match UAL-derived kaId ${packedKaId}`,
      );
    }
    if (decoded) {
      if (sealedAuthorDigest(seal, packedKaId) !== decoded.expectedAuthorDigest) {
        throw Object.assign(new Error('Signed author digest changed since finalize. Refusing to publish replacement content.'),
          { code: 'PUBLISH_INTENT_STALE' });
      }
    }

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
    const readHead = () => resolveKnowledgeAssetWorkspaceHead({
      store: this.store,
      graphManager: new GraphManager(this.store),
      contextGraphId,
      kaUal: graphScope.ual,
      subGraphName: opts?.subGraphName,
    });
    const pin = decoded?.expectedShareOperationId;
    const checkPin = async (head: Awaited<ReturnType<typeof readHead>>) => {
      if (pin === undefined) return;
      const history = await this.assertion.history(contextGraphId, name, { agentAddress, subGraphName: opts?.subGraphName });
      if (!history || !matchesPromotedShare(head, graphScope.assertionVersion, latestShareOperationId(history), pin)
        || !head.publisherPeerId) {
        throw Object.assign(new Error('Finalized share changed since preparation. Refusing to publish another operation.'),
          { code: 'PUBLISH_INTENT_STALE' });
      }
      return { shareOperationId: pin, publisherPeerId: head.publisherPeerId, kaUal: graphScope.ual,
        assertionVersion: graphScope.assertionVersion, accessPolicy: head.access.accessPolicy,
        allowedPeers: [...head.access.allowedPeers] };
    };
    const rfc64WorkspaceHead = await readHead();
    await checkPin(rfc64WorkspaceHead);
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

    // A signer can call back into a lifecycle mutation. Obtain its signature
    // outside the pinned locks, then re-read the exact seal and head inside.
    const preparedAttestation = pin !== undefined && operationPlan.kind === 'update'
      ? await this._buildPrecomputedUpdateAttestationForSeal(packedKaId, seal, publisher)
      : undefined;
    const revalidatePin = async (owner?: PinnedUpdateOwner) => {
      // Payload loading can race discard or another promotion. Recheck inside
      // the same store-scoped lane used by lifecycle writers before submitting.
      const pinned = pin !== undefined ? await checkPin(await readHead()) : undefined;
      if (pinned) {
        const active = await readSeal();
        if (!active || !isDeepStrictEqual(active, seal) || sealedAuthorDigest(active, packedKaId) !== decoded?.expectedAuthorDigest) {
          throw Object.assign(new Error('The active seal changed during preparation.'), { code: 'PUBLISH_INTENT_STALE' });
        }
        if (!await publisher.hasSwmShareComplete(contextGraphId, name, agentAddress, opts?.subGraphName)) {
          throw Object.assign(new Error('The full share was retired during preparation.'), { code: 'PUBLISH_INTENT_STALE' });
        }
        if (operationPlan.kind !== 'update') {
          // A remote quorum need not include our own ACK. Verify the exact
          // operation bytes under the writer lock even on an edge mint.
          await publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
            ...pinned, contextGraphId, subGraphName: opts?.subGraphName, pinnedSwmOwner: owner?.swm,
            quads: canonicalSwmQuads, privateTripleCount: canonicalPrivateQuads.length,
            ...(privateMerkleRoot ? { privateMerkleRoot } : {}), reuseExistingOperation: 'verify-only',
          });
        }
      }
      return pinned;
    };
    const submit = async (consume: () => Promise<void>, owner?: PinnedUpdateOwner): Promise<PublishResult> => {
      const pinned = await revalidatePin(owner);
      let result: PublishResult;
      if (operationPlan.kind === 'update') {
        result = await executeSealedKnowledgeAssetVmUpdate({
          host: this, publisher, seal, packedKaId, contextGraphId, preparedAttestation,
          publicQuads: canonicalSwmQuads, privateQuads: canonicalPrivateQuads,
          privateRoot: privateMerkleRoot, scope: graphScope,
          updateOptions: {
            operationCtx: opts?.operationCtx, onPhase: opts?.onPhase, subGraphName: opts?.subGraphName,
            ...(pinned ? {
              [INTERNAL_PINNED_UPDATE]: owner,
              [INTERNAL_QUEUED_UPDATE_OPERATION]: pinned,
              accessPolicy: pinned.accessPolicy, allowedPeers: pinned.allowedPeers,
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
              ...(owner ? [owner.swm] : []),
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
            reservedKaId: packedKaId,
            pinnedAckHead: pinned && { ...pinned, pinnedSwmOwner: owner?.swm },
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
            precomputedAttestation: sealedAttestation(seal, packedKaId),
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

      // OT-RFC-43 A2 (decision 2) — stamp the VM pointer on the lifecycle URN
      // together with update lineage and WM convergence.
      if (result.status === 'confirmed' || result.status === 'tentative') {
        try {
          await this.publishedNamedKaVmLifecycleWriter({
            contextGraphId, agentAddress, name, subGraphName: opts?.subGraphName,
            publishedUal: result.ual || undefined, merkleRoot: newMerkleHexBare,
            priorAssertion: operationPlan.kind === 'update' ? operationPlan.vmCurrentAssertion : undefined,
            // Tentative results do not yet own a durable VM graph.
            packedKaId: result.status === 'confirmed' && result.onChainResult ? packedKaId : undefined,
          });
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
          await consume();
        } catch (err) {
          this.log.warn(
            opts?.operationCtx ?? createOperationContext('publishFromSWM'),
            `Failed to clear swmShareComplete after confirmed publish of <${lifecycleUri}>: ` +
              (err instanceof Error ? err.message : String(err)),
          );
        }
      }

      return result;
    };
    const ordinary = () => submit(() => publisher.clearSwmShareComplete(contextGraphId, name, agentAddress, opts?.subGraphName));
    const result = pin !== undefined
      ? await this.withPinnedVmPublishLocks(contextGraphId, packedKaId, publisher, name, agentAddress,
          opts?.subGraphName, graphScope.ual, submit)
      : operationPlan.kind === 'update' ? await ordinary()
      : await withRootlessUpdateLock(contextGraphId, packedKaId, undefined, async () => {
          // A pinned mint may have consumed this share while we waited.
          if (!await publisher.hasSwmShareComplete(contextGraphId, name, agentAddress, opts?.subGraphName)
            || !isDeepStrictEqual(await readSeal(), seal)) {
            throw Object.assign(new Error('The full share changed before mint'), { code: 'PUBLISH_INTENT_STALE' });
          }
          return ordinary();
        });

    await afterConfirmedGraphScopedVmPublishV1(this, {
      status: result.status,
      confirmedTransaction: result.onChainResult,
      contextGraphId, catalogObligationRequired,
      subGraphName: opts?.subGraphName,
      assertionCoordinate: name,
      shareOperationId: pin ?? rfc64WorkspaceHead?.shareOperationId,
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
