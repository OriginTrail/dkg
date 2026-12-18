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
  assertNoLifecycleErrors(result, `Knowledge asset share completed partially for "${name}" in ${contextGraphId}`);
  if (result.swmShared !== true) {
    throw new Error(`Knowledge asset share for "${name}" in ${contextGraphId} did not report swmShared:true; VM publish is not ready`);
  }
}

export function assertOneShotShareComplete(result: KnowledgeAssetCreateResponse, name: string, contextGraphId: string): void {
  const prefix = `Knowledge asset create/share completed partially for "${name}" in ${contextGraphId}`;
  assertNoLifecycleErrors(result, prefix);
  if (result.swmShared !== true) {
    throw new Error(`${prefix}: missing swmShared:true. Retry with dkg ka share after inspecting the draft`);
  }
  if (result.publishReady === false) {
    throw new Error(`${prefix}: publishReady=false. Finalize or re-share before VM publish`);
  }
}

/** Finish the full receipt before runAction exits on a partial result. */
export function writeRecoveryJson(value: unknown, indent?: number): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(JSON.stringify(value, null, indent) + '\n', error => error ? reject(error) : resolve());
  });
}

export function assertPublishComplete(result: KnowledgeAssetPublishResponse, name: string, contextGraphId: string): asserts result is Extract<KnowledgeAssetPublishResponse, { catalogObligationPending?: false }> {
  if (result.catalogObligationPending === true) {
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

function assertNoLifecycleErrors(result: { errors?: unknown }, prefix: string): void {
  const errors = Array.isArray(result.errors) ? result.errors : [];
  if (errors.length > 0) {
    throw new Error(`${prefix}: ${errors.map(formatLifecycleDetail).join('; ')}`);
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
