// SPDX-License-Identifier: Apache-2.0

import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, contextGraphFinalizationTopic, encodeFinalizationMessage,
  type AssertionSeal, type FinalizationMessageMsg, type Logger, type OperationContext,
  type GraphKnowledgeAssetScope, contextGraphAssertionUri, assertionLifecycleUri,
} from '@origintrail-official/dkg-core';
import {
  type AsyncKnowledgeAssetVmPublishExecutionResult, type DKGPublisher,
  type LiftJobTailStep, type LiftJobTailStepObserver, type PublishResult,
} from '@origintrail-official/dkg-publisher';
import type { SharedMemoryGraphScope } from '@origintrail-official/dkg-storage';
import type { ConfirmedCatalogObligationInputV1 } from './confirmed-catalog-obligation-error.js';
import { rememberQueuedPredecessor } from './internal/staged-update-retirement.js';
import type { DKGAgent } from './dkg-agent.js';
import type {
  GraphScopedKnowledgeAssetVmPublishRequest, planKnowledgeAssetVmPublication,
} from './internal/knowledge-asset-vm-publish-request.js';

/** The local confirmed publisher has already written VM and drained this exact SWM root. */
export async function retireLegacySwmAfterConfirmedLocalPublish(
  agent: Pick<FinalizationAgentCapabilities, 'retireLegacySwmAfterVerifiedVmTwin'>,
  log: Pick<Logger, 'warn'>,
  contextGraphId: string,
  kaUal: string,
  assertionVersion: string,
  subGraphName: string | undefined,
  ctx: OperationContext,
  confirmedSeal?: AssertionSeal,
): Promise<boolean> {
  try {
    await agent.retireLegacySwmAfterVerifiedVmTwin({
      contextGraphId,
      kaUal,
      assertionVersion,
      subGraphName,
      ...(confirmedSeal ? { confirmedSeal } : {}),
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

interface QueuedPublishFinalizationContext {
  readonly graphScope: GraphKnowledgeAssetScope;
  readonly request: GraphScopedKnowledgeAssetVmPublishRequest;
  readonly seal: AssertionSeal;
  readonly result: PublishResult;
  readonly operationPlan: ReturnType<typeof planKnowledgeAssetVmPublication>;
  /** Captured before execution; lifecycle ownership can differ from the UAL author. */
  readonly effectiveAuthor: string;
  readonly targetMetaGraphUri?: string;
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
  readonly store: DKGAgent['store'];
  readonly gossip: Pick<DKGAgent['gossip'], 'publish'>;
};

/** Existing capabilities only: the phase owns their arguments, order, and failure handling. */
interface QueuedPublishFinalizationServices {
  readonly agent: FinalizationAgentCapabilities;
  readonly cleanup: { clear<T>(run: (beforeMutation: () => void) => Promise<T>): Promise<T> };
  readonly publisher: Pick<DKGPublisher, 'clearPublishedKnowledgeAssetSwm' | 'clearRemainingSharedMemory'
    | 'withCurrentPublishedShare' | 'stampQueuedPublication' | 'clearConfirmedShareMarker'>;
  readonly log: Pick<Logger, 'warn' | 'info'>;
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
    snapshotPrivateRoot, queuedOnChainContextGraphId, onChainCapable, ctx,
  } = context;
  // Leaf writers must retain the captured author rather than re-read a mutable default.
  const request = { ...originalRequest, agentAddress };
  const { graphScope } = context;
  let target = { contextGraphId: request.contextGraphId, name: request.name, agentAddress,
    subGraphName: request.subGraphName, graphScope, shareOperationId: request.shareOperationId,
    targetMetaGraphUri: context.targetMetaGraphUri };
  const assertionUri = contextGraphAssertionUri(request.contextGraphId, agentAddress, request.name, request.subGraphName);
  const lifecycleUri = assertionLifecycleUri(request.contextGraphId, agentAddress, request.name, request.subGraphName);
  const packedKaId = (BigInt(graphScope.agentAddress) << 96n) | BigInt(graphScope.kaNumber);
  const sharedMemoryScope: SharedMemoryGraphScope = {
    kind: 'named-lifecycle',
    identity: { agentAddress: graphScope.agentAddress, kaNumber: BigInt(graphScope.kaNumber) },
  };
  const { agent, log, publisher } = services;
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
    let admitted = false;
    const cleanup = await required(async () => {
      // Each grace wait ends before we acquire any writer lock.
      // A replacement owns its graph. Only clear under both locks after checking
      // the durable claim and head, without re-entering the per-KA lock.
      let cleared = true;
      await services.cleanup.clear(beforeMutation => publisher.withCurrentPublishedShare(target, async alias => {
        beforeMutation();
        admitted = true;
        cleared = await publisher.clearPublishedKnowledgeAssetSwm(
          request.contextGraphId, sharedMemoryScope, request.subGraphName, ctx, graphScope.ual,
        );
        if (cleared && alias) target = { ...target, shareOperationId: alias };
      }));
      return cleared === true;
    }, `Failed to clear published SWM graph after confirmed queued ${operationLabel} of <${lifecycleUri}>`,
    'publishedGraphClear');
    // A thrown clear skips retirement; an incomplete clear still attempts its best-effort admission.
    if (admitted && cleanup !== 'failed') {
      await required(() => retireLegacySwmAfterConfirmedLocalPublish(
        agent, log, request.contextGraphId, graphScope.ual, graphScope.assertionVersion, request.subGraphName, ctx, seal,
      ), 'Failed to retire the legacy SWM boundary after confirmed local VM publish', 'legacySwmRetire');
    }
    if (request.clearSharedMemoryAfter === true) {
      let swept = false;
      const sweep = await required(() => services.cleanup.clear(beforeMutation => publisher.withCurrentPublishedShare(target, async () => {
        beforeMutation();
        await publisher.clearRemainingSharedMemory(request.contextGraphId, request.subGraphName, ctx);
        swept = true;
      })), `Failed to clear remaining SWM after confirmed queued publish of <${lifecycleUri}>`, 'remainingSwmClear');
      if (!swept && sweep === 'completed') {
        log.warn(ctx, `Skipped the requested SWM sweep for <${lifecycleUri}> to preserve a replacement share. Other shares were retained.`);
      }
    }
    const priorAssertion = operationPlan.kind === 'update' ? operationPlan.vmCurrentAssertion : undefined;
    const stamp: Parameters<DKGPublisher['stampQueuedPublication']>[3] = async (preserveDraft, newerRoot, inheritedRoots, retirement) => {
      if (retirement === 'defer') {
        await rememberQueuedPredecessor(agent.store, {
          target, root: request.sealMerkleRoot, prior: priorAssertion, publishedUal: result.ual,
        });
      }
      await agent._stampQueuedKnowledgeAssetVmPublishedLifecycle(request, result.ual, {
        consumeSwmPointer: !preserveDraft, ...(inheritedRoots ? { inheritedRoots } : {}),
        packedKaId: packedKaId ?? seal.reservedKaId ?? result.onChainResult?.kaId ?? result.kaId,
        priorAssertion, ...(newerRoot ? { merkleRoot: newerRoot, retireOvertakenShare: retirement === 'retire' } : {}), preserveDraft,
      });
    };
    await required(() => publisher.stampQueuedPublication(target, request.sealMerkleRoot, priorAssertion, stamp),
      `Failed to stamp queued VM lifecycle marker for <${lifecycleUri}>`, 'lifecycleStamp');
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
      try {
        await agent.gossip.publish(topic, encodeFinalizationMessage(msg));
        log.info(ctx, `Broadcast queued finalization for ${result.ual} to ${topic}${broadcastCgId ? ` (contextGraph=${broadcastCgId})` : ''}`);
      } catch {
        log.warn(ctx, `No peers subscribed to ${topic} yet`);
      }
      ended('finalizationGossip');
    }
    await required(() => publisher.clearConfirmedShareMarker(target), `Failed to clear swmShareComplete after queued publish of <${lifecycleUri}>`, 'shareMarkerClear');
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
