/**
 * What an answer to a share (POST .../swm/share-async) says about its job:
 * 'admitted' (200 with the job's id, or a 409 that names the job this asset
 * already has, as a share sent again can meet the first); 'indeterminate' (the retryable 503
 * PROMOTE_ADMISSION_UNAVAILABLE that names the job the node could not confirm
 * in time: the job may run, so it is followed and the share is not sent
 * again); 'not_admitted' (the same 503 without a job: nothing was admitted,
 * and the share may be sent again after its Retry-After); null for any other
 * answer.
 */
export function shareAdmission(answer) {
  const body = answer.json;
  const named = typeof body?.jobId === 'string' && body.jobId !== '';
  if (answer.status === 200) return named ? 'admitted' : null;
  if (answer.status === 409) return body?.existingJobId ? 'admitted' : null;
  if (answer.status !== 503 || body?.code !== 'PROMOTE_ADMISSION_UNAVAILABLE' || body.retryable !== true) return null;
  if (body.admissionOutcome === 'indeterminate') return named ? 'indeterminate' : null;
  return body.admissionOutcome === 'not_admitted' ? 'not_admitted' : null;
}
