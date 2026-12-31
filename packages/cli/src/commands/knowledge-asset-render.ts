import type { KnowledgeAssetCreateResponse, KnowledgeAssetPublishResponse, KnowledgeAssetShareResponse } from '../api-client.js';
import type { ActionOpts } from '../cli-helpers.js';

export function printJsonOrObject(result: unknown, opts: ActionOpts): void {
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
    return;
  }
  console.log(JSON.stringify(result, null, 2));
}

/** A committed share whose recovery job still owes its catalog handoff: name the job and how to follow it. */
export function printPendingCatalogHandoff(result: Pick<KnowledgeAssetShareResponse, 'catalogHandoff'>): void {
  const handoff = result.catalogHandoff;
  if (handoff?.state !== 'pending') return;
  console.log(`  Catalog:        handoff pending (${handoff.reason})`);
  console.log(`  Recovery job:   ${handoff.recoveryJobId}`);
  console.log(`  Follow:         dkg ka share-job ${handoff.recoveryJobId}`);
}

export function assertSharePromotedContent(result: KnowledgeAssetShareResponse, name: string, contextGraphId: string): void {
  if (result.swmShared !== true) {
    throw new Error(`Knowledge asset share for "${name}" in ${contextGraphId} did not report swmShared:true; VM publish is not ready`);
  }
}

export function assertOneShotShareComplete(result: KnowledgeAssetCreateResponse, name: string, contextGraphId: string): void {
  const prefix = `Knowledge asset create/share completed partially for "${name}" in ${contextGraphId}`;
  assertNoLifecycleErrors(result, prefix, shareJobNote(result));
  if (result.swmShared !== true) {
    throw new Error(`${prefix}: missing swmShared:true. Retry with dkg ka share after inspecting the draft`);
  }
  if (result.publishReady === false) {
    throw new Error(`${prefix}: publishReady=false. Finalize or re-share before VM publish`);
  }
}

export function assertPublishComplete(result: KnowledgeAssetPublishResponse, name: string, contextGraphId: string): asserts result is Extract<KnowledgeAssetPublishResponse, { catalogObligationPending?: false }> {
  if (result.catalogObligationPending === true) {
    console.log(JSON.stringify(result, null, 2));
    throw new Error('Publication is confirmed but catalog observation is pending. Retain this response and retry its observation; do not republish');
  }
  assertNoLifecycleErrors(result, `Knowledge asset VM publish completed partially for "${name}" in ${contextGraphId}`);
  if (result.error) {
    throw new Error(`Knowledge asset VM publish completed partially for "${name}" in ${contextGraphId}: ${result.error}`);
  }
  if (result.contextGraphError !== undefined) {
    const contextError = formatLifecycleDetail(result.contextGraphError);
    const locator = result.ual ? ` UAL: ${result.ual}.` : '';
    throw new Error(
      `Knowledge asset VM publish completed partially for "${name}" in ${contextGraphId}: on-chain publish succeeded, ` +
        `but context graph binding failed: ${contextError}.${locator}`,
    );
  }
}

/** A share can report an error although its job completed, or leave a job that has to be looked at. */
function shareJobNote({ recoveryState: state, recoveryJobId: job }: KnowledgeAssetCreateResponse): string {
  if (state !== 'completed' && state !== 'inspection-required') return '';
  const named = typeof job === 'string' ? `share job ${job}` : "the share's job";
  if (state === 'completed') {
    return `. The node reports ${named} as completed, so the asset is in Shared Working Memory: do not create it again`;
  }
  const recover = typeof job === 'string'
    ? ` and a share of this name is refused until that job is recovered: look at it with dkg ka share-job ${job}, remove the cause, `
      + `then run dkg ka recover-share-job ${job}. If that is refused, as after a partial promote, check what reached Shared Working `
      + 'Memory before you share the content under another name. Do'
    : ': do';
  return `. The share is not confirmed, ${named} is ${state},${recover} not create the asset again under this name`;
}

function assertNoLifecycleErrors(result: { errors?: unknown }, prefix: string, note = ''): void {
  const errors = Array.isArray(result.errors) ? result.errors : [];
  if (errors.length > 0) {
    throw new Error(`${prefix}: ${errors.map(formatLifecycleDetail).join('; ')}${note}`);
  }
}

function formatLifecycleDetail(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const parts = [
      typeof record.phase === 'string' ? `phase=${record.phase}` : undefined,
      typeof record.code === 'string' ? `code=${record.code}` : undefined,
      typeof record.message === 'string' ? record.message : undefined,
      typeof record.error === 'string' ? record.error : undefined,
    ].filter(Boolean);
    if (parts.length > 0) return parts.join(' ');
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
