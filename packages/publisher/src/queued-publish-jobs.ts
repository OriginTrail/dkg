// SPDX-License-Identifier: Apache-2.0
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { DEFAULT_CONTROL_GRAPH_URI, knowledgeAssetVmPublishLifecycleKey } from './async-lift-control-plane.js';
import { LiftJobPendingChainProofError } from './async-lift-publisher-types.js';
import { hasAutomaticRecoveryExit, isHeldForChainProof } from './async-lift-retry-disposition.js';
import { isFailedJob, isKnowledgeAssetVmPublishJobRequest } from './async-lift-publisher-utils.js';
import type { KnowledgeAssetVmPublishRequest, PersistedLiftJob } from './lift-job.js';
import { LiftJobStoreSelectors } from './lift-job-store-selectors.js';
import { awaitLocalRepair } from './local-repair-pause.js';

type PublishedName = Pick<KnowledgeAssetVmPublishRequest, 'contextGraphId' | 'name' | 'subGraphName'> & { readonly agentAddress: string };

/** Every job, in any state, that publishes this asset. */
export async function readPublishJobs(store: TripleStore, asset: PublishedName, source: string): Promise<PersistedLiftJob[]> {
  const jobs = new LiftJobStoreSelectors(store, DEFAULT_CONTROL_GRAPH_URI, job => job);
  // A request that names no author is for the default agent.
  const keys = [asset.agentAddress, undefined].map(agentAddress => knowledgeAssetVmPublishLifecycleKey({ ...asset, agentAddress }));
  return (await Promise.all(keys.map(key => jobs.vmPublishCandidates(key, { source })))).flat();
}

/** Has this job a transaction out whose fate the queue does not know? */
const hasOpenTransaction = (job: PersistedLiftJob): boolean =>
  isFailedJob(job) ? isHeldForChainProof(job) : job.status === 'broadcast' || job.status === 'included';

/** The queued publishes of the asset that have such a transaction, with what they carry and when it was sent. */
export async function readOpenQueuedTransactions(
  store: TripleStore, asset: PublishedName,
): Promise<{ readonly jobId: string; readonly merkleRoot?: string; readonly sentAtMs: number }[]> {
  const open = (await readPublishJobs(store, asset, 'publisher.newContent.queuedJobs')).filter(hasOpenTransaction);
  // The caller has new content for the asset, which waits for these.
  for (const { jobId } of open) awaitLocalRepair(store, jobId);
  return open.map(job => ({
    jobId: job.jobId,
    merkleRoot: isKnowledgeAssetVmPublishJobRequest(job.request) ? job.request.knowledgeAssetVmPublish.sealMerkleRoot : undefined,
    // Not the time of the last change: the queue looks at a held job again and again.
    sentAtMs: job.timestamps.broadcastAt ?? job.timestamps.acceptedAt,
  }));
}

/** Has a queued publish of this version of the asset such a transaction? The asset is known by its UAL alone. */
export async function hasOpenQueuedTransaction(
  store: TripleStore, asset: Pick<KnowledgeAssetVmPublishRequest, 'contextGraphId'> & { readonly kaUal: string; readonly merkleRoot: string },
): Promise<boolean> {
  const jobs = new LiftJobStoreSelectors(store, DEFAULT_CONTROL_GRAPH_URI, job => job);
  const bare = (root?: string) => root?.toLowerCase().replace(/^0x/, '');
  for (const status of ['broadcast', 'included', 'failed'] as const) {
    const ofGraph = await jobs.list({ status, contextGraphId: asset.contextGraphId }, { source: 'publisher.vmRefresh.queuedJobs' });
    if (ofGraph.filter(hasOpenTransaction).some(({ request }) => isKnowledgeAssetVmPublishJobRequest(request)
      && request.knowledgeAssetVmPublish.kaUal === asset.kaUal
      && bare(request.knowledgeAssetVmPublish.sealMerkleRoot) === bare(asset.merkleRoot))) return true;
  }
  return false;
}

/**
 * For a publish that has no job itself: throws while a queued publish of the
 * same version has a transaction out whose fate is open, because a second one
 * would pay for the same content again.
 */
export async function refuseBesideQueuedTransaction(
  store: TripleStore, asset: PublishedName, assertionVersion: string | number | bigint,
): Promise<void> {
  for (const job of await readPublishJobs(store, asset, 'publisher.directPublish.queuedJobs')) {
    const request = isKnowledgeAssetVmPublishJobRequest(job.request) ? job.request.knowledgeAssetVmPublish : undefined;
    if (BigInt(request?.assertionVersion ?? 0) !== BigInt(assertionVersion)) continue;
    if (!hasOpenTransaction(job)) continue;
    awaitLocalRepair(store, job.jobId);
    throw new LiftJobPendingChainProofError(
      `The queued publish ${job.jobId} of "${asset.name}" has sent a transaction that is not settled yet. No second transaction `
        + 'was sent. The job records the asset as published once the chain confirms it; GET /api/publisher/job shows its state.'
        + (isFailedJob(job) ? ' If the transaction was dropped, the job can stay held: look the transaction up on chain, then remove '
          + `the job with "dkg publisher clear-job ${job.jobId} --allow-pending-transaction".` : ''),
      job.jobId, !isFailedJob(job) || hasAutomaticRecoveryExit(job),
    );
  }
}
