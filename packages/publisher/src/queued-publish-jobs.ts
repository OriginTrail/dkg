// SPDX-License-Identifier: Apache-2.0
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { CONTROL_PAYLOAD, CONTROL_STATUS, CONTROL_UPDATED_AT, DEFAULT_CONTROL_GRAPH_URI, knowledgeAssetVmPublishLifecycleKey, literal, parseIntegerLiteral } from './async-lift-control-plane.js';
import { LiftJobPendingChainProofError } from './async-lift-publisher-types.js';
import { hasAutomaticRecoveryExit, isHeldForChainProof } from './async-lift-retry-disposition.js';
import { isFailedJob, isKnowledgeAssetVmPublishJobRequest } from './async-lift-publisher-utils.js';
import type { KnowledgeAssetVmPublishRequest, PersistedLiftJob } from './lift-job.js';
import { contextGraphJobConditions } from './lift-job-listing-selectors.js';
import { decodeLiftJobPayload, decodedLiftJobOrThrow } from './lift-job-payload-codec.js';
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

// Not the time of the last change: the queue looks at a held job again and again.
const sentAtMsOf = ({ timestamps }: PersistedLiftJob): number => timestamps.broadcastAt ?? timestamps.acceptedAt;

const STATES_WITH_TRANSACTION = ['broadcast', 'included', 'failed'].map(literal).join(' ');

/**
 * Binds `?job` to one job that can have such a transaction, whatever it publishes, for a read that asks for more at once.
 * Most nodes have none, and then no job has to be looked for by the name of an asset.
 */
export const ANY_JOB_WITH_TRANSACTION = `{ SELECT ?job WHERE { GRAPH <${DEFAULT_CONTROL_GRAPH_URI}> {
  VALUES ?status { ${STATES_WITH_TRANSACTION} } ?job <${CONTROL_STATUS}> ?status . } } LIMIT 1 }`;

/** Binds `?job`, `?payload` and `?updatedAt` for each queued publish into the graph that can have such a transaction, see {@link readOpenGraphJob}. */
export const graphJobsWithTransactionPattern = (contextGraphId: string): string => `GRAPH <${DEFAULT_CONTROL_GRAPH_URI}> {
  VALUES ?status { ${STATES_WITH_TRANSACTION} } ?job <${CONTROL_STATUS}> ?status ; <${CONTROL_PAYLOAD}> ?payload .
  ${contextGraphJobConditions(contextGraphId).join(' ')} OPTIONAL { ?job <${CONTROL_UPDATED_AT}> ?updatedAt } }`;

export type OpenGraphJob =
  | { readonly request: KnowledgeAssetVmPublishRequest; readonly sentAtMs: number }
  /** The job can't be read. `changedAtMs` is there if the time of its last change can. */
  | { readonly request?: undefined; readonly changedAtMs?: number };

/** What such a job publishes and when it was sent, if its transaction is open or the job can't be read. */
export function readOpenGraphJob({ payload, updatedAt }: { readonly payload: string; readonly updatedAt?: string }): OpenGraphJob | undefined {
  try {
    const job = decodedLiftJobOrThrow(decodeLiftJobPayload(payload));
    if (!job || !hasOpenTransaction(job) || !isKnowledgeAssetVmPublishJobRequest(job.request)) return undefined;
    return { request: job.request.knowledgeAssetVmPublish, sentAtMs: sentAtMsOf(job) };
  } catch {
    try {
      return { changedAtMs: parseIntegerLiteral(updatedAt!) };
    } catch {
      return {};
    }
  }
}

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
    sentAtMs: sentAtMsOf(job),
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
