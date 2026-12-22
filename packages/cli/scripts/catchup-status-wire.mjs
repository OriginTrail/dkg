// SPDX-License-Identifier: Apache-2.0
// The daemon and pre-build devnet tools share the wire values. Each client
// decides which legacy replies it is willing to accept.
export const graphJobMissing = Object.freeze({
  code: 'CATCHUP_GRAPH_JOB_NOT_FOUND', error: 'No catch-up job found',
});
export const graphJobEvicted = Object.freeze({
  code: 'CATCHUP_GRAPH_JOB_EVICTED', error: 'Indexed catch-up job unavailable',
});
export const pinnedJobMissing = job => ({
  code: 'CATCHUP_JOB_NOT_FOUND', error: 'Catch-up job "' + job + '" not found',
});
