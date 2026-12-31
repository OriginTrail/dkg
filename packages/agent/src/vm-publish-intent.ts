import { PUBLISH_AUTHOR_NOT_CUSTODIAL_CODE } from '@origintrail-official/dkg-core';
import type { FinalizedAssertionVmPublishIntentOptions } from './internal/knowledge-asset-vm-publish-request.js';
import type { DKGAgent } from './dkg-agent.js';
import { DEFAULT_SWM_TTL_MS } from './dkg-agent-constants.js';
import { bareRoot, settleBesideQueue } from './late-publish-record.js';
import { admitQueuedCatalogPublicationV1 } from './internal/queued-catalog-publication-admission.js';
import { planKnowledgeAssetVmPublication, type KnowledgeAssetVmPublishRequestWithoutIntentKey, createKnowledgeAssetVmPublishIntentKey } from './internal/knowledge-asset-vm-publish-request.js';
import { assertConfirmedCatalogSealAdmissionV1 } from './internal/confirmed-catalog-obligation.js';
import { contextGraphMetaUri, contextGraphAssertionUri, assertionLifecycleUri, parseAssertionSealQuads, GRAPH_KA_CONTENT_SCOPE_VERSION, LegacyKnowledgeAssetReadOnlyError, createGraphKnowledgeAssetScope, ASYNC_PUBLISH_FOREIGN_AUTHOR_CODE, type ContextGraphIdV1 } from '@origintrail-official/dkg-core';
import { controlStoreOptions, GraphManager } from '@origintrail-official/dkg-storage';
import { DKGPublisher, SWM_CURRENT_ASSERTION_PRED, assertionLifecycleWriteLockKey, tryWithKeyedLocks, resolveKnowledgeAssetWorkspaceHead, workspaceHeadIncludesShareOperationId, type LiftRequestAuthorSeal, type KnowledgeAssetVmPublishRequest, type AsyncKnowledgeAssetVmPublishPreflightResult } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { resolveDurableGraphScopedAuthorSealCandidateV1 } from './durable-author-seal-resolver-v1.js';
import { packKnowledgeAssetIdFromIdentity } from './ka-identity.js';
import { latestShareOperationId, notFullShareError, versionGapError } from './vm-publish-workflow-helpers.js';
import { DKGAgentBase } from './dkg-agent-base.js';
import { readCatalogShareAuthorSeal } from './catalog-share-author-seal.js';

type AssertionRecord = NonNullable<Awaited<ReturnType<DKGAgent['assertion']['history']>>>;

/**
 * A share names its version on the asset's record only once it has told the other nodes. Until then, and when the node
 * stopped in between, the record of an asset that was shared or published before still names that earlier version as the
 * shared one, and the queued job would be refused for that. So this names it, for a share that is complete here. Whoever
 * changes the asset right now has the lock: then, and when the record no longer is that of the share, nothing is
 * written. Returns the record.
 */
async function nameSharedVersion(agent: DKGAgent, found: AssertionRecord, shareOperationId: string, root: string, subGraphName?: string): Promise<AssertionRecord> {
  const { contextGraphId, name, agentAddress } = found;
  const named = await tryWithKeyedLocks(agent['writeLocks'], [assertionLifecycleWriteLockKey(contextGraphId, name, agentAddress, subGraphName)], async () => {
    const now = await agent.assertion.history(contextGraphId, name, { agentAddress, subGraphName });
    if (now?.state !== 'promoted' || latestShareOperationId(now) !== shareOperationId
      || bareRoot(now.wmCurrentAssertion) !== root || bareRoot(now.vmCurrentAssertion) !== bareRoot(found.vmCurrentAssertion)) return found;
    await agent._stampPointerIfDivergedFromVm(assertionLifecycleUri(contextGraphId, agentAddress, name, subGraphName),
      SWM_CURRENT_ASSERTION_PRED, root, contextGraphMetaUri(contextGraphId));
    return { ...now, swmCurrentAssertion: root };
  });
  return named.acquired ? named.value : found;
}

export class VmPublishIntentMethods extends DKGAgentBase {
  async resolveFinalizedAssertionVmPublishIntent(this: DKGAgent,
    contextGraphId: string,
    name: string,
    opts?: FinalizedAssertionVmPublishIntentOptions,
  ): Promise<KnowledgeAssetVmPublishRequest> {
    const catalogObligationRequired = this.admitConfirmedCatalogPublicationV1({ contextGraphId, assertionCoordinate: name, subGraphName: opts?.subGraphName });
    const agentAddress = await this.resolveFinalizedAssertionPublishAuthor(contextGraphId, name, opts);
    // GH#1778 — the ENQUEUING caller (token holder for the route path, or an
    // explicit author selector for a direct caller), persisted alongside the
    // resolved author so the async worker stamps the CG curator with the caller
    // (matching the sync lane), NOT the resolved member author. Left undefined
    // for a tokenless enqueue so `stampAddressCurator` falls back to the node
    // default — again exactly as the sync lane does.
    const callerAgentAddress = opts?.callerAgentAddress ?? opts?.agentAddress;
    const publisher = opts?.publisherOverride ?? this.publisher;
    let history = await this.assertion.history(contextGraphId, name, {
      agentAddress,
      ...(opts?.subGraphName ? { subGraphName: opts.subGraphName } : {}),
    });
    if (!history) {
      // GH#3294 — a node that is not the author (a curator) keeps the author's
      // seal and share when the share arrives, never the author's lifecycle
      // record. This lane checks that record before and after it queues, so it
      // refuses the asset; the synchronous lane needs only the seal and share.
      const foreignSeal = await resolveDurableGraphScopedAuthorSealCandidateV1({
        store: this.store,
        contextGraphId: contextGraphId as ContextGraphIdV1,
        agentAddress,
        assertionCoordinate: name,
        subGraphName: opts?.subGraphName,
        source: 'agent.asyncVmPublish.foreignSeal',
      }) ?? await readCatalogShareAuthorSeal(this.store, { contextGraphId, name, subGraphName: opts?.subGraphName }, agentAddress);
      if (foreignSeal !== undefined) {
        throw Object.assign(
          new Error(
            `Cannot publish "${name}" in context graph "${contextGraphId}" asynchronously: this node holds ` +
              `the seal of author ${agentAddress} but not that author's lifecycle record, which the queued ` +
              `lane checks. A seal kept from another author's share is published with ` +
              `POST /api/knowledge-assets/${encodeURIComponent(name)}/vm/publish.`,
          ),
          { code: ASYNC_PUBLISH_FOREIGN_AUTHOR_CODE },
        );
      }
      throw new Error(
        `publishFromFinalizedAssertion: assertion "${name}" in context graph "${contextGraphId}" is not finalized or does not exist.`,
      );
    }
    // GH#1786 — an UPDATE of an author this node cannot re-sign for is a permanent caller
    // condition that the async worker only discovers AFTER the job is accepted (the client
    // would get 202 and then a doomed job). Refuse it here instead — but ONLY on evidence
    // that is sound at ENQUEUE time.
    //
    // Custodial keys are node-global (`localAgents`), so their ABSENCE is sound here. The
    // publisher-EOA fallback is NOT: the async lane defers wallet selection, so whichever
    // wallet later claims the job brings its own scoped publisher with its own EOA. Judging
    // capability from this node's default publisher would both accept jobs a different
    // wallet cannot sign AND — worse — reject updates that the claiming wallet could have
    // signed. So the EOA arm is only consulted when the caller named the publisher that
    // will actually execute (`publisherOverride`); otherwise capability is INDETERMINATE and
    // the enqueue proceeds with the worker authoritative, exactly as when the lookup fails.
    const operationPlan = planKnowledgeAssetVmPublication({
      vmCurrentAssertion: history.vmCurrentAssertion,
      pricingPolicy: opts?.pricingPolicy,
    });
    if (operationPlan.kind === 'update' && opts?.publisherOverride) {
      try { await this._resolveUpdateAttestationSigner(agentAddress, opts.publisherOverride); }
      catch (error) {
        // Unknown signer capability still admits the job; only a proved refusal blocks it.
        if ((error as { code?: unknown } | null)?.code === PUBLISH_AUTHOR_NOT_CUSTODIAL_CODE) throw error;
      }
    }
    if (!(await publisher.hasSwmShareComplete(contextGraphId, name, agentAddress, opts?.subGraphName))) {
      throw notFullShareError(contextGraphId, name);
    }

    const metaGraph = contextGraphMetaUri(contextGraphId);
    const assertionUri = contextGraphAssertionUri(contextGraphId, agentAddress, name, opts?.subGraphName);
    // This seal point read gates publisher admission; keep it off the bulk-read lane.
    const metaResult = await this.store.query(
      `CONSTRUCT { <${assertionUri}> ?p ?o } WHERE { GRAPH <${metaGraph}> { <${assertionUri}> ?p ?o } }`,
      controlStoreOptions('publisher', 'agent.asyncVmPublish.seal'),
    );
    const metaQuads = metaResult.type === 'quads' ? metaResult.quads : [];
    const seal = parseAssertionSealQuads(metaQuads, assertionUri);
    if (!seal) {
      throw Object.assign(
        new Error(
          `Cannot publish "${name}" asynchronously: the current SWM share is not sealed. ` +
            `Finalize and share the full asset before publishing.`,
        ),
        { code: 'PUBLISH_INTENT_STALE' },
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
      || seal.privateTripleCount === undefined
    ) {
      throw new Error(`Graph-scoped assertion seal for <${assertionUri}> is incomplete`);
    }
    if (opts?.entityProofs === true) {
      throw new Error('Graph-scoped async publish does not support entityProofs');
    }
    const shareOperationId = latestShareOperationId(history);
    if (!shareOperationId) {
      throw Object.assign(
        new Error(
          `Cannot publish "${name}" asynchronously: the current SWM share is missing a shareOperationId. ` +
            `Re-share the asset through /api/knowledge-assets/${encodeURIComponent(name)}/swm/share before publishing.`,
        ),
        { code: 'PUBLISH_INTENT_STALE' },
      );
    }

    const head = await resolveKnowledgeAssetWorkspaceHead({
      store: this.store,
      graphManager: new GraphManager(this.store),
      contextGraphId,
      kaUal: seal.kaUal,
      subGraphName: opts?.subGraphName,
    });
    // An update of the publish route stages the sealed share again, under its own operation and without access rows.
    const mayBeStagedAgain = operationPlan.kind === 'update' && opts?.directUpdate === true;
    if (
      !head
      || head.assertionVersion !== seal.assertionVersion
      || (!mayBeStagedAgain
        && (!workspaceHeadIncludesShareOperationId(head, shareOperationId) || head.access.kind !== 'persisted'))
    ) {
      throw Object.assign(
        new Error(
          `Cannot publish "${name}" asynchronously: the current SWM head does not match the sealed share operation. ` +
            'Re-share the knowledge asset before publishing.',
        ),
        { code: 'PUBLISH_INTENT_STALE' },
      );
    }
    const accessPolicy = head.access.accessPolicy;
    const allowedPeers = [...new Set(head.access.allowedPeers.map((peerId) => peerId.trim()).filter(Boolean))].sort();
    const explicitAllowedPeers = [...new Set(
      (opts?.allowedPeers ?? []).map((peerId) => peerId.trim()).filter(Boolean),
    )].sort();
    if (
      (opts?.accessPolicy !== undefined && opts.accessPolicy !== accessPolicy)
      || (opts?.allowedPeers !== undefined
        && JSON.stringify(explicitAllowedPeers) !== JSON.stringify(allowedPeers))
    ) {
      throw Object.assign(
        new Error(
          `Cannot publish "${name}" asynchronously: the requested access envelope does not match the immutable SWM share.`,
        ),
        { code: 'PUBLISH_INTENT_STALE' },
      );
    }

    const merkleBare = ethers.hexlify(seal.merkleRoot).slice(2);
    if (!merkleBare) {
      throw Object.assign(
        new Error(
          `Cannot publish "${name}" asynchronously: the current SWM share has no sealed assertion pointer. ` +
            `Finalize and share the full asset before publishing.`,
        ),
        { code: 'PUBLISH_INTENT_STALE' },
      );
    }
    if (operationPlan.kind === 'update') {
      // GH#2958 — refuse a finalized update `update()` is going to refuse, here, before a job
      // exists, so the client learns it at the moment it can act. Last, so every recovery this
      // error recommends (re-open from the shared copy) is possible whenever it is raised. A
      // confirmed record that cannot answer leaves the decision to `update()`.
      const sealScope = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
      const requiredVersion = await this._nextUpdateVersionOrUndefined(
        packKnowledgeAssetIdFromIdentity(sealScope),
        contextGraphId,
        opts?.subGraphName,
      );
      if (requiredVersion !== undefined && requiredVersion !== BigInt(seal.assertionVersion)) {
        throw versionGapError(seal.kaUal, seal.assertionVersion, requiredVersion);
      }
    }
    // A first share has no earlier version on the record, and needs nothing.
    if (history.swmCurrentAssertion && bareRoot(history.swmCurrentAssertion) !== merkleBare) {
      history = await nameSharedVersion(this, history, shareOperationId, merkleBare, opts?.subGraphName);
    }
    const sealMerkleRoot = (merkleBare.startsWith('0x') ? merkleBare : `0x${merkleBare}`) as `0x${string}`;
    const queuedSeal: LiftRequestAuthorSeal = {
      merkleRoot: ethers.hexlify(seal.merkleRoot) as `0x${string}`,
      authorAddress: ethers.getAddress(seal.authorAddress) as `0x${string}`,
      signature: {
        r: ethers.hexlify(seal.authorAttestationR) as `0x${string}`,
        vs: ethers.hexlify(seal.authorAttestationVS) as `0x${string}`,
      },
      schemeVersion: seal.authorSchemeVersion,
      ...(seal.reservedKaId !== undefined ? { reservedKaId: seal.reservedKaId.toString() as `${bigint}` } : {}),
    };
    const publisherOverrideString = opts?.publisherNodeIdentityIdOverride !== undefined
      ? opts.publisherNodeIdentityIdOverride.toString() as `${bigint}`
      : undefined;
    const request = {
      contextGraphId,
      name,
      agentAddress,
      // GH#1778 — caller identity is persisted for execution but deliberately
      // excluded from the canonical projection so dedup remains first-writer-wins.
      ...(callerAgentAddress ? { callerAgentAddress } : {}),
      ...(opts?.subGraphName ? { subGraphName: opts.subGraphName } : {}),
      shareOperationId,
      catalogObligationRequired,
      roots: [],
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      kaUal: seal.kaUal,
      assertionVersion: seal.assertionVersion,
      publicTripleCount: seal.publicTripleCount,
      ...(seal.privateMerkleRoot
        ? { privateMerkleRoot: ethers.hexlify(seal.privateMerkleRoot) as `0x${string}` }
        : {}),
      privateTripleCount: seal.privateTripleCount,
      accessPolicy,
      ...(allowedPeers.length > 0 ? { allowedPeers } : {}),
      ...(opts?.entityProofs !== undefined ? { entityProofs: opts.entityProofs } : {}),
      seal: queuedSeal,
      sealChainId: seal.chainId.toString() as `${bigint}`,
      sealKav10Address: ethers.getAddress(seal.kav10Address) as `0x${string}`,
      sealFinalizedAtIso: seal.finalizedAtIso,
      sealMerkleRoot,
      ...(history.wmCurrentAssertion ? { wmCurrentAssertion: history.wmCurrentAssertion } : {}),
      ...(history.swmCurrentAssertion ? { swmCurrentAssertion: history.swmCurrentAssertion } : {}),
      ...(operationPlan.kind === 'update'
        ? { vmCurrentAssertion: operationPlan.vmCurrentAssertion }
        : {}),
      ...(history.kaNumber ? { kaNumber: history.kaNumber } : {}),
      ...(history.reservedUal ? { reservedUal: history.reservedUal } : {}),
      ...(opts?.publishEpochs !== undefined ? { publishEpochs: opts.publishEpochs } : {}),
      ...(operationPlan.kind === 'initial' && operationPlan.pricingPolicy !== undefined
        ? { pricingPolicy: operationPlan.pricingPolicy }
        : {}),
      ...(opts?.clearSharedMemoryAfter !== undefined ? { clearSharedMemoryAfter: opts.clearSharedMemoryAfter } : {}),
      ...(publisherOverrideString !== undefined ? { publisherNodeIdentityIdOverride: publisherOverrideString } : {}),
    } satisfies KnowledgeAssetVmPublishRequestWithoutIntentKey;

    return {
      ...request,
      intentKey: createKnowledgeAssetVmPublishIntentKey(request),
    };
  }

  async preflightQueuedKnowledgeAssetVmPublishExecution(
    this: DKGAgent,
    inputRequest: KnowledgeAssetVmPublishRequest,
    opts?: { publisherOverride?: DKGPublisher },
  ): Promise<AsyncKnowledgeAssetVmPublishPreflightResult> {
    const { graphScopedRequest: request } = admitQueuedCatalogPublicationV1(this, inputRequest);
    if (!request) throw new LegacyKnowledgeAssetReadOnlyError();
    createGraphKnowledgeAssetScope(request.kaUal, request.assertionVersion);
    const stale = (message: string): Error & { code: 'PUBLISH_INTENT_STALE' } =>
      Object.assign(new Error(message), { code: 'PUBLISH_INTENT_STALE' as const });

    const queuedSealBare = bareRoot(request.sealMerkleRoot);
    if (!queuedSealBare) {
      throw stale(`Queued VM publish for "${request.name}" is missing a seal merkle root.`);
    }

    const agentAddress = request.agentAddress ?? this.defaultAgentAddress ?? this.peerId;
    const publisher = opts?.publisherOverride ?? this.publisher;
    // Before the record is read, because a transaction that is mined by now changes it.
    await settleBesideQueue(this, request);
    const history = await this.assertion.history(request.contextGraphId, request.name, {
      agentAddress,
      ...(request.subGraphName ? { subGraphName: request.subGraphName } : {}),
    });
    if (!history) {
      throw stale(
        `Knowledge asset VM publish intent for "${request.name}" changed after enqueue: ` +
          `the named lifecycle record is no longer available.`,
      );
    }

    const liveVmBare = bareRoot(history.vmCurrentAssertion);
    const liveSwmBare = bareRoot(history.swmCurrentAssertion);
    if (liveSwmBare && liveSwmBare !== queuedSealBare) {
      throw stale(
        `Knowledge asset VM publish intent for "${request.name}" changed after enqueue: ` +
          `SWM pointer is ${liveSwmBare}, queued seal is ${queuedSealBare}.`,
      );
    }

    const liveWmBare = bareRoot(history.wmCurrentAssertion);
    const queuedWmBare = bareRoot(request.wmCurrentAssertion) ?? queuedSealBare;
    if (liveWmBare && liveWmBare !== queuedWmBare) {
      throw stale(
        `Knowledge asset VM publish intent for "${request.name}" changed after enqueue: ` +
          `WM pointer is ${liveWmBare}, queued WM pointer was ${queuedWmBare}.`,
      );
    }

    if (liveVmBare === queuedSealBare) {
      return { action: 'noop', reason: 'already-published' };
    }

    const queuedVmBare = bareRoot(request.vmCurrentAssertion);
    if (liveVmBare && (!queuedVmBare || liveVmBare !== queuedVmBare)) {
      throw stale(
        `Knowledge asset VM publish intent for "${request.name}" changed after enqueue: ` +
        `VM pointer is ${liveVmBare}, queued VM pointer was ${queuedVmBare ?? 'none'}.`,
      );
    }

    const liveShareComplete = await publisher.hasSwmShareComplete(
      request.contextGraphId,
      request.name,
      agentAddress,
      request.subGraphName,
    );
    if (!liveShareComplete) {
      throw stale(
        `Knowledge asset VM publish intent for "${request.name}" changed after enqueue: ` +
          `the queued full-share marker is no longer active for shareOperationId ${request.shareOperationId}.`,
      );
    }

    if (!liveWmBare) {
      throw stale(
        `Knowledge asset VM publish intent for "${request.name}" changed after enqueue: ` +
          `WM pointer is none, queued WM pointer was ${queuedWmBare}.`,
      );
    }

    // Completed graph-scoped promotions intentionally consume the temporary
    // lifecycle-level operation row. The durable operation identity remains
    // on the canonical promoted event and immutable SWM head. Read the same
    // metadata shapes used when the intent was enqueued so a valid queued job
    // cannot become stale merely because redundant lifecycle metadata was
    // trimmed after the promote commit.
    const liveShareOperationId = latestShareOperationId(history);
    if (!liveShareOperationId || liveShareOperationId !== request.shareOperationId.trim()) {
      throw stale(
        `Knowledge asset VM publish intent for "${request.name}" changed after enqueue: ` +
          `shareOperationId is ${liveShareOperationId ?? 'none'}, queued shareOperationId was ${request.shareOperationId}.`,
      );
    }

    const liveHead = await resolveKnowledgeAssetWorkspaceHead({
      store: this.store,
      graphManager: new GraphManager(this.store),
      contextGraphId: request.contextGraphId,
      kaUal: request.kaUal,
      subGraphName: request.subGraphName,
    });
    const ttl = this.config.sharedMemoryTtlMs ?? DEFAULT_SWM_TTL_MS;
    if (!liveHead && ttl > 0 && Date.now() - Date.parse(request.sealFinalizedAtIso) > ttl) {
      throw Object.assign(new Error(`The share of "${request.name}" has expired`), { code: 'PUBLISH_SHARE_EXPIRED' as const });
    }
    const queuedAllowedPeers = [...new Set(
      (request.allowedPeers ?? []).map((peerId) => peerId.trim()).filter(Boolean),
    )].sort();
    const liveAllowedPeers = [...new Set(
      (liveHead?.access.allowedPeers ?? []).map((peerId) => peerId.trim()).filter(Boolean),
    )].sort();
    if (
      !liveHead
      || !workspaceHeadIncludesShareOperationId(liveHead, request.shareOperationId)
      || liveHead.assertionVersion !== request.assertionVersion
      || liveHead.access.kind !== 'persisted'
      || liveHead.access.accessPolicy !== request.accessPolicy
      || JSON.stringify(liveAllowedPeers) !== JSON.stringify(queuedAllowedPeers)
    ) {
      throw stale(
        `Knowledge asset VM publish intent for "${request.name}" changed after enqueue: ` +
          'the immutable SWM access envelope no longer matches the queued request.',
      );
    }

    // The swm pointer is a divergence-only projection, and `publishAsync`
    // keeps its stamp best-effort. The lifecycle row can therefore be absent
    // even though the complete-share marker and immutable graph-scoped head
    // both committed. Absence alone is not proof that the queued content
    // changed: the exact operation id, assertion version, access envelope and
    // queued WM root above are the durable authority. A present-but-different
    // SWM pointer remains terminally stale via the comparison above.

    if (history.kaNumber && request.kaNumber && history.kaNumber !== request.kaNumber) {
      throw stale(
        `Knowledge asset VM publish intent for "${request.name}" changed after enqueue: ` +
          `KA number is ${history.kaNumber}, queued KA number was ${request.kaNumber}.`,
      );
    }
    if (history.reservedUal && request.reservedUal && history.reservedUal !== request.reservedUal) {
      throw stale(
        `Knowledge asset VM publish intent for "${request.name}" changed after enqueue: ` +
          `reserved UAL is ${history.reservedUal}, queued reserved UAL was ${request.reservedUal}.`,
      );
    }

    return { action: 'execute' };
  }
}
