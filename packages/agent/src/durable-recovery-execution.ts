// SPDX-License-Identifier: Apache-2.0
import type { DurableRecoveryHost } from './durable-recovery-host.js';
import { type DurableRecoveryAuthority } from './durable-recovery-authority.js';
import type { ExactBatchStreamOutcome } from './sync/requester/exact-recovery-transport.js';
import { type OperationContext } from '@origintrail-official/dkg-core';
import { type ChallengePinnedGraphScopedAsset } from './sync/requester/graph-scoped-materialization.js';
import { type PhaseCallback } from '@origintrail-official/dkg-publisher';
import { exactAssetUalsForSelection } from './sync/exact-assets.js';
import { type ExactAssetResponderCapability } from './sync/requester/durable-sync.js';
import {
  mergeExactAssetResponderCapability, mergeExactDurableFetchDisposition, mergeExactExchangeInterruption,
  type ExactDurableFetchDisposition, type ExactExchangeInterruption,
} from './sync/requester/exact-durable-fetch.js';
import { DurableSyncAdmissionBoundary } from './sync/requester/admission-boundary.js';
import { resolveSyncAgentsMeta } from './sync/agents-meta-policy.js';
import { runOrderedContextGraphSyncs } from './sync/requester/ordered-sync.js';

import { createDurableSyncAccumulator, durableSyncAccumulatorHasPeerTransportFailure, durableSyncAccumulatorFromResult, finalizeDurableSyncCompletion, markDurableTerminalBoundary, mergeDurableSyncAccumulatorInto, recordDurableSyncDiagnostics, type DurableSyncAccumulator } from './sync/durable-progress.js';
import { orderContextGraphIdsByPriority } from './sync/policy.js';

import { runAdmittedDurableGraph } from './durable-recovery-graph.js';
import type { DurableRecoveryOptions, AdmittedDurableSyncResult } from './durable-recovery-types.js';
import { runSyncSingleFlight } from './sync-single-flight.js';
import { createDurableGraphScheduler, durableSyncSingleFlightKey, reportDurableDeferral, DURABLE_RECOVERY_HARD_TIMEOUT_MS } from './durable-recovery-scheduling.js';

export interface DurableRecoveryRequest {
  readonly host: DurableRecoveryHost;
  readonly authority: DurableRecoveryAuthority;
  readonly ctx: OperationContext;
  readonly remotePeerId: string;
  readonly contextGraphIds: string[];
  readonly onPhase?: PhaseCallback;
  readonly onAccessDenied?: (contextGraphId: string) => void;
  readonly sinceBatchIdFor?: (contextGraphId: string) => string | undefined;
  readonly options?: DurableRecoveryOptions;
  /** The caller's own boundary for this one operation: it says how far admission let it go, also when it throws. */
  readonly admission?: DurableSyncAdmissionBoundary;
}

/** Named internal request keeps operation-owned authority outside SDK options. */
export async function runDurableRecovery(request: DurableRecoveryRequest): Promise<AdmittedDurableSyncResult> {
  const { host, authority, ctx, remotePeerId, contextGraphIds, onPhase, onAccessDenied, sinceBatchIdFor, options } = request;

  // With its caller's boundary an operation is that caller's alone. Without one, equal operations may share one run.
  const callerOwnsAdmission = request.admission !== undefined;
  const admission = request.admission ?? new DurableSyncAdmissionBoundary();
  const syncAgentsMeta = resolveSyncAgentsMeta(host.policy().syncAgentsMeta, process.env.DKG_SYNC_AGENTS_META);
  const stopOnBackoffWorthyFailure = options?.stopOnBackoffWorthyFailure;
  const exactAssetFetchPolicy = options?.exactAssetFetchPolicy;
  const exactAssetSelection = exactAssetFetchPolicy?.selection;
  const exactAssetUals = exactAssetSelection === undefined
    ? undefined
    : exactAssetUalsForSelection(exactAssetSelection);
  const extendedRecovery = exactAssetUals !== undefined
    || options?.settlementSliceTimeoutMs !== undefined;
  const scheduler = createDurableGraphScheduler({ host, ctx, remotePeerId, admission, options,
    exactRecovery: exactAssetUals !== undefined, extendedRecovery,
    maximumTimeoutMs: extendedRecovery ? DURABLE_RECOVERY_HARD_TIMEOUT_MS : undefined });
  const { operation: operationBoundary, graphOptions } = scheduler;
  const { fetchTimeoutMs, authenticationTimeoutMs } = graphOptions;
  const orderedContextGraphIds = orderContextGraphIdsByPriority(
    contextGraphIds,
    host.policy().syncContextGraphPriorities,
  );
  let exactFetchDisposition: ExactDurableFetchDisposition | undefined;
  let exactResponderCapability: ExactAssetResponderCapability | undefined;
  const authenticatedExactAssets: ChallengePinnedGraphScopedAsset[] = [];
  const committedExactAssetUals: string[] = [];
  // What the stream established about this peer for one graph. A run over
  // several graphs has no single answer, so it reports none.
  let exactStreamOutcome: ExactBatchStreamOutcome | undefined;
  let exactExchangeInterruption: ExactExchangeInterruption | undefined;
  const markExactFetchIncomplete = () => {
    if (exactAssetUals === undefined) return;
    exactFetchDisposition = mergeExactDurableFetchDisposition(
      exactFetchDisposition,
      'incomplete',
    );
  };
  const runSync = async (): Promise<AdmittedDurableSyncResult> => {
    const accumulator = await runOrderedContextGraphSyncs<DurableSyncAccumulator>({
      work: orderedContextGraphIds.map((contextGraphId) => ({
        contextGraphId,
        lane: 'durable' as const,
        operationId: `durable:${contextGraphId}:${remotePeerId.slice(-8)}`,
        run: async (remainingContextGraphs) => {
          const detailed = await runAdmittedDurableGraph({
            host, authority, ctx, remotePeerId, contextGraphId, remainingContextGraphs,
            options: { ...graphOptions, onPhase, onAccessDenied, sinceBatchIdFor,
              exactAssetFetchPolicy, exactRecoveryTransportMode: options?.exactRecoveryTransportMode,
              maxBusyRetries: options?.maxBusyRetries, memberBatch: options?.memberBatch,
            },
          });
          if (detailed.exactFetchDisposition !== undefined) {
            exactFetchDisposition = mergeExactDurableFetchDisposition(
              exactFetchDisposition,
              detailed.exactFetchDisposition,
            );
          }
          exactResponderCapability = mergeExactAssetResponderCapability(
            exactResponderCapability,
            detailed.exactResponderCapability,
          );
          exactExchangeInterruption = mergeExactExchangeInterruption(
            exactExchangeInterruption,
            detailed.exactExchangeInterruption,
          );
          if (detailed.authenticatedExactAssets !== undefined) {
            authenticatedExactAssets.push(...detailed.authenticatedExactAssets);
          }
          if (detailed.committedExactAssetUals !== undefined) {
            committedExactAssetUals.push(...detailed.committedExactAssetUals);
          }
          if (orderedContextGraphIds.length === 1) exactStreamOutcome = detailed.exactStreamOutcome;
          return durableSyncAccumulatorFromResult(detailed.result);
        },
      })),
      priorities: host.policy().syncContextGraphPriorities,
      emptyResult: createDurableSyncAccumulator,
      runWithAdmission: async (item, work) => {
        try {
          return await scheduler.runGraph(item.contextGraphId, work);
        } catch (error) {
          if (!operationBoundary.signal?.aborted) throw error;
          markExactFetchIncomplete();
          return markDurableTerminalBoundary(createDurableSyncAccumulator(), false);
        }
      },
      merge: mergeDurableSyncAccumulatorInto,
      markDeferred: (summary) => {
        admission.defer();
        markExactFetchIncomplete();
        recordDurableSyncDiagnostics(summary, { deferredBackpressure: 1 });
        return markDurableTerminalBoundary(summary, false);
      },
      // Preserve already-merged progress, but record that cancellation left
      // requested Context Graphs unvisited so the aggregate cannot finalize
      // as complete.
      markSkipped: (summary) => {
        markExactFetchIncomplete();
        return markDurableTerminalBoundary(summary, false);
      },
      shouldContinue: () => !operationBoundary.signal?.aborted,
      // One CG's backoff-worthy round stays in the merged summary (its
      // terminal boundary is false, so the aggregate cannot finalize
      // complete, and the peer is not stamped fresh) while the remaining
      // CGs still get their turn. Only peer-never-responded rounds may
      // stop the batch, via the ordered fanout's consecutive-failure guard.
      isPeerTransportFailure: (part) => Boolean(
        stopOnBackoffWorthyFailure
        && durableSyncAccumulatorHasPeerTransportFailure(part),
      ),
      onDeferred: (item, error) => reportDurableDeferral(host, ctx, item.contextGraphId, error),
    });
    return {
      admission: admission.snapshot(),
      result: finalizeDurableSyncCompletion(accumulator),
      ...(exactFetchDisposition ? { exactFetchDisposition } : {}),
      ...(exactResponderCapability ? { exactResponderCapability } : {}),
      ...(authenticatedExactAssets.length === 0
        ? {}
        : { authenticatedExactAssets: Object.freeze([...authenticatedExactAssets]) }),
      ...(committedExactAssetUals.length === 0
        ? {}
        : { committedExactAssetUals: Object.freeze([...committedExactAssetUals]) }),
      ...(exactStreamOutcome === undefined ? {} : { exactStreamOutcome }),
      ...(exactExchangeInterruption === undefined ? {} : { exactExchangeInterruption }),
    };
  };

  const singleFlightKey = durableSyncSingleFlightKey({
    remotePeerId,
    contextGraphIds: orderedContextGraphIds,
    stopOnBackoffWorthyFailure,
    fetchTimeoutMs,
    authenticationTimeoutMs,
    syncAgentsMeta,
    hasPhaseCallback: Boolean(onPhase),
    hasAtomicCommitCallback: Boolean(options?.onAtomicCommitStarted),
    callerOwnsAdmission,
    hasAccessDeniedCallback: Boolean(onAccessDenied),
    hasSinceBatchIdResolver: Boolean(sinceBatchIdFor),
    hasSignal: Boolean(operationBoundary.signal),
    hasCurrentFence: Boolean(options?.isCurrent),
    hasChallengePinnedSelection: exactAssetSelection?.kind === 'challenge-pinned',
    hasForcedFreshExactSession: exactAssetFetchPolicy?.kind === 'vm-update-refresh',
    hasRecoveryAuthorityOwner: authority.coalescing === 'owner-only',
    exactAssetUals,
    settlementSliceTimeoutMs: options?.settlementSliceTimeoutMs,
    exactRecoveryTransportMode: options?.exactRecoveryTransportMode,
    priority: options?.priority,
  });
  const runWithinBoundary = async () => {
    try {
      return await runSync();
    } finally {
      operationBoundary.dispose();
    }
  };
  return singleFlightKey
    ? runSyncSingleFlight(host.owner, singleFlightKey, runWithinBoundary, {
      scope: 'durable',
      source: options?.source,
    })
    : runWithinBoundary();
}
