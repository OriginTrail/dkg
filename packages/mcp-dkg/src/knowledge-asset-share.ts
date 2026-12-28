/**
 * What the daemon answers to a Knowledge Asset share
 * (`POST /api/knowledge-assets/:name/swm/share`), and the share tool's reply
 * for a share that completed.
 */

/** A committed share whose catalog handoff its recovery job still owes. */
export interface PendingCatalogHandoff {
  readonly state: 'pending';
  readonly reason: string;
  readonly recoveryJobId: string;
  /** The daemon path that reports the recovery job. */
  readonly recoveryStatusUrl?: string;
}

export interface KnowledgeAssetShareResult {
  swmShared: boolean;
  promotedCount: number;
  sealed: boolean;
  publishReady: boolean;
  shareOperationId?: string;
  /** Present while the share's catalog handoff is still pending. */
  catalogHandoff?: PendingCatalogHandoff;
}

/**
 * The share tool's reply for a complete share. A share whose catalog handoff
 * is still pending says so, with the recovery job that completes it and how to
 * follow that job, as `dkg ka share` prints it.
 */
export function describeCompletedShare(
  name: string,
  projectId: string,
  result: Pick<KnowledgeAssetShareResult, 'catalogHandoff'>,
): string {
  const shared = `Shared complete knowledge asset '${name}' (project '${projectId}') to SWM (sealed:true, publish-ready).`;
  const handoff = result.catalogHandoff;
  if (handoff?.state !== 'pending') return shared;
  const follow = `dkg ka share-job ${handoff.recoveryJobId}`
    + (handoff.recoveryStatusUrl ? ` or GET ${handoff.recoveryStatusUrl}` : '');
  return `${shared} Its catalog handoff is still pending (${handoff.reason}): `
    + `recovery job ${handoff.recoveryJobId} completes it. Follow it with ${follow}.`;
}

const PUBLISH_ONCE_SHARED =
  " Don't create the asset again and don't publish it yet: call dkg_knowledge_asset_share with the same name, "
  + 'and publish once it says that the asset is shared.';

/** The share's job has failed and holds the asset's name: only its recovery runs the share again. */
function describeHeldShare(created: string, error: string | undefined, job: unknown, url: unknown): string {
  const follow = typeof job === 'string'
    ? ` Its share job ${job} is inspection-required, and a share of this name is refused until that job is recovered: look at `
      + `it with dkg ka share-job ${job}${typeof url === 'string' ? ` or GET ${url}` : ''}, remove the cause, run dkg ka `
      + `recover-share-job ${job}, and publish once the job has succeeded. If recovery is refused, as after a partial promote, `
      + 'check what reached Shared Working Memory before you share the content under another name.'
    : '';
  return `${created}, but the node could not confirm its share to Shared Working Memory${error ? ` (${error})` : ''}.`
    + `${follow} Don't create the asset again under this name.`;
}

/**
 * The create tool's reply for a one-shot create whose asset is there and sealed
 * while its share is unfinished: the daemon refuses with 503 then, with
 * `created: true` and the recovery job. `running` says that the node completes
 * the share by itself. Undefined for every other refusal.
 *
 * The OpenClaw and Hermes adapters say the same; each adapter's tests compare
 * with tests/fixtures/partial-outcomes.json.
 */
export function describeUnfinishedOneShotShare(
  name: string,
  projectId: string,
  refusal: unknown,
): { running: boolean; text: string } | undefined {
  if (typeof refusal !== 'object' || refusal === null) return undefined;
  const answer = refusal as Record<string, unknown>;
  if (answer.created !== true || answer.failedPhase !== 'swm-share') return undefined;
  const job = answer.recoveryJobId;
  const url = answer.recoveryStatusUrl;
  const follow = typeof job === 'string'
    ? ` Follow recovery job ${job} with dkg ka share-job ${job}${typeof url === 'string' ? ` or GET ${url}` : ''}.`
    : '';
  const created = `Created and sealed knowledge asset '${name}' in '${projectId}'`;
  if (answer.recoveryState === 'inspection-required') {
    return { running: false, text: describeHeldShare(created, String(answer.error), job, url) };
  }
  return answer.recoveryState === 'pending'
    ? {
        running: true,
        text: `${created}. Its share to Shared Working Memory is still running (${String(answer.error)}); `
          + `the node completes it by itself.${follow}${PUBLISH_ONCE_SHARED}`,
      }
    : {
        running: false,
        text: `${created}, but the node could not confirm its share to Shared Working Memory `
          + `(${String(answer.error)}).${follow}${PUBLISH_ONCE_SHARED}`,
      };
}

/**
 * The create tool's reply when the one-shot's share failed (207 with a `swm-share` error).
 * `recoveryState` `completed` says that the share has gone out all the same: its job finished.
 * With `inspection-required` the job ended as failed and the share is not confirmed either way.
 */
export function describeFailedOneShotShare(
  name: string,
  projectId: string,
  quadCount: number,
  error?: string,
  answer: { recoveryState?: unknown; recoveryJobId?: unknown; recoveryStatusUrl?: unknown } = {},
): string {
  const { recoveryState: state, recoveryJobId: job, recoveryStatusUrl: url } = answer;
  const reason = error ? ` (${error})` : '';
  if (state === 'completed') {
    return `Created and sealed knowledge asset '${name}' in '${projectId}', but the share reported an error${reason}. `
      + `The node reports the share's job${typeof job === 'string' ? ` ${job}` : ''} as completed, so the asset is in Shared `
      + "Working Memory. Don't create the asset again; publish it with dkg_knowledge_asset_publish.";
  }
  if (state === 'inspection-required') {
    return describeHeldShare(`Created and sealed knowledge asset '${name}' in '${projectId}'`, error, job, url);
  }
  return `Created and sealed knowledge asset '${name}' in '${projectId}' (${quadCount} quad(s)), `
    + `but the opt-in Shared Working Memory share FAILED${error ? `: ${error}` : ''}. `
    + 'The asset did NOT reach Shared Working Memory and is NOT publish-ready — do not publish yet; '
    + 'retry the share with dkg_knowledge_asset_share, then publish.';
}
