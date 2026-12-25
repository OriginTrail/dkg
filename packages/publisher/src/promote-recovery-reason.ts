import { tryResolveKnowledgeAssetWorkspaceHead, type ResolveKnowledgeAssetWorkspaceHeadParams } from './workspace-resolution.js';

/**
 * Why a change was refused with `KA_PROMOTE_RECOVERY_REQUIRED`: the first
 * recovery check that failed. The set is public (error, daemon log event and
 * HTTP 409 body as `recoveryReason`), so an entry never carries asset content,
 * identifiers or roots.
 */
export const PROMOTE_RECOVERY_REASONS = [
  /** A durable share job still owns the asset. */
  'share-job-unfinished',
  /** A durable share job that may own the asset cannot be decoded. */
  'share-job-unreadable',
  /** A share job owns the asset, but its immutable operation intent is gone. */
  'share-intent-missing',
  /** A share operation is claimed, but the lifecycle record does not name SWM as its one layer. */
  'share-not-recorded',
  /** The lifecycle's operation id is duplicated, unreadable, or missing beside an intent. */
  'share-operation-id-invalid',
  /** The lifecycle says SWM, but the active seal is gone or has lost its Merkle root. */
  'active-seal-unavailable',
  /** The active seal predates graph-scoped Knowledge Assets. */
  'active-seal-legacy',
  /** The share never wrote its completion marker, or the marker was cleared. */
  'completion-marker-missing',
  /** SWM metadata has no head for the asset. */
  'swm-head-missing',
  /** The SWM head is intact and belongs to a different share operation. */
  'swm-head-mismatch',
  /** The SWM head, or the operation record it names, is incomplete or damaged. */
  'share-tail-corrupt',
  /** The operation record and SWM head do not prove the sealed version, and no reason above is known to apply. */
  'share-tail-mismatch',
] as const;

export type PromoteRecoveryReason = (typeof PROMOTE_RECOVERY_REASONS)[number];

export function isPromoteRecoveryReason(value: unknown): value is PromoteRecoveryReason {
  return (PROMOTE_RECOVERY_REASONS as readonly unknown[]).includes(value);
}

export function unfinishedPromoteError(name: string, recoveryReason: PromoteRecoveryReason): Error {
  return Object.assign(
    new Error(
      `Assertion "${name}" has an unfinished promote; retry assertionPromote before mutating its draft` +
      ` (recovery reason: ${recoveryReason})`,
    ),
    { code: 'KA_PROMOTE_RECOVERY_REQUIRED', recoveryReason },
  );
}

/**
 * Names what is wrong with a durable share tail the guard has already refused.
 * The strict head resolver decides what is missing, damaged or another share's.
 * Diagnostic only: a failed read here must not replace that refusal.
 */
export async function promoteTailRecoveryReason(
  head: ResolveKnowledgeAssetWorkspaceHeadParams, operationId: string,
): Promise<PromoteRecoveryReason> {
  try {
    const found = await tryResolveKnowledgeAssetWorkspaceHead({ ...head, queryOptions: { source: 'publisher.promoteRecoveryReason' } });
    if (found.status === 'missing') return 'swm-head-missing';
    if (found.status === 'corrupt') return 'share-tail-corrupt';
    return found.head.operationAliases.some((alias) => alias.shareOperationId === operationId)
      ? 'share-tail-mismatch' : 'swm-head-mismatch';
  } catch {
    return 'share-tail-mismatch';
  }
}
