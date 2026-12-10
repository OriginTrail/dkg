import { withKeyedLocks } from './keyed-lock.js';
import { PendingPublishRegistry, type PendingConfirmationRecoveryPolicy } from './pending-publish.js';
import { resolvePublishConfirmationBound, decodePublishConfirmationBound } from './publish-confirmation-bound.js';
import { hasValidGraphScopedContent, isGraphPublishAccessPolicy, resolveGraphPublishAccess } from './graph-publish-envelope.js';
import type { TripleStore, Quad } from '@origintrail-official/dkg-storage';
import { deleteByPatternWithoutCount, GraphManager, tryReplaceGraphAtomically } from '@origintrail-official/dkg-storage';
import type { EventBus, StreamHandler, OperationContext } from '@origintrail-official/dkg-core';
import {
  DKGEvent,
  decodePublishRequest,
  encodePublishAck,
  Logger,
  createOperationContext,
  assertSafeIri,
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  MemoryLayer,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
  validateSubGraphName,
  type PublishRequestMsg,
  type GraphKnowledgeAssetAccessPolicy,
} from '@origintrail-official/dkg-core';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { ethers } from 'ethers';
import { assertWritableQuadTerms, validatePublishRequest } from './validation.js';
import { assertNoReceivedProtocolMetadata } from './protocol-metadata.js';
import { computeTripleHashV10 as computeTripleHash, computeFlatKCRootV10 as computeFlatKCRoot } from './merkle.js';
import {
  generateTentativeMetadata,
  getTentativeStatusQuad,
  getConfirmedStatusQuad,
  generateGraphKnowledgeAssetMetadata,
  shouldApplyMaterialization,
  withMaterializationLock,
  writeMaterializedVersion,
  type KAMetadata,
} from './metadata.js';
import { insertBoundedAgentRegistryMeta } from './agent-registry-meta-retention.js';
import { skolemizeByEntity } from './auto-partition.js';
import type { PublishJournalStore, JournalEntry } from './publish-journal.js';
import { PublishJournalWriter } from './publish-journal-writer.js';


interface GraphScopedPublishRequest {
  scope: ReturnType<typeof createGraphKnowledgeAssetScope>;
  publicTripleCount: number;
  privateTripleCount: number;
  privateMerkleRoot?: Uint8Array;
  accessPolicy: GraphKnowledgeAssetAccessPolicy;
  allowedPeers: string[];
  subGraphName?: string;
}

function resolveGraphScopedPublishRequest(
  request: PublishRequestMsg,
): GraphScopedPublishRequest | undefined {
  const privateMerkleRoot = request.privateMerkleRoot?.length
    ? new Uint8Array(request.privateMerkleRoot)
    : undefined;
  const hasGraphField =
    (request.contentScopeVersion ?? 0) !== 0
    || Boolean(request.assertionVersion)
    || (request.publicTripleCount ?? 0) > 0
    || privateMerkleRoot !== undefined
    || (request.privateTripleCount ?? 0) > 0
    || Boolean(request.accessPolicy)
    || (request.allowedPeers?.length ?? 0) > 0;
  if (!hasGraphField) return undefined;
  if (request.contentScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION) {
    throw new Error(
      `Graph-scoped publish requires contentScopeVersion=${GRAPH_KA_CONTENT_SCOPE_VERSION}`,
    );
  }
  if (!request.ual || !request.assertionVersion || request.kas.length !== 0) {
    throw new Error('Graph-scoped publish requires a UAL, assertionVersion, and no legacy manifest');
  }
  const scope = createGraphKnowledgeAssetScope(request.ual, request.assertionVersion);
  if (
    scope.ual !== request.ual
    || scope.assertionVersion !== '1'
    || !request.chainId
    || scope.chainId !== request.chainId
  ) {
    throw new Error('Graph-scoped publish has a non-canonical initial KA scope');
  }
  const kaNumber = BigInt(scope.kaNumber);
  if (kaNumber >= (1n << 96n)) {
    throw new Error('Graph-scoped publish KA number exceeds the 96-bit author namespace');
  }
  const packedKaId = (BigInt(scope.agentAddress) << 96n) | kaNumber;
  const startKAId = protoToBigInt(request.startKAId);
  const endKAId = protoToBigInt(request.endKAId);
  if (startKAId !== packedKaId || endKAId !== packedKaId) {
    throw new Error(
      `Graph-scoped publish UAL-derived kaId ${packedKaId} does not match ` +
        `published range ${startKAId}..${endKAId}`,
    );
  }
  const publicTripleCount = request.publicTripleCount ?? 0;
  const privateTripleCount = request.privateTripleCount ?? 0;
  if (!hasValidGraphScopedContent(publicTripleCount, privateTripleCount, privateMerkleRoot)) {
    throw new Error('Graph-scoped publish has an invalid content envelope');
  }
  const accessPolicy = request.accessPolicy;
  if (!isGraphPublishAccessPolicy(accessPolicy)) {
    throw new Error(`Graph-scoped publish has invalid accessPolicy: ${accessPolicy || '(empty)'}`);
  }
  const access = resolveGraphPublishAccess(accessPolicy, request.allowedPeers ?? []);
  if (!access) {
    throw new Error('Graph-scoped publish has an invalid access-policy peer envelope');
  }
  const { allowedPeers } = access;
  const subGraphName = request.subGraphName || undefined;
  if (subGraphName) {
    const validation = validateSubGraphName(subGraphName);
    if (!validation.valid) {
      throw new Error(`Graph-scoped publish has invalid subGraphName: ${validation.reason}`);
    }
  }
  return {
    scope,
    publicTripleCount,
    privateTripleCount,
    ...(privateMerkleRoot ? { privateMerkleRoot } : {}),
    accessPolicy,
    allowedPeers,
    ...(subGraphName ? { subGraphName } : {}),
  };
}

/**
 * Handles incoming /dkg/publish/1.0.0 protocol messages on the receiving node.
 * Validates the request, verifies the merkle tree, stores public triples
 * with tentative status, and returns an ack signed by the node's operational key.
 */
export class PublishHandler {
  private readonly store: TripleStore;
  private readonly graphManager: GraphManager;
  private readonly eventBus: EventBus;
  private readonly ownedEntities = new Map<string, Set<string>>();
  private readonly chainAdapter?: ChainAdapter;
  private readonly signingKey?: Uint8Array;
  private readonly nodeIdentityId?: bigint;
  private readonly pendingPublishes: PendingPublishRegistry;
  private readonly admissionLocks = new Map<string, Promise<void>>();
  private readonly log = new Logger('PublishHandler');
  private readonly journal?: PublishJournalStore;
  private readonly journalWrites: PublishJournalWriter;

  private static readonly TENTATIVE_TIMEOUT_MS = 60 * 60 * 1000;

  constructor(
    store: TripleStore,
    eventBus: EventBus,
    options?: {
      chainAdapter?: ChainAdapter;
      signingKey?: Uint8Array;
      nodeIdentityId?: bigint;
      journal?: PublishJournalStore;
      confirmationRecovery?: PendingConfirmationRecoveryPolicy;
    },
  ) {
    this.store = store;
    this.graphManager = new GraphManager(store);
    this.eventBus = eventBus;
    this.chainAdapter = options?.chainAdapter;
    this.signingKey = options?.signingKey;
    this.nodeIdentityId = options?.nodeIdentityId;
    this.journal = options?.journal;
    this.journalWrites = new PublishJournalWriter(this.journal, err => this.log.warn(
      createOperationContext('publish'), `Failed to persist journal: ${err instanceof Error ? err.message : String(err)}`,
    ));
    this.pendingPublishes = new PendingPublishRegistry(options?.confirmationRecovery ?? 'automatic');
  }

  get handler(): StreamHandler {
    return async (data, peerId) => {
      return this.handlePublish(data, peerId.toString());
    };
  }

  get hasPendingPublishes(): boolean {
    return this.pendingPublishes.size > 0;
  }

  /** @deprecated Diagnostic compatibility only. Use pendingConfirmationScan for recovery. */
  get hasRestoredPendingPublishes(): boolean {
    for (const pending of this.pendingPublishes.values()) {
      if (pending.restoredFromJournal) return true;
    }
    return false;
  }

  /** New pending work invalidates any scan that ran before it was accepted. */
  get pendingConfirmationScan() {
    return this.pendingPublishes.confirmationScan;
  }

  /** Supply recovery capability without mutating pending entries or writing the journal. */
  bindPendingConfirmationRecovery(liveHeadAvailable: boolean): void {
    this.pendingPublishes.bindLiveHead(liveHeadAvailable);
  }

  /** Explicitly persist deferred capability binding before any recovery scan. */
  async initializePendingConfirmationRecovery(): Promise<void> {
    const version = this.pendingPublishes.initializeRecoveryPolicy();
    if (version === undefined) return;
    await this.persistJournal();
    this.pendingPublishes.markRecoveryPolicyPersisted(version);
  }

  /** Stop only in-memory expiry work; durable recovery flags survive restart. */
  async pausePendingExpiry(): Promise<void> {
    await this.pendingPublishes.pauseExpiry();
    await this.journalWrites.drain();
  }
  resumePendingExpiry(): void { this.pendingPublishes.resumeExpiry(); }

  /** Persist renewed expiry protection before a recovery cursor can rewind. */
  async protectPendingConfirmationRecovery(revision: number): Promise<void> {
    this.pendingPublishes.protectRecovery(revision);
    await this.persistJournal();
  }

  completePendingConfirmationRecovery(revision: number): void {
    if (this.pendingPublishes.completeRecovery(revision)) this.persistJournal();
  }

  /**
   * Attempts to confirm a pending publish by matching the on-chain merkle root
   * against pending entries. Used by the ChainEventPoller.
   */
  async confirmByMerkleRoot(
    merkleRoot: Uint8Array,
    onChainData: {
      publisherAddress: string;
      startKAId: bigint;
      endKAId: bigint;
      chainId: string;
    },
    ctx?: OperationContext,
  ): Promise<boolean> {
    const merkleHex = ethers.hexlify(merkleRoot);
    for (const [ual, pending] of this.pendingPublishes) {
      if (ethers.hexlify(pending.expectedMerkleRoot) === merkleHex) {
        return this.confirmPublish(ual, {
          publisherAddress: onChainData.publisherAddress,
          merkleRoot,
          startKAId: onChainData.startKAId,
          endKAId: onChainData.endKAId,
        }, ctx);
      }
    }
    return false;
  }

  /**
   * Called when an on-chain KnowledgeBatchCreated event confirms the batch.
   * Verifies that the on-chain transaction matches the signed commitment,
   * then promotes tentative → confirmed in the graph (remove tentative status quad, add confirmed)
   * and clears the timeout so the data is retained permanently.
   */
  async confirmPublish(
    ual: string,
    onChainData?: {
      publisherAddress: string;
      merkleRoot: Uint8Array;
      startKAId: bigint;
      endKAId: bigint;
    },
    ctx?: OperationContext,
  ): Promise<boolean> {
    const opCtx = ctx ?? createOperationContext('publish');
    const pending = this.pendingPublishes.get(ual);
    if (!pending) return false;

    // Dedup guard: if already confirmed (e.g. by FinalizationHandler), skip
    if (await this.isPublishConfirmed(ual, pending.contextGraphId)) {
      this.log.info(opCtx, `Publish ${ual} already confirmed, skipping duplicate confirmation`);
      this.pendingPublishes.cancelExpiry(ual);
      this.pendingPublishes.delete(ual);
      this.persistJournal();
      return true;
    }

    if (onChainData) {
      if (onChainData.publisherAddress.toLowerCase() !== pending.expectedPublisherAddress.toLowerCase()) {
        this.log.warn(opCtx,
          `On-chain publisher mismatch for ${ual}: ` +
          `expected ${pending.expectedPublisherAddress}, got ${onChainData.publisherAddress}`,
        );
        return false;
      }

      const expectedHex = ethers.hexlify(pending.expectedMerkleRoot);
      const actualHex = ethers.hexlify(onChainData.merkleRoot);
      if (expectedHex !== actualHex) {
        this.log.warn(opCtx,
          `On-chain merkle root mismatch for ${ual}: expected ${expectedHex}, got ${actualHex}`,
        );
        return false;
      }

      if (onChainData.startKAId !== pending.expectedStartKAId ||
          onChainData.endKAId !== pending.expectedEndKAId) {
        this.log.warn(opCtx,
          `On-chain KA range mismatch for ${ual}: ` +
          `expected ${pending.expectedStartKAId}..${pending.expectedEndKAId}, ` +
          `got ${onChainData.startKAId}..${onChainData.endKAId}`,
        );
        return false;
      }
    }

    this.log.info(opCtx, `Confirmed publish for ${ual}`);
    this.pendingPublishes.cancelExpiry(ual);

    // Promote in graph: remove tentative status, add confirmed (clean model:
    // either tentative or confirmed, never both). Rootless receivers share the
    // same per-UAL lock as gossip/finalization so a same-version retry cannot
    // race this transition and immediately downgrade the confirmed metadata.
    try {
      const promoteStatus = async () => {
        await this.store.delete([getTentativeStatusQuad(ual, pending.contextGraphId)]);
        await this.store.insert([getConfirmedStatusQuad(ual, pending.contextGraphId)]);
      };
      if (pending.graphScoped) {
        await withMaterializationLock(
          this.graphManager.metaGraphUri(pending.contextGraphId),
          ual,
          promoteStatus,
        );
      } else {
        await promoteStatus();
      }
    } catch (err) {
      this.log.error(opCtx, `Failed to promote tentative→confirmed in store: ${err instanceof Error ? err.message : String(err)}`);
    }

    // SWM cleanup (spec §9.0.5): delete published triples from _shared_memory
    try {
      if (pending.graphScoped) {
        await this.store.dropGraph(pending.graphScoped.swmGraph);
      } else {
      const swmGraph = this.graphManager.sharedMemoryUri(pending.contextGraphId);
      const swmMetaGraph = this.graphManager.sharedMemoryMetaUri(pending.contextGraphId);
      // Uniform layout: span the per-KA …/_shared_memory/{addr}/{number} graphs + the bucket.
      const swmGraphs = await listGraphFamily(this.store, swmGraph);
      const rootEntities = new Set(pending.dataQuads.map(q => q.subject));
      for (const rootEntity of rootEntities) {
        for (const g of swmGraphs) {
          await deleteByPatternWithoutCount(this.store, { graph: g, subject: rootEntity });
          await this.store.deleteBySubjectPrefix(g, rootEntity + '/.well-known/genid/');
          await deleteByPatternWithoutCount(this.store, {
            graph: g, subject: rootEntity, predicate: 'http://dkg.io/ontology/workspaceOwner',
          });
        }
        await deleteByPatternWithoutCount(this.store, {
          graph: swmMetaGraph, subject: rootEntity, predicate: 'http://dkg.io/ontology/workspaceOwner',
        });
      }
      }
    } catch (swmErr) {
      this.log.warn(opCtx, `SWM cleanup after confirm failed: ${swmErr instanceof Error ? swmErr.message : String(swmErr)}`);
    }

    this.pendingPublishes.delete(ual);
    this.persistJournal();
    return true;
  }

  private async handlePublish(
    data: Uint8Array,
    fromPeerId: string,
  ): Promise<Uint8Array> {
    const ctx = createOperationContext('publish');
    try {
      const request = decodePublishRequest(data);
      return await withKeyedLocks(this.admissionLocks, [request.ual], async () => {
        const pending = this.pendingPublishes.get(request.ual);
        if (pending && (pending.contextGraphId !== request.contextGraphId || !pending.graphScoped
          || request.contentScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION)) {
          return this.rejectAck(`UAL ${request.ual} already has a pending publish`);
        }
        const contextGraphId = request.contextGraphId;
        this.log.info(ctx, `Received publish request from ${fromPeerId} for context graph ${contextGraphId}`);
        await this.graphManager.ensureContextGraph(contextGraphId);

        const nquadsStr = new TextDecoder().decode(request.nquads);
        const quads = assertWritableQuadTerms(parseSimpleNQuads(nquadsStr), request.kas.map((ka) => ka.rootEntity));
        assertNoReceivedProtocolMetadata(quads);
        const graphPublish = resolveGraphScopedPublishRequest(request);
        if (graphPublish) {
          return this.handleGraphScopedPublish(request, graphPublish, quads, fromPeerId, ctx);
        }

        const manifest = request.kas.map((ka) => ({
          tokenId: protoToBigInt(ka.tokenId),
          rootEntity: ka.rootEntity,
          privateTripleCount: ka.privateTripleCount,
        }));

        const existing = this.ownedEntities.get(contextGraphId) ?? new Set();
        const validation = validatePublishRequest(quads, manifest, contextGraphId, existing);

        if (!validation.valid) {
          return this.rejectAck(validation.errors.join('; '));
        }

        // ── Merkle verification (flat mode: triple hashes + private root anchors) ──
        const privateRoots = (request.kas ?? [])
          .filter(ka => ka.privateMerkleRoot?.length)
          .map(ka => new Uint8Array(ka.privateMerkleRoot));
        const computedMerkleRoot = computeFlatKCRoot(quads, privateRoots);

        const partitioned = skolemizeByEntity(quads);

        // ── UAL consistency ──
        const startKAId = protoToBigInt(request.startKAId);
        const endKAId = protoToBigInt(request.endKAId);

        if (startKAId > 0n || endKAId > 0n) {
          const ualErrors = verifyUALConsistency(quads, startKAId, endKAId);
          if (ualErrors.length > 0) {
            return this.rejectAck(ualErrors.join('; '));
          }
        }

        // Publisher identity is verified on-chain via msg.sender — no separate
        // signature needed in the P2P message. The contract derives the publisher's
        // identity from IdentityStorage.getIdentityId(msg.sender).

        // ── On-chain range check: reject if publisher does not own startKAId..endKAId ──
        if (
          startKAId > 0n &&
          endKAId > 0n &&
          request.publisherAddress &&
          this.chainAdapter?.verifyPublisherOwnsRange
        ) {
          const owns = await this.chainAdapter.verifyPublisherOwnsRange(
            request.publisherAddress,
            startKAId,
            endKAId,
          );
          if (!owns) {
            return this.rejectAck(
              `Publisher ${request.publisherAddress} does not own UAL range ${startKAId}..${endKAId} on-chain`,
            );
          }
        }

        const confirmationBound = await resolvePublishConfirmationBound(
          this.chainAdapter, request, computedMerkleRoot, startKAId, endKAId,
        );
        this.log.info(ctx, `Merkle verification passed, storing ${quads.length} triples as tentative`);
        const dataGraph = this.graphManager.dataGraphUri(contextGraphId);
        const normalized = quads.map((q) => ({ ...q, graph: dataGraph }));
        await this.store.insert(normalized);

        const kaMetadata: KAMetadata[] = manifest.map((m, i) => ({
          rootEntity: m.rootEntity,
          kcUal: request.ual,
          tokenId: BigInt(i + 1),
          publicTripleCount: (partitioned.get(m.rootEntity) ?? []).length,
          privateTripleCount: m.privateTripleCount ?? 0,
          privateMerkleRoot: request.kas[i].privateMerkleRoot?.length
            ? new Uint8Array(request.kas[i].privateMerkleRoot)
            : undefined,
        }));

        const metadataQuads = generateTentativeMetadata(
          {
            ual: request.ual,
            contextGraphId,
            merkleRoot: computedMerkleRoot,
            publisherPeerId: fromPeerId,
            timestamp: new Date(),
          },
          kaMetadata,
        );
        // #1233 follow-up — bound agents/_meta: this direct-protocol receive path
        // is load-bearing (the `metadataQuads` we insert are the SAME object the
        // tentative lifecycle expires/pends on below), so it cannot be skipped for
        // the agents CG. INSERT then PRUNE (insert-first) via the helper: the
        // just-inserted UAL is `recordUal` so the prune protects it, and a
        // post-insert prune failure is swallowed (warned) inside the helper so it
        // can never abort this ACK / orphan the pending publish below. The agents
        // system CG (never confirms on-chain) keeps at most one live record per
        // agent; no-op prune for every other CG (so it just inserts).
        await insertBoundedAgentRegistryMeta({
          store: this.store,
          contextGraphId,
          metaGraph: `did:dkg:context-graph:${contextGraphId}/_meta`,
          recordUal: request.ual,
          metadataQuads,
        });

        // ── Tentative lifecycle timeout ──
        this.pendingPublishes.set(request.ual, {
          ual: request.ual,
          contextGraphId,
          dataQuads: normalized,
          metadataQuads,
          expectedPublisherAddress: request.publisherAddress ?? '',
          expectedMerkleRoot: computedMerkleRoot,
          expectedStartKAId: startKAId,
          expectedEndKAId: endKAId,
          expectedChainId: request.chainId ?? '',
          rootEntities: manifest.map(m => m.rootEntity),
          createdAt: Date.now(),
          restoredFromJournal: false,
          confirmationBound,
        }, { expire: () => withKeyedLocks(this.admissionLocks, [request.ual],
          () => this.expireTentativePublish(request.ual, contextGraphId, normalized, metadataQuads)),
          dueAt: Date.now() + PublishHandler.TENTATIVE_TIMEOUT_MS });
        this.persistJournal();

        // Track owned entities
        if (!this.ownedEntities.has(contextGraphId)) {
          this.ownedEntities.set(contextGraphId, new Set());
        }
        for (const m of manifest) {
          this.ownedEntities.get(contextGraphId)!.add(m.rootEntity);
        }

        this.eventBus.emit(DKGEvent.KC_PUBLISHED, {
          ual: request.ual,
          from: fromPeerId,
          contextGraphId,
          subGraphName: request.subGraphName || undefined,
          tripleCount: normalized.length,
        });

        const publicByteSize = request.nquads.length;
        const { signatureR, signatureVs } = await this.signMerkleRootAndByteSize(computedMerkleRoot, publicByteSize);
        this.log.info(ctx, `Sending signed ack for ${request.ual} (publicByteSize=${publicByteSize})`);

        return encodePublishAck({
          merkleRoot: computedMerkleRoot,
          identityId: this.nodeIdentityId ? Number(this.nodeIdentityId) : 0,
          signatureR,
          signatureVs,
          accepted: true,
          rejectionReason: '',
          publicByteSize,
        });
      });
    } catch (err) {
      this.log.error(ctx, `Publish handling failed: ${err instanceof Error ? err.message : String(err)}`);
      return this.rejectAck(err instanceof Error ? err.message : 'Unknown error');
    }
  }

  private async handleGraphScopedPublish(
    request: PublishRequestMsg,
    graphPublish: GraphScopedPublishRequest,
    quads: Quad[],
    fromPeerId: string,
    ctx: OperationContext,
  ): Promise<Uint8Array> {
    if (graphPublish.subGraphName) {
      await this.graphManager.ensureSubGraph(request.contextGraphId, graphPublish.subGraphName);
    }
    const vmGraph = knowledgeAssetLayerGraphUri(
      request.contextGraphId,
      MemoryLayer.VerifiableMemory,
      graphPublish.scope,
      graphPublish.subGraphName,
    );
    const swmGraph = knowledgeAssetLayerGraphUri(
      request.contextGraphId,
      MemoryLayer.SharedWorkingMemory,
      graphPublish.scope,
      graphPublish.subGraphName,
    );
    if (quads.some((quad) => quad.graph !== vmGraph)) {
      return this.rejectAck(
        `Graph-scoped publish payload must target only its UAL-derived VM graph ${vmGraph}`,
      );
    }
    if (quads.length !== graphPublish.publicTripleCount) {
      return this.rejectAck(
        `Graph-scoped publish public triple count mismatch ` +
          `(wire=${graphPublish.publicTripleCount}, parsed=${quads.length})`,
      );
    }
    const normalized = quads.map((quad) => ({ ...quad, graph: vmGraph }));
    const computedMerkleRoot = computeFlatKCRoot(
      normalized,
      graphPublish.privateMerkleRoot ? [graphPublish.privateMerkleRoot] : [],
    );
    const metadataQuads = generateGraphKnowledgeAssetMetadata(
      {
        ual: graphPublish.scope.ual,
        contextGraphId: request.contextGraphId,
        merkleRoot: computedMerkleRoot,
        publisherPeerId: fromPeerId,
        accessPolicy: graphPublish.accessPolicy,
        ...(graphPublish.accessPolicy === 'allowList'
          ? { allowedPeers: graphPublish.allowedPeers }
          : {}),
        timestamp: new Date(),
        subGraphName: graphPublish.subGraphName,
        authorAddress: graphPublish.scope.agentAddress,
        assertionVersion: graphPublish.scope.assertionVersion,
        publicTripleCount: graphPublish.publicTripleCount,
        privateTripleCount: graphPublish.privateTripleCount,
        ...(graphPublish.privateMerkleRoot
          ? { privateMerkleRoot: graphPublish.privateMerkleRoot }
          : {}),
        assertionGraph: vmGraph,
      },
      { status: 'tentative' },
    );
    const metaGraph = this.graphManager.metaGraphUri(request.contextGraphId);
    const confirmationBound = await resolvePublishConfirmationBound(
      this.chainAdapter, request, computedMerkleRoot, protoToBigInt(request.startKAId), protoToBigInt(request.endKAId),
    );
    const applyOutcome = await withMaterializationLock(
      metaGraph,
      graphPublish.scope.ual,
      async () => {
        if (await this.isPublishConfirmed(graphPublish.scope.ual, request.contextGraphId)) {
          return 'confirmed' as const;
        }
        const existingPending = this.pendingPublishes.get(graphPublish.scope.ual);
        if (existingPending) {
          const exactReplay =
            existingPending.graphScoped?.assertionVersion === graphPublish.scope.assertionVersion
            && existingPending.graphScoped?.subGraphName === graphPublish.subGraphName
            && ethers.hexlify(existingPending.expectedMerkleRoot) === ethers.hexlify(computedMerkleRoot)
            && existingPending.expectedPublisherAddress.toLowerCase()
              === (request.publisherAddress ?? '').toLowerCase()
            && existingPending.expectedStartKAId === protoToBigInt(request.startKAId)
            && existingPending.expectedEndKAId === protoToBigInt(request.endKAId)
            && existingPending.expectedChainId === request.chainId;
          return exactReplay ? 'replay' as const : 'conflict' as const;
        }
        if (!(await shouldApplyMaterialization(
          this.store,
          metaGraph,
          graphPublish.scope.ual,
          { blockNumber: 0, txIndex: 0 },
          BigInt(graphPublish.scope.assertionVersion),
        ))) {
          return 'stale' as const;
        }
        const replaced = await tryReplaceGraphAtomically(
          this.store,
          vmGraph,
          normalized,
          { source: 'publisher.publishHandler.graphScopedReplace' },
        );
        if (!replaced) {
          throw Object.assign(
            new Error('Graph-scoped publish requires atomic TripleStore.replaceGraph support'),
            { code: 'VM_ATOMIC_REPLACE_UNSUPPORTED' },
          );
        }
        await deleteByPatternWithoutCount(this.store, { graph: metaGraph, subject: graphPublish.scope.ual });
        await this.store.insert(metadataQuads);
        await writeMaterializedVersion(
          this.store,
          metaGraph,
          graphPublish.scope.ual,
          { blockNumber: 0, txIndex: 0 },
        );
        const startKAId = protoToBigInt(request.startKAId);
        const endKAId = protoToBigInt(request.endKAId);
        this.pendingPublishes.set(graphPublish.scope.ual, {
          ual: graphPublish.scope.ual,
          contextGraphId: request.contextGraphId,
          dataQuads: normalized,
          metadataQuads,
          expectedPublisherAddress: request.publisherAddress ?? '',
          expectedMerkleRoot: computedMerkleRoot,
          expectedStartKAId: startKAId,
          expectedEndKAId: endKAId,
          expectedChainId: request.chainId,
          rootEntities: [],
          createdAt: Date.now(),
          restoredFromJournal: false,
          confirmationBound,
          graphScoped: {
            assertionVersion: graphPublish.scope.assertionVersion,
            vmGraph,
            swmGraph,
            subGraphName: graphPublish.subGraphName,
          },
        }, { expire: () => withKeyedLocks(this.admissionLocks, [graphPublish.scope.ual],
            () => this.expireTentativePublish(graphPublish.scope.ual, request.contextGraphId, normalized, metadataQuads)),
          dueAt: Date.now() + PublishHandler.TENTATIVE_TIMEOUT_MS });
        this.persistJournal();
        return 'applied' as const;
      },
    );
    if (applyOutcome === 'confirmed') {
      return this.rejectAck(`Graph-scoped KA ${graphPublish.scope.ual} is already confirmed`);
    }
    if (applyOutcome === 'conflict') {
      return this.rejectAck(
        `Graph-scoped KA ${graphPublish.scope.ual} already has a conflicting tentative publish`,
      );
    }
    if (applyOutcome === 'stale') {
      return this.rejectAck(`A newer assertion is already materialized for ${graphPublish.scope.ual}`);
    }
    if (applyOutcome === 'applied') {
      this.eventBus.emit(DKGEvent.KC_PUBLISHED, {
        ual: graphPublish.scope.ual,
        from: fromPeerId,
        contextGraphId: request.contextGraphId,
        subGraphName: graphPublish.subGraphName,
        tripleCount: normalized.length,
      });
    }
    const publicByteSize = request.nquads.length;
    const { signatureR, signatureVs } = await this.signMerkleRootAndByteSize(
      computedMerkleRoot,
      publicByteSize,
    );
    this.log.info(
      ctx,
      `${applyOutcome === 'replay' ? 'Replayed' : 'Stored'} graph-scoped publish ` +
        `${graphPublish.scope.ual} as tentative and sending ACK`,
    );
    return encodePublishAck({
      merkleRoot: computedMerkleRoot,
      identityId: this.nodeIdentityId ? Number(this.nodeIdentityId) : 0,
      signatureR,
      signatureVs,
      accepted: true,
      rejectionReason: '',
      publicByteSize,
    });
  }

  /**
   * Sign (merkleRoot, publicByteSize) so the attested byte size is binding on-chain; token amount is enforced from it.
   * Must match contract: ECDSA.toEthSignedMessageHash(keccak256(abi.encodePacked(merkleRoot, publicByteSize))).
   */
  private async signMerkleRootAndByteSize(
    merkleRoot: Uint8Array,
    publicByteSize: number,
  ): Promise<{ signatureR: Uint8Array; signatureVs: Uint8Array }> {
    if (!this.signingKey) {
      return { signatureR: new Uint8Array(0), signatureVs: new Uint8Array(0) };
    }

    const merkleRootHex = ethers.hexlify(merkleRoot);
    const messageHash = ethers.solidityPackedKeccak256(
      ['bytes32', 'uint64'],
      [merkleRootHex, BigInt(publicByteSize)],
    );
    const wallet = new ethers.Wallet(ethers.hexlify(this.signingKey));
    const rawSig = await wallet.signMessage(ethers.getBytes(messageHash));
    const { r, yParityAndS } = ethers.Signature.from(rawSig);

    return {
      signatureR: ethers.getBytes(r),
      signatureVs: ethers.getBytes(yParityAndS),
    };
  }

  private async expireTentativePublish(
    ual: string,
    contextGraphId: string,
    dataQuads: Quad[],
    metadataQuads: Quad[],
  ): Promise<void> {
    const ctx = createOperationContext('publish');
    this.pendingPublishes.delete(ual);
    this.persistJournal();
    try {
      if (await this.isPublishConfirmed(ual, contextGraphId)) {
        this.log.info(ctx, `Publish already confirmed, skipping cleanup: ${ual}`);
        return;
      }

      await this.store.delete(dataQuads);
      await this.store.delete(metadataQuads);

      const owned = this.ownedEntities.get(contextGraphId);
      if (owned) {
        const subjects = new Set(dataQuads.map((q) => q.subject));
        for (const s of subjects) owned.delete(s);
      }

      this.log.info(ctx, `Tentative publish expired, data removed: ${ual}`);
    } catch (err) {
      this.log.error(ctx, `Failed to clean up expired publish: ${ual} — ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private persistJournal(): Promise<void> {
    return this.journal ? this.journalWrites.save(this.pendingPublishes.journalSnapshot()) : Promise.resolve();
  }

  async restorePendingPublishes(): Promise<number> {
    if (!this.journal) return 0;
    const ctx = createOperationContext('publish');
    let entries: JournalEntry[];
    try {
      entries = await this.journal.load();
    } catch (err) {
      this.log.warn(ctx, `Failed to load journal: ${err instanceof Error ? err.message : String(err)}`);
      return 0;
    }

    if (entries.length === 0) return 0;

    let restored = 0;
    let expired = 0;
    let skippedInvalid = 0;
    for (const entry of entries) {
      if (this.pendingPublishes.has(entry.ual)) continue;

      const elapsed = Date.now() - entry.createdAt;
      const remaining = PublishHandler.TENTATIVE_TIMEOUT_MS - elapsed;
      if (remaining <= 0 && entry.awaitingConfirmationRecovery !== true
        && !this.pendingPublishes.requiresRecovery(false)) {
        this.log.info(ctx, `Journal entry expired, skipping: ${entry.ual}`);
        expired++;
        continue;
      }

      let merkleRoot: Uint8Array;
      let startKAId: bigint;
      let endKAId: bigint;
      try {
        merkleRoot = ethers.getBytes(entry.expectedMerkleRoot);
        startKAId = BigInt(entry.expectedStartKAId);
        endKAId = BigInt(entry.expectedEndKAId);
      } catch (parseErr) {
        this.log.warn(ctx, `Skipping malformed journal entry ${entry.ual}: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`);
        skippedInvalid++;
        continue;
      }

      this.pendingPublishes.set(entry.ual, {
        ual: entry.ual,
        contextGraphId: entry.contextGraphId,
        dataQuads: [],
        metadataQuads: [],
        expectedPublisherAddress: entry.expectedPublisherAddress,
        expectedMerkleRoot: merkleRoot,
        expectedStartKAId: startKAId,
        expectedEndKAId: endKAId,
        expectedChainId: entry.expectedChainId,
        rootEntities: entry.rootEntities ?? [],
        createdAt: entry.createdAt,
        restoredFromJournal: true,
        confirmationBound: decodePublishConfirmationBound(entry),
        ...(entry.contentScopeVersion === GRAPH_KA_CONTENT_SCOPE_VERSION
          && entry.assertionVersion
          ? (() => {
              const scope = createGraphKnowledgeAssetScope(entry.ual, entry.assertionVersion!);
              return {
                graphScoped: {
                  assertionVersion: scope.assertionVersion,
                  vmGraph: knowledgeAssetLayerGraphUri(
                    entry.contextGraphId,
                    MemoryLayer.VerifiableMemory,
                    scope,
                    entry.subGraphName,
                  ),
                  swmGraph: knowledgeAssetLayerGraphUri(
                    entry.contextGraphId,
                    MemoryLayer.SharedWorkingMemory,
                    scope,
                    entry.subGraphName,
                  ),
                  subGraphName: entry.subGraphName,
                },
              };
            })()
          : {}),
      }, { expire: () => withKeyedLocks(this.admissionLocks, [entry.ual], () => this.expireRestoredPublish(entry.ual)),
        dueAt: Date.now() + Math.max(1, remaining) }, entry.awaitingConfirmationRecovery === true);
      restored++;
    }

    if ((restored > 0 && this.pendingPublishes.normalizesRecovery) || expired > 0 || skippedInvalid > 0) {
      this.persistJournal();
    }

    if (restored > 0) {
      this.log.info(ctx, `Restored ${restored} pending publish(es) from journal`);
    }
    return restored;
  }

  private async expireRestoredPublish(ual: string): Promise<void> {
    const ctx = createOperationContext('publish');
    const pending = this.pendingPublishes.get(ual);
    this.pendingPublishes.delete(ual);
    this.persistJournal();

    if (pending) {
      try {
        if (await this.isPublishConfirmed(ual, pending.contextGraphId)) {
          this.log.info(ctx, `Restored publish already confirmed, skipping cleanup: ${ual}`);
          return;
        }
        const metaGraph = this.graphManager.metaGraphUri(pending.contextGraphId);
        if (pending.graphScoped) {
          await this.store.dropGraph(pending.graphScoped.vmGraph);
          await this.store.dropGraph(pending.graphScoped.swmGraph);
        } else {
          const dataGraph = this.graphManager.dataGraphUri(pending.contextGraphId);
          for (const rootEntity of pending.rootEntities) {
            await deleteByPatternWithoutCount(this.store, { graph: dataGraph, subject: rootEntity });
            await this.store.deleteBySubjectPrefix(dataGraph, rootEntity + '/.well-known/genid/');
          }
        }
        await this.store.deleteBySubjectPrefix(metaGraph, ual);
        await this.store.delete([getTentativeStatusQuad(ual, pending.contextGraphId)]);
        this.log.info(ctx, `Restored tentative publish expired, data removed: ${ual} (${pending.rootEntities.length} root entities)`);
      } catch (err) {
        this.log.error(ctx, `Failed to clean up expired restored publish: ${ual} — ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      this.log.info(ctx, `Restored tentative publish expired: ${ual}`);
    }
  }

  private async isPublishConfirmed(ual: string, contextGraphId: string): Promise<boolean> {
    const metaGraph = `did:dkg:context-graph:${contextGraphId}/_meta`;
    const DKG_STATUS = 'http://dkg.io/ontology/status';
    const result = await this.store.query(
      `SELECT ?status WHERE { GRAPH <${assertSafeIri(metaGraph)}> { <${assertSafeIri(ual)}> <${DKG_STATUS}> ?status } } LIMIT 1`,
    );
    if (result.type !== 'bindings' || result.bindings.length === 0) return false;
    const status = result.bindings[0]?.['status'] ?? '';
    return status === 'confirmed' || status === '"confirmed"';
  }

  private rejectAck(reason: string): Uint8Array {
    return encodePublishAck({
      merkleRoot: new Uint8Array(32),
      identityId: 0,
      signatureR: new Uint8Array(0),
      signatureVs: new Uint8Array(0),
      accepted: false,
      rejectionReason: reason,
    });
  }
}

async function listGraphFamily(store: TripleStore, rootGraph: string): Promise<string[]> {
  const graphs = await listGraphsByPrefix(store, `${rootGraph}/`);
  if (await store.hasGraph(rootGraph)) {
    graphs.unshift(rootGraph);
  }
  return graphs;
}

async function listGraphsByPrefix(store: TripleStore, prefix: string): Promise<string[]> {
  return store.listGraphsByPrefix
    ? store.listGraphsByPrefix(prefix)
    : (await store.listGraphs()).filter((graph) => graph.startsWith(prefix));
}

// ── Helpers ──

const DID_DKG_PREFIX = 'did:dkg:';

/**
 * Verify that any triple subjects using DKG UALs reference KA IDs
 * within the publisher's claimed range.
 * UAL format: did:dkg:{chainId}/{publisherAddress}/{localKAId}[/...]
 */
function verifyUALConsistency(
  quads: Quad[],
  startKAId: bigint,
  endKAId: bigint,
): string[] {
  const errors: string[] = [];

  for (const q of quads) {
    if (!q.subject.startsWith(DID_DKG_PREFIX)) continue;

    const segments = q.subject.slice(DID_DKG_PREFIX.length).split('/');
    if (segments.length < 3) continue;

    let localKAId: bigint;
    try {
      localKAId = BigInt(segments[2]);
    } catch {
      continue;
    }

    if (localKAId < startKAId || localKAId > endKAId) {
      errors.push(
        `UAL consistency: subject "${q.subject}" references KA ID ${localKAId} ` +
          `outside claimed range ${startKAId}..${endKAId}`,
      );
    }
  }

  return errors;
}

function protoToBigInt(val: string | number | bigint | { low: number; high: number; unsigned: boolean }): bigint {
  if (typeof val === 'string') return BigInt(val);
  if (typeof val === 'bigint') return val;
  if (typeof val === 'number') return BigInt(val);
  const lo = BigInt(val.low >>> 0);
  const hi = BigInt(val.high >>> 0);
  return (hi << 32n) | lo;
}

/**
 * Minimal N-Triples/N-Quads parser for incoming publish data.
 * Accepts both N-Triples (<s> <p> <o> .) and N-Quads (<s> <p> <o> <g> .).
 * The graph component is ignored; the handler derives it from the context graph ID.
 * Exported for tests that verify receiver recomputes the same merkle root.
 */
export function parseSimpleNQuads(text: string): Quad[] {
  const quads: Quad[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    // Remove trailing " ."
    const body = trimmed.endsWith(' .') ? trimmed.slice(0, -2).trim() : trimmed;
    const parts = splitNQuadLine(body);
    if (parts.length >= 3) {
      quads.push({
        subject: stripAngleBrackets(parts[0]),
        predicate: stripAngleBrackets(parts[1]),
        object: parts[2].startsWith('"') ? parts[2] : stripAngleBrackets(parts[2]),
        graph: parts[3] ? stripAngleBrackets(parts[3]) : '',
      });
    }
  }
  return quads;
}

function splitNQuadLine(line: string): string[] {
  const parts: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && line[i] === ' ') i++;
    if (i >= line.length) break;

    if (line[i] === '<') {
      const end = line.indexOf('>', i);
      if (end === -1) break;
      parts.push(line.slice(i, end + 1));
      i = end + 1;
    } else if (line[i] === '"') {
      let j = i + 1;
      while (j < line.length) {
        if (line[j] === '\\') {
          j += 2;
          continue;
        }
        if (line[j] === '"') {
          j++;
          // Check for language tag or datatype
          if (line[j] === '@') {
            while (j < line.length && line[j] !== ' ') j++;
          } else if (line[j] === '^' && line[j + 1] === '^') {
            j += 2;
            if (line[j] === '<') {
              const end = line.indexOf('>', j);
              if (end === -1) break;
              j = end + 1;
            }
          }
          break;
        }
        j++;
      }
      parts.push(line.slice(i, j));
      i = j;
    } else if (line[i] === '_') {
      let j = i;
      while (j < line.length && line[j] !== ' ') j++;
      parts.push(line.slice(i, j));
      i = j;
    } else {
      break;
    }
  }
  return parts;
}

function stripAngleBrackets(s: string): string {
  if (s.startsWith('<') && s.endsWith('>')) return s.slice(1, -1);
  return s;
}
