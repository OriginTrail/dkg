import type { DKGAgent } from '@origintrail-official/dkg-agent';
import type { CatchupJob, CatchupTracker } from './types.js';
import { onChainFollowTarget } from './context-graph-on-chain-id-gate.js';
import { admitContextGraphFollow, type ContextGraphFollowCaller } from './context-graph-subscription-admission.js';

type Lookup = { kind: 'found'; job: CatchupJob } | { kind: 'evicted' } | { kind: 'absent' } | { kind: 'pinned-missing'; jobId: string };

export async function lookupCatchupStatus(
  agent: DKGAgent, tracker: CatchupTracker, graph: string | null, pinned: string | null, caller: ContextGraphFollowCaller,
): Promise<Lookup> {
  if (pinned !== null) {
    const job = tracker.jobs.get(pinned);
    return job && await mayReadCatchupJobById(agent, job, caller) ? { kind: 'found', job } : { kind: 'pinned-missing', jobId: pinned };
  }
  if (!graph) return { kind: 'absent' };
  const target = resolveGraphTarget(agent, tracker, graph);
  if (!target) return { kind: 'absent' };
  const { id, resolved, follow } = target;
  const live = tracker.jobs.get(id);
  if (live && follow === null) return { kind: 'found', job: live };

  // A dangling index, like a resolved alias, must not disclose membership.
  if (!caller.isNodeAdmin && await admitContextGraphFollow(agent, follow ?? resolved, caller) !== 'allowed') {
    return { kind: 'absent' };
  }
  // Admission can outlive the job. Use the same decision to classify eviction.
  const job = tracker.jobs.get(id);
  return job ? { kind: 'found', job } : { kind: 'evicted' };
}

function resolveGraphTarget(agent: DKGAgent, tracker: CatchupTracker, graph: string) {
  const direct = tracker.latestByContextGraph.get(graph);
  if (direct !== undefined) {
    const job = tracker.jobs.get(direct);
    const resolved = job?.resolvedContextGraphId ?? agent.resolveContextGraphIdAlias?.(graph) ?? graph;
    return { id: direct, resolved, follow: resolved !== graph ? resolved : null };
  }
  const row = agent.lookupContextGraphOnChainIdReference?.(graph);
  if (row?.kind !== 'held') return;
  const id = tracker.latestByContextGraph.get(row.contextGraphId) ?? tracker.latestByContextGraph.get(row.nameHash);
  if (id === undefined) return;
  return { id, resolved: row.contextGraphId, follow: onChainFollowTarget(row) };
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
