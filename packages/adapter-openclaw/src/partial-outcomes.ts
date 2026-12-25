/**
 * What the create and publish tools say about an operation that the daemon
 * completed only in part. The MCP and Hermes adapters say the same about an
 * unfinished share and a pending catalog entry; each adapter's tests compare
 * with tests/fixtures/partial-outcomes.json.
 */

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
 * The reply when a one-shot create's share failed: the daemon answers 207 with
 * `errors:[{phase:'swm-share'}]` when create+seal lands and the share does not,
 * and the client takes 207 as success. Undefined when the share completed.
 * `recoveryState` `completed` says that the share has gone out all the same: its job finished.
 * With `inspection-required` the job ended as failed and the share is not confirmed either way.
 */
export function failedOneShotShare(name: string, contextGraphId: string, result: Record<string, unknown>): string | undefined {
  const errors = Array.isArray(result.errors) ? (result.errors as Array<{ phase?: string; error?: string }>) : [];
  const shareError = errors.find((e) => e?.phase === 'swm-share');
  if (!shareError && result.publishReady !== false) return undefined;
  const { recoveryState: state, recoveryJobId: job, recoveryStatusUrl: url } = result;
  const reason = shareError?.error ? ` (${shareError.error})` : '';
  if (state === 'completed') {
    return `Created and sealed knowledge asset '${name}' in '${contextGraphId}', but the share reported an error${reason}. `
      + `The node reports the share's job${typeof job === 'string' ? ` ${job}` : ''} as completed, so the asset is in Shared `
      + "Working Memory. Don't create the asset again; publish it with dkg_knowledge_asset_publish.";
  }
  if (state === 'inspection-required') {
    return describeHeldShare(`Created and sealed knowledge asset '${name}' in '${contextGraphId}'`, shareError?.error, job, url);
  }
  return `Created and sealed knowledge asset "${name}" in "${contextGraphId}", but the opt-in `
    + `Shared Working Memory share FAILED${shareError?.error ? `: ${shareError.error}` : ''}. `
    + 'The asset did NOT reach Shared Working Memory and is NOT publish-ready — do not publish yet; '
    + 'retry the share with dkg_knowledge_asset_share, then publish.';
}

/**
 * The outcome of a one-shot create whose asset is there and sealed while its
 * share is unfinished: the daemon refuses with 503 then, with `created: true`
 * and the recovery job. `details` is there when the node completes the share by
 * itself; without it the text is an error. Undefined for every other refusal.
 */
export function unfinishedOneShotShare(
  name: string,
  contextGraphId: string,
  refusal: unknown,
): { text: string; details?: Record<string, unknown> } | undefined {
  if (typeof refusal !== 'object' || refusal === null) return undefined;
  const answer = refusal as Record<string, unknown>;
  if (answer.created !== true || answer.failedPhase !== 'swm-share') return undefined;
  const { recoveryJobId: job, recoveryStatusUrl: url } = answer;
  const running = answer.recoveryState === 'pending';
  const follow = typeof job === 'string'
    ? ` Follow recovery job ${job} with dkg ka share-job ${job}${typeof url === 'string' ? ` or GET ${url}` : ''}.`
    : '';
  const created = `Created and sealed knowledge asset '${name}' in '${contextGraphId}'`;
  if (answer.recoveryState === 'inspection-required') return { text: describeHeldShare(created, String(answer.error), job, url) };
  const text = (running
    ? `${created}. Its share to Shared Working Memory is still running (${String(answer.error)}); the node completes it by itself.`
    : `${created}, but the node could not confirm its share to Shared Working Memory (${String(answer.error)}).`)
    + `${follow} Don't create the asset again and don't publish it yet: call dkg_knowledge_asset_share with the same name, `
    + 'and publish once it says that the asset is shared.';
  if (!running) return { text };
  const { created: isCreated, assertionUri, status, sealed, publishReady } = answer;
  return { text, details: {
    created: isCreated, name, assertionUri, status, sealed, publishReady,
    shareRunning: true, recoveryJobId: job, recoveryStatusUrl: url, warning: text,
  } };
}

/**
 * The publish tool's result when the daemon answers 207: the asset is published
 * on-chain and one step after it is not complete, so it is neither a failure nor
 * a full success, and must not be published again. A complete publish is
 * returned as it is.
 */
export function withPartialPublishWarning(result: Record<string, unknown>): Record<string, unknown> {
  // The transaction is confirmed; the entry in the graph's catalog is not recorded yet. The
  // daemon's `error` moves into the warning: beside it, a published asset would read as failed.
  if (result.catalogObligationPending === true) {
    const { error, ...published } = result;
    return {
      ...published,
      partial: true,
      warning:
        "The knowledge asset IS published on-chain and confirmed; only its entry in the context graph's catalog "
        + `is still pending (${String(error)}). Do NOT publish it again. Keep this answer and pass it to `
        + 'the node operator: it holds what completes the entry.',
    };
  }
  // CONTRACT §1 Stage5 / §7: the asset was minted but the context-graph binding FAILED. A
  // confirmed publish clears SWM, so a re-publish 409s VM_PUBLISH_PRECONDITION and never
  // re-binds the graph; that retry is an operator/daemon concern.
  const contextGraphError = result.contextGraphError;
  if (typeof contextGraphError === 'string' && contextGraphError.length > 0) {
    return {
      ...result,
      partial: true,
      warning:
        'Partial publish: the knowledge asset IS published on-chain (the UAL/kaId are valid and final) '
        + `— only the context-graph binding failed (${contextGraphError}). Do NOT re-publish: the asset is `
        + 'already minted, the publish cleared Shared Working Memory, and a retry will fail the VM '
        + 'precondition without re-binding the context graph. Surface this to the operator to re-attempt the '
        + 'context-graph binding.',
    };
  }
  return result;
}
