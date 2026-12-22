import type { DKGAgent } from '@origintrail-official/dkg-agent';
import type { CatchupJob, CatchupTracker } from './types.js';
import { admitContextGraphFollow, type ContextGraphFollowCaller } from './context-graph-subscription-admission.js';

type Lookup = { kind: 'found'; job: CatchupJob } | { kind: 'evicted' } | { kind: 'absent' };

export async function lookupCatchupStatus(
  agent: DKGAgent, tracker: CatchupTracker, graph: string | null, pinned: string | null, caller: ContextGraphFollowCaller,
): Promise<Lookup> {
  if (pinned !== null) {
    const job = tracker.jobs.get(pinned);
    return job && await mayReadCatchupJobById(agent, job, caller) ? { kind: 'found', job } : { kind: 'absent' };
  }
  if (!graph) return { kind: 'absent' };
  const direct = tracker.latestByContextGraph.get(graph);
  if (direct !== undefined) {
    const job = tracker.jobs.get(direct);
    const resolved = job?.resolvedContextGraphId ?? agent.resolveContextGraphIdAlias?.(graph) ?? graph;
    return classify(agent, tracker, direct, resolved, !job || resolved !== graph, caller);
  }
  const row = agent.lookupContextGraphOnChainIdReference?.(graph);
  if (row?.kind !== 'held') return { kind: 'absent' };
  const id = tracker.latestByContextGraph.get(row.contextGraphId) ?? tracker.latestByContextGraph.get(row.nameHash);
  if (id === undefined) return { kind: 'absent' };
  return classify(agent, tracker, id, row.contextGraphId,
    row.contextGraphId !== row.nameHash || !tracker.jobs.has(id), caller);
}

// Check the resolved row once, even when the index outlived the job. A
// missing entry must never disclose graph membership to a refused caller.
async function classify(
  agent: DKGAgent, tracker: CatchupTracker, id: string, resolved: string, requireAdmission: boolean,
  caller: ContextGraphFollowCaller,
): Promise<Lookup> {
  if (requireAdmission && !caller.isNodeAdmin && await admitContextGraphFollow(agent, resolved, caller) !== 'allowed') {
    return { kind: 'absent' };
  }
  const job = tracker.jobs.get(id);
  if (job) return { kind: 'found', job };
  return requireAdmission || caller.isNodeAdmin ? { kind: 'evicted' } : { kind: 'absent' };
}

/**
 * Whether `caller` may read `job` by its job id. The id is no proof: while the
 * name hash a job was created under is unresolved, any caller can learn it.
 * Once the job names a cleartext id other than the one it was created under,
 * only a caller who may follow the hash to that id sees the job. A refusal is
 * answered exactly as an unknown job id.
 */
async function mayReadCatchupJobById(
  agent: DKGAgent,
  job: CatchupJob,
  caller: ContextGraphFollowCaller,
): Promise<boolean> {
  const cleartextId = job.resolvedContextGraphId
    ?? agent.resolveContextGraphIdAlias?.(job.contextGraphId)
    ?? null;
  if (cleartextId === null || cleartextId === job.contextGraphId) return true;
  return await admitContextGraphFollow(agent, cleartextId, caller) === 'allowed';
}
