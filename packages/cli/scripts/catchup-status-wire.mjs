// SPDX-License-Identifier: Apache-2.0
// The daemon and pre-build devnet tools share the wire values. Each client
// decides which legacy replies it is willing to accept.
export const graphJobMissingCode = 'CATCHUP_GRAPH_JOB_NOT_FOUND';
export const graphJobEvictedCode = 'CATCHUP_GRAPH_JOB_EVICTED';
export const pinnedJobMissingCode = 'CATCHUP_JOB_NOT_FOUND';

export const graphJobMissing = Object.freeze({
  code: graphJobMissingCode, error: 'No catch-up job found',
});
export const graphJobEvicted = Object.freeze({
  code: graphJobEvictedCode, error: 'Indexed catch-up job unavailable',
});
export const pinnedJobMissing = job => ({
  code: pinnedJobMissingCode, error: 'Catch-up job "' + job + '" not found',
});
