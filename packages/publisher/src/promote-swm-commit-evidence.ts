/**
 * What the producer of a failed promote knows about its Shared Memory commit. `committed`: the failure
 * came after the commit. `unproven`: the write was sent, but its outcome is not known.
 */
type PromoteSwmCommitEvidence = 'committed' | 'unproven';

// Process-local and beside the error, like the promote step tags: identity, text and serialized form
// stay intact. For diagnostics only; no classification, retry or queue decision may read it.
const evidenceByFailure = new WeakMap<object, PromoteSwmCommitEvidence>();

/**
 * Only for an error created for this one failure. Never record on an error that was caught: the store
 * can reject several callers with one object, so the record would also speak for another share.
 */
export function recordPromoteSwmCommit<Failure extends Error>(failure: Failure, evidence: PromoteSwmCommitEvidence): Failure {
  evidenceByFailure.set(failure, evidence);
  return failure;
}

/** `undefined` when no producer recorded anything about the commit. */
export function getPromoteSwmCommit(failure: unknown): PromoteSwmCommitEvidence | undefined {
  return failure !== null && (typeof failure === 'object' || typeof failure === 'function')
    ? evidenceByFailure.get(failure) : undefined;
}
