// SPDX-License-Identifier: Apache-2.0

import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, contextGraphFinalizationTopic, encodeFinalizationMessage,
  type AssertionSeal, type FinalizationMessageMsg, type Logger, type OperationContext,
  createGraphKnowledgeAssetScope, contextGraphAssertionUri, assertionLifecycleUri,
} from '@origintrail-official/dkg-core';
import {
  type AsyncKnowledgeAssetVmPublishExecutionResult, type ConfirmedShareContentV1, type DKGPublisher,
  type AsyncKnowledgeAssetVmPublishRecoveryInput, type LiftJobTailStep, type LiftJobTailStepObserver, type PublishResult,
} from '@origintrail-official/dkg-publisher';
import type { SharedMemoryGraphScope } from '@origintrail-official/dkg-storage';
import { announceOnChainChange } from './announce-on-chain-change.js';
import type { ConfirmedCatalogObligationInputV1 } from './confirmed-catalog-obligation-error.js';
import type { DKGAgent } from './dkg-agent.js';
import { recipientCleanupFor } from './internal/recipient-cleanup.js';
import type {
  GraphScopedKnowledgeAssetVmPublishRequest, planKnowledgeAssetVmPublication,
} from './internal/knowledge-asset-vm-publish-request.js';

/** What stands for the wallet when a publish without a job is recovered like one of the queue. */
export const WALLET_ID_WITHOUT_JOB = 'named-publish';

/** The local confirmed publisher has already written VM and drained this exact SWM root. */
export async function retireLegacySwmAfterConfirmedLocalPublish(
  agent: Pick<FinalizationAgentCapabilities, 'retireLegacySwmAfterVerifiedVmTwin'>,
  log: Pick<Logger, 'warn'>,
  contextGraphId: string,
  kaUal: string,
  assertionVersion: string,
  subGraphName: string | undefined,
  ctx: OperationContext,
): Promise<boolean> {
  try {
    await agent.retireLegacySwmAfterVerifiedVmTwin({
      contextGraphId,
      kaUal,
      assertionVersion,
      subGraphName,
    });
    return true;
  } catch (err) {
    log.warn(
      ctx,
      `Failed to retire the legacy SWM boundary after confirmed local VM publish: ` +
        (err instanceof Error ? err.message : String(err)),
    );
    return false;
  }
}

/**
 * Take the shared copy of a confirmed update away, as a confirmed publish does: the publisher's update has no clean-up
 * of its own (#1099). Without this the copy stays in shared memory beside the published asset, on this node and on
 * every member that copies it from here. A newer share stays, also one that got the same version number while the
 * update waited for the chain. The update is on the chain by now, so a clean-up that fails is only logged.
 */
export async function clearSharedCopyAfterConfirmedUpdate(
  agent: Pick<FinalizationAgentCapabilities, 'retireLegacySwmAfterVerifiedVmTwin'>,
  publisher: Pick<DKGPublisher, 'clearPublishedKnowledgeAssetSwm'>,
  log: Pick<Logger, 'warn'>,
  ctx: OperationContext,
  update: Readonly<{
    contextGraphId: string;
    subGraphName?: string;
    sharedMemoryScope: SharedMemoryGraphScope;
    kaUal: string;
    assertionVersion: string;
    confirmed: ConfirmedShareContentV1;
    /** How the log names the asset. */
    label: string;
  }>,
): Promise<void> {
  const { contextGraphId, subGraphName, sharedMemoryScope, kaUal, assertionVersion, confirmed } = update;
  try {
    await recipientCleanupFor(agent).clear(() => publisher.clearPublishedKnowledgeAssetSwm(
      contextGraphId, sharedMemoryScope, subGraphName, ctx, kaUal, assertionVersion, confirmed,
    ));
    await retireLegacySwmAfterConfirmedLocalPublish(agent, log, contextGraphId, kaUal, assertionVersion, subGraphName, ctx);
  } catch (err) {
    log.warn(ctx, `Failed to clear SWM after confirmed update of <${update.label}>: ${err instanceof Error ? err.message : String(err)}`);
  }
}

interface QueuedPublishFinalizationContext {
  readonly request: GraphScopedKnowledgeAssetVmPublishRequest;
  readonly seal: AssertionSeal;
  readonly result: PublishResult;
  readonly operationPlan: ReturnType<typeof planKnowledgeAssetVmPublication>;
  /** Captured before execution; lifecycle ownership can differ from the UAL author. */
  readonly effectiveAuthor: string;
  /** The public content of the share that the job published. */
  readonly snapshotPublicQuads: ConfirmedShareContentV1['publicQuads'];
  readonly snapshotPrivateRoot?: Uint8Array;
  readonly queuedOnChainContextGraphId?: string;
  readonly onChainCapable: boolean;
  readonly ctx: OperationContext;
}

type FinalizationAgentMethod =
  | '_writeQueuedKnowledgeAssetVmPublishReceipt' | '_stampQueuedKnowledgeAssetVmPublishedLifecycle'
  | 'retireLegacySwmAfterVerifiedVmTwin'
  | 'getContextGraphOnChainId';

/** Keep the original receiver and lazy access to capabilities that some branches never use. */
type FinalizationAgentCapabilities = {
  readonly [Method in FinalizationAgentMethod]: OmitThisParameter<DKGAgent[Method]>;
} & {
  readonly gossip: Pick<DKGAgent['gossip'], 'publish'>;
};

/** Existing capabilities only: the phase owns their arguments, order, and failure handling. */
interface QueuedPublishFinalizationServices {
  readonly agent: FinalizationAgentCapabilities;
  readonly publisher: Pick<DKGPublisher,
    'clearPublishedKnowledgeAssetSwm' | 'clearSwmShareComplete'>;
  readonly log: Pick<Logger, 'warn' | 'info'>;
  /** Holds the asset's lifecycle lock, so that no draft is opened or shared meanwhile. */
  readonly underLifecycleLock: (run: () => Promise<void>) => Promise<void>;
  /** Clears every share of the graph, or none while another publish of it is open: the job is complete either way, and the log says why. */
  readonly clearSharesOfGraph: () => Promise<unknown>;
  readonly observeConfirmedCatalog: (input: ConfirmedCatalogObligationInputV1) => Promise<void>;
  readonly onPostConfirmationStep?: LiftJobTailStepObserver;
}

/**
 * Own the complete queued create/update tail. A caught local failure continues the remaining
 * operations, but only complete required outcomes and a durable catalog obligation certify it.
 */
export async function finalizeQueuedKnowledgeAssetVmPublish(
  context: QueuedPublishFinalizationContext,
  services: QueuedPublishFinalizationServices,
): Promise<AsyncKnowledgeAssetVmPublishExecutionResult> {
  const {
    request: originalRequest, seal, result, operationPlan, effectiveAuthor: agentAddress,
    snapshotPublicQuads, snapshotPrivateRoot, queuedOnChainContextGraphId, onChainCapable, ctx,
  } = context;
  // Leaf writers must retain the captured author rather than re-read a mutable default.
  const request = { ...originalRequest, agentAddress };
  const graphScope = createGraphKnowledgeAssetScope(request.kaUal, request.assertionVersion);
  const assertionUri = contextGraphAssertionUri(request.contextGraphId, agentAddress, request.name, request.subGraphName);
  const lifecycleUri = assertionLifecycleUri(request.contextGraphId, agentAddress, request.name, request.subGraphName);
  const packedKaId = (BigInt(graphScope.agentAddress) << 96n) | BigInt(graphScope.kaNumber);
  const sharedMemoryScope: SharedMemoryGraphScope = {
    kind: 'named-lifecycle',
    identity: { agentAddress: graphScope.agentAddress, kaNumber: BigInt(graphScope.kaNumber) },
  };
  const { agent, publisher, log } = services;
  const ended = (step: LiftJobTailStep): void => {
    try { services.onPostConfirmationStep?.(step); } catch { /* observation only */ }
  };
  let complete = true;
  const required = async (
    run: () => Promise<void | boolean>,
    failureLabel: string,
    observation?: LiftJobTailStep,
  ): Promise<'completed' | 'incomplete' | 'failed'> => {
    try {
      if (await run() === false) {
        complete = false;
        return 'incomplete';
      }
      return 'completed';
    } catch (error) {
      log.warn(ctx, `${failureLabel}: ${error instanceof Error ? error.message : String(error)}`);
      complete = false;
      return 'failed';
    } finally {
      if (observation) ended(observation);
    }
  };

  ended('publish');
  if (result.status === 'confirmed') {
    if (result.onChainResult) {
      const chainResult = result.onChainResult;
      await required(() => agent._writeQueuedKnowledgeAssetVmPublishReceipt(
        request,
        chainResult.txHash ?? '',
        chainResult.blockNumber ?? 0,
        seal.reservedKaId ?? chainResult.kaId ?? chainResult.batchId ?? 0n,
      ), `Failed to write publish receipt for <${assertionUri}>`, 'receiptWrite');
    }
    const operationLabel = operationPlan.kind === 'update' ? 'update' : 'publish';
    const cleanup = await required(async () => {
      const cleared = await recipientCleanupFor(agent).clear(() => publisher.clearPublishedKnowledgeAssetSwm(
        request.contextGraphId, sharedMemoryScope, request.subGraphName, ctx,
        graphScope.ual, graphScope.assertionVersion,
        { publicQuads: snapshotPublicQuads, privateMerkleRoot: snapshotPrivateRoot },
      ));
      return cleared === true;
    }, `Failed to clear published SWM graph after confirmed queued ${operationLabel} of <${lifecycleUri}>`,
    'publishedGraphClear');
    // A thrown clear skips retirement; an incomplete clear still attempts its best-effort admission.
    if (cleanup !== 'failed') {
      await required(() => retireLegacySwmAfterConfirmedLocalPublish(
        agent, log, request.contextGraphId, graphScope.ual, graphScope.assertionVersion, request.subGraphName, ctx,
      ), 'Failed to retire the legacy SWM boundary after confirmed local VM publish', 'legacySwmRetire');
    }
    if (request.clearSharedMemoryAfter === true) {
      await required(async () => { await recipientCleanupFor(agent).clear(() => services.clearSharesOfGraph()); },
        `Failed to clear remaining SWM after confirmed queued publish of <${lifecycleUri}>`, 'remainingSwmClear');
    }
    await required(() => services.underLifecycleLock(() => agent._stampQueuedKnowledgeAssetVmPublishedLifecycle(
      request, result.ual,
      { packedKaId: packedKaId ?? seal.reservedKaId ?? result.onChainResult?.kaId ?? result.kaId,
        priorAssertion: operationPlan.kind === 'update' ? operationPlan.vmCurrentAssertion : undefined },
    )), `Failed to stamp queued VM lifecycle marker for <${lifecycleUri}>`, 'lifecycleStamp');
    if (result.onChainResult) {
      // Graph lookup and message construction intentionally precede the best-effort gossip catch.
      const broadcastCgId = queuedOnChainContextGraphId ?? (onChainCapable
        ? (await agent.getContextGraphOnChainId(request.contextGraphId))?.trim() || undefined
        : undefined);
      if (queuedOnChainContextGraphId === undefined && onChainCapable) ended('graphIdRead');
      const msg: FinalizationMessageMsg = {
        ual: result.ual,
        contextGraphId: request.contextGraphId,
        kcMerkleRoot: result.merkleRoot,
        txHash: result.onChainResult.txHash ?? '',
        blockNumber: result.onChainResult.blockNumber ?? 0,
        txIndex: result.onChainResult.txIndex ?? 0,
        batchId: result.onChainResult.batchId ?? 0n,
        startKAId: result.onChainResult.startKAId ?? 0n,
        endKAId: result.onChainResult.endKAId ?? 0n,
        publisherAddress: result.onChainResult.publisherAddress ?? '',
        rootEntities: [],
        timestampMs: Date.now(),
        operationId: ctx.operationId,
        targetContextGraphId: result.contextGraphError ? undefined : broadcastCgId,
        subGraphName: request.subGraphName,
        keepRootCopyOnLabel: true,
        contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
        assertionVersion: graphScope.assertionVersion,
        publicTripleCount: seal.publicTripleCount,
        ...(snapshotPrivateRoot ? { privateMerkleRoot: snapshotPrivateRoot } : {}),
        privateTripleCount: seal.privateTripleCount,
        accessPolicy: result.accessPolicy ?? 'ownerOnly',
        allowedPeers: result.allowedPeers ?? [],
      };
      const topic = contextGraphFinalizationTopic(request.contextGraphId);
      await announceOnChainChange(agent, {
        topic, encode: () => encodeFinalizationMessage(msg), asset: graphScope.ual, onChain: result.onChainResult,
        sent: () => log.info(ctx, `Broadcast queued finalization for ${result.ual} to ${topic}${broadcastCgId ? ` (contextGraph=${broadcastCgId})` : ''}`),
        failed: () => log.warn(ctx, `No peers subscribed to ${topic} yet`),
      });
      ended('finalizationGossip');
    }
    await required(() => publisher.clearSwmShareComplete(
      request.contextGraphId, request.name, agentAddress, request.subGraphName,
    ), `Failed to clear swmShareComplete after queued publish of <${lifecycleUri}>`, 'shareMarkerClear');
  }
  // Records the durable obligation without awaiting private catalog placement. Called for tentative results too.
  await services.observeConfirmedCatalog({
    status: result.status,
    catalogObligationRequired: request.catalogObligationRequired,
    confirmedTransaction: result.onChainResult,
    contextGraphId: request.contextGraphId,
    subGraphName: request.subGraphName,
    assertionCoordinate: request.name,
    shareOperationId: request.shareOperationId,
    seal, assertionUri, ctx, publicationLabel: 'queued publish',
  });
  ended('catalogObserver');
  // Override any upstream marker: only this complete queued lifecycle can certify its tail.
  if (result.status === 'confirmed' && result.onChainResult && complete) {
    return { ...result, status: 'confirmed', onChainResult: result.onChainResult, localFinalizationComplete: true };
  }
  return { ...result, localFinalizationComplete: undefined };
}

/**
 * For a transaction the queue recovers after the asset was shared anew: note what is published, and keep newer content.
 * Without the note, that content would be shared with the number of this publish. For a caller that holds the lifecycle
 * lock. Returns false when the asset is recorded with another version or was made anew, and for a publish without a
 * job, which `late-publish-record.ts` marks itself.
 */
export async function noteVersionBesideNewerContent(
  agent: DKGAgent, { walletId, request }: Pick<AsyncKnowledgeAssetVmPublishRecoveryInput, 'walletId' | 'request'>,
  recovered: { readonly localUal: string; readonly reservedKaId: bigint; readonly materialization: { readonly merkleRoot: string } },
): Promise<boolean> {
  if (walletId === WALLET_ID_WITHOUT_JOB) return false;
  const bare = (root?: string | null) => root?.trim().toLowerCase().replace(/^0x/, '') || undefined;
  const { contextGraphId, name, subGraphName, agentAddress } = request;
  const history = await agent.assertion.history(contextGraphId, name, { ...(agentAddress ? { agentAddress } : {}), subGraphName });
  if (!history || history.reservedUal !== request.kaUal || bare(history.vmCurrentAssertion) !== bare(request.vmCurrentAssertion)) return false;
  const { merkleRoot } = recovered.materialization;
  const isSame = history.state === 'promoted' && [history.swmCurrentAssertion, history.wmCurrentAssertion ?? merkleRoot]
    .every((root) => bare(root) === bare(merkleRoot));
  await agent['publishedNamedKaVmLifecycleWriter']({
    contextGraphId, name, subGraphName, agentAddress: history.agentAddress, publishedUal: recovered.localUal,
    packedKaId: recovered.reservedKaId, merkleRoot, priorAssertion: request.vmCurrentAssertion, besideNewerContent: !isSame,
  });
  return true;
}
