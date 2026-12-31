// daemon/context-graph-catchup-job.ts
//
// The catch-up job behind a Context Graph subscription: mint it, run the
// catch-up, classify the result and persist readiness. One job per call; it
// knows nothing of the jobs before or after it. The subscribe route starts one
// per subscribe call, and the readiness repeat (`context-graph-readiness-repeat.ts`)
// follows a job through `settled` and starts the next one when it has to.

import type {
  DKGAgent,
} from '@origintrail-official/dkg-agent';
import { DKGEvent } from '@origintrail-official/dkg-core';
import {
  classifyNameHashOnlyCatchup,
  type ContextGraphReadinessStore,
} from '../context-graph-readiness.js';
import { classifyAndCommitContextGraphCatchup } from '../context-graph-catchup-readiness-owner.js';
import {
  beginWalkCatchupJob, recordTerminalOnce, releaseCatchupJob, recordSyntheticCatchupJob,
} from './catchup-telemetry.js';
import { activateCatchupLane } from './context-graph-catchup-lane-activation.js';
import { daemonState, DEBUG_SYNC_TRACE } from './state.js';
import type { CatchupJob, CatchupTracker } from './types.js';

import type { AllowedContextGraphSubscriptionAuthority } from './context-graph-subscription-admission.js';

export interface ContextGraphCatchupJobInput {
  readonly agent: DKGAgent;
  readonly store: Partial<ContextGraphReadinessStore>;
  readonly catchupTracker: CatchupTracker;
  readonly contextGraphId: string;
  readonly includeSharedMemory: boolean;
  readonly callerAgentAddress: string | undefined;
  /** The admission decision this job runs under; always `allowed`. */
  readonly admissionAuthority: AllowedContextGraphSubscriptionAuthority;
}

export interface StartedContextGraphCatchupJob {
  readonly job: CatchupJob;
  /** Settles once the job has its terminal status and record; never rejects. */
  readonly settled: Promise<void>;
}

/** What the admission proved of a graph that is registered on chain and public; the graph's definition can be taken from the chain then. */
export function registeredPublicProof(
  authority: AllowedContextGraphSubscriptionAuthority,
  contextGraphId: string,
): { contextGraphId: string; onChainId: string } | undefined {
  return authority.source === 'registered-chain' && authority.reason === 'chain-public' && authority.onChainId !== undefined
    ? { contextGraphId, onChainId: authority.onChainId.toString(10) }
    : undefined;
}

/**
 * Mint one catch-up job and start it detached. Synchronous up to the mint, so
 * a caller that checked `daemonState.catchupAcceptingJobs` without awaiting
 * since cannot mint during shutdown.
 */
export function startContextGraphCatchupJob(
  input: ContextGraphCatchupJobInput,
): StartedContextGraphCatchupJob {
  const { agent, catchupTracker, contextGraphId } = input;
  const store = input.store;
  const shouldSyncSharedMemory = input.includeSharedMemory;
  const readAuthority = input.admissionAuthority;

  const jobId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const job: CatchupJob = {
    jobId,
    contextGraphId,
    includeWorkspace: shouldSyncSharedMemory,
    status: "queued",
    queuedAt: Date.now(),
  };
  catchupTracker.jobs.set(jobId, job);
  catchupTracker.latestByContextGraph.set(contextGraphId, jobId);

  while (catchupTracker.jobs.size > 100) {
    let oldestId: string | undefined;
    let oldestQueuedAt = Number.POSITIVE_INFINITY;
    for (const [id, entry] of catchupTracker.jobs.entries()) {
      if (entry.queuedAt < oldestQueuedAt) {
        oldestQueuedAt = entry.queuedAt;
        oldestId = id;
      }
    }
    if (!oldestId) break;
    const removed = catchupTracker.jobs.get(oldestId);
    catchupTracker.jobs.delete(oldestId);
    if (
      removed &&
      catchupTracker.latestByContextGraph.get(removed.contextGraphId) === oldestId
    ) {
      catchupTracker.latestByContextGraph.delete(removed.contextGraphId);
    }
  }

  const jobContextGraphId = contextGraphId;
  const settled = runWalkCatchupJob(job, async () => {
    if (DEBUG_SYNC_TRACE) console.log(`[catchup] job=${jobId} contextGraph=${jobContextGraphId} started`);
    let targetContextGraphId = jobContextGraphId;
    const trace = (id: string, stage: string, ms: number) => {
      if (DEBUG_SYNC_TRACE) console.log(`[catchup] job=${jobId} contextGraph=${id} stage=${stage} tookMs=${Math.round(ms)}`);
    };
    // The first subscribe may activate the catalog receiver before its
    // finalized public policy is accepted. That transition's one-shot
    // metadata pull then declines, while subsequent catch-up retries skip
    // legacy durable sync and cannot acquire the graph declaration.
    // Retry the policy-gated public metadata pull for every explicit
    // catch-up; it is a cheap no-op once the declaration is confirmed.
    const pullMetadata = async (id: string) => {
      if (typeof agent.bootstrapRfc64CatalogContextGraphMetadataFromPeersV1 !== 'function') return undefined;
      return agent.bootstrapRfc64CatalogContextGraphMetadataFromPeersV1(
        id,
        undefined,
        registeredPublicProof(readAuthority, id),
      ).catch(() => undefined);
    };
    const walk = async (id: string) => {
      if (shouldSyncSharedMemory) activateCatchupLane(agent, id, ms => trace(id, 'receiver-selection', ms));
      const start = performance.now();
      const metadata = await pullMetadata(id);
      const ready = performance.now();
      trace(id, 'metadata', ready - start);
      try {
        return { metadata, result: await daemonState.catchupRunner!.run({
          contextGraphId: id, includeSharedMemory: shouldSyncSharedMemory,
        }) };
      } finally {
        trace(id, 'first-walk', performance.now() - ready);
      }
    };
    let { metadata: metadataPull, result } = await walk(targetContextGraphId);
    // The name hash may have been resolved to its verified cleartext id
    // while this job ran; the graph syncs only under that id, so continue
    // there. Still one job with one terminal status.
    const resolvedContextGraphId = agent.resolveContextGraphIdAlias?.(targetContextGraphId);
    if (resolvedContextGraphId) {
      targetContextGraphId = resolvedContextGraphId;
      job.resolvedContextGraphId = resolvedContextGraphId;
      catchupTracker.latestByContextGraph.set(resolvedContextGraphId, jobId);
      ({ metadata: metadataPull, result } = await walk(targetContextGraphId));
    }
    // The pull asks only the peers connected when it starts. The peer that
    // holds the declaration can be away just then, for instance while a
    // relayed connection that reached its time limit reconnects, and back
    // long before the run above ends. Ask the peers connected now once
    // more; otherwise this job can report the graph synced while every
    // local write to it is refused as an unknown graph. A job that local
    // backpressure deferred runs again, and pulls at its start then.
    if (
      (metadataPull === 'not-found' || metadataPull === 'no-connected-peers')
      && !(result.deferredBackpressure > 0)
    ) {
      await pullMetadata(targetContextGraphId);
    }
    // The run's inactivity flag is job state (set below), not part of the
    // run summary that the catch-up status view publishes.
    const { selectedLaneFoundInactive: runFoundSelectedLaneInactive, ...runSummary } = result;
    job.result = runSummary;
    // Nothing a peer returns for a name-hash id can count: holders key the
    // graph by its cleartext id. Say what is missing instead of asking the
    // operator to retry, and leave readiness state untouched.
    const hashOnly = classifyNameHashOnlyCatchup(
      agent.describeContextGraphIdentity?.(targetContextGraphId),
    );
    // Inactivity belongs to this completed run, even if another job ran meanwhile.
    if (shouldSyncSharedMemory && !hashOnly && runFoundSelectedLaneInactive === true) {
      job.selectedLaneFoundInactive = true;
    }
    if (hashOnly) {
      job.status = hashOnly.jobStatus;
      job.error = hashOnly.error;
    // Local scheduler pressure cut the round short. An incomplete round has
    // no readiness to inspect and must never finalize the subscription, so
    // short-circuit the whole classification path and report a distinct
    // retryable status. A remote denial still wins: waiting for local
    // capacity will never clear it.
    } else if (result.deferredBackpressure > 0 && !result.denied) {
      job.status = "deferred";
      job.error = "Sync deferred by local scheduler backpressure; retry when capacity is available.";
      if (DEBUG_SYNC_TRACE) console.log(`[catchup] job=${jobId} contextGraph=${targetContextGraphId} deferred by local scheduler: ${result.deferredBackpressure}`);
    } else {
      const classification = await classifyAndCommitContextGraphCatchup({
        agent, store, contextGraphId: targetContextGraphId,
        callerAgentAddress: input.callerAgentAddress,
        result, includeSharedMemory: shouldSyncSharedMemory,
        admissionAuthority: readAuthority,
      });

      job.durablePlane = classification.durablePlane;
      job.status = classification.jobStatus;
      job.error = classification.error;
      // The first subscribe can legitimately race ahead of metadata and
      // the on-chain binding. Its eager RFC-64 responsibility pass then
      // fails closed because accessPolicy is still unknown. Re-run the
      // lifecycle decision after catch-up has installed authoritative
      // metadata, before exposing a terminal job: otherwise an always-on
      // subscription can be fully synced while remaining absent from the
      // default catalog responsibility/status surface until restart.
      await agent.reconcileRfc64CatalogResponsibilityV1(targetContextGraphId);
      if (classification.eventPayload) {
        agent.eventBus?.emit?.(DKGEvent.PROJECT_SYNCED, {
          contextGraphId: targetContextGraphId,
          ...classification.eventPayload,
        });
      }

      // Denial took precedence above, but a denied-yet-still-deferred round
      // is likewise incomplete: never let it settle as a successful "done".
      if (job.status === "done" && result.deferredBackpressure > 0) {
        job.status = "deferred";
        job.error = "Sync deferred by local scheduler backpressure; retry when capacity is available.";
      }
    }

    if (DEBUG_SYNC_TRACE) {
      if (job.status === 'denied') {
        console.log(`[catchup] job=${jobId} contextGraph=${targetContextGraphId} denied by remote peer(s): ${result.deniedPeers}`);
      }
      console.log(
        `[catchup] job=${jobId} contextGraph=${targetContextGraphId} status=${job.status} ` +
          `peers=${result.peersTried}/${result.syncCapablePeers} ` +
          `connected=${result.totalPeers ?? result.connectedPeers} ` +
          `data=${result.dataSynced} swm=${result.sharedMemorySynced} denied=${result.denied}`,
      );
    }
  });
  return { job, settled };
}


/** Retain the complete walk lifetime for shutdown; terminal accounting and release cannot be separated. */
function runWalkCatchupJob(job: CatchupJob, work: () => Promise<void>): Promise<void> {
  const entry = beginWalkCatchupJob(job);
  const task = (async () => {
    try {
      job.status = "running";
      job.startedAt = Date.now();
      await work();
    }
    catch (error) {
      job.error = error instanceof Error ? error.message : String(error);
      job.status = 'failed';
      if (DEBUG_SYNC_TRACE) console.log(`[catchup] job=${job.jobId} contextGraph=${job.contextGraphId} threw: ${job.error}`);
    } finally {
      job.finishedAt = Date.now();
      recordTerminalOnce(entry);
      releaseCatchupJob(entry);
    }
  })();
  entry.task = task;
  return task;
}

/** Called synchronously inside the route's already-guarded, await-free mint window. */
export function createSyntheticCatchupJob(tracker: CatchupTracker,
  input: Pick<CatchupJob, 'contextGraphId' | 'includeWorkspace' | 'durablePlane'>): CatchupJob {
  const now = Date.now();
  const job: CatchupJob = { ...input, jobId: `${now.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    status: 'done', queuedAt: now, startedAt: now, finishedAt: now };
  tracker.jobs.set(job.jobId, job);
  tracker.latestByContextGraph.set(job.contextGraphId, job.jobId);
  recordSyntheticCatchupJob(job);
  return job;
}
