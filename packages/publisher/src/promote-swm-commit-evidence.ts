/**
 * What the producer of a failed promote knows about its Shared Memory commit. `committed`: the failure
 * came after the commit. `unproven`: the write was sent, but its outcome is not known.
 */
export type PromoteSwmCommitEvidence = 'committed' | 'unproven';

// Process-local and beside the error, like the promote step tags: identity, text and serialized form
// stay intact. For diagnostics only; no classification, retry or queue decision may read it.
const evidenceByFailure = new WeakMap<object, PromoteSwmCommitEvidence>();

export function recordPromoteSwmCommit<Failure>(failure: Failure, evidence: PromoteSwmCommitEvidence): Failure {
  if (failure !== null && (typeof failure === 'object' || typeof failure === 'function')) {
    evidenceByFailure.set(failure, evidence);
  }
  return failure;
}

/** `undefined` when no producer recorded anything about the commit. */
export function getPromoteSwmCommit(failure: unknown): PromoteSwmCommitEvidence | undefined {
  return failure !== null && (typeof failure === 'object' || typeof failure === 'function')
    ? evidenceByFailure.get(failure) : undefined;
}
