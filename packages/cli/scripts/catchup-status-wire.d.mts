export const graphJobMissingCode: 'CATCHUP_GRAPH_JOB_NOT_FOUND';
export const graphJobEvictedCode: 'CATCHUP_GRAPH_JOB_EVICTED';
export const pinnedJobMissingCode: 'CATCHUP_JOB_NOT_FOUND';
export interface CatchupNotFound<Code extends string = string> { readonly code: Code; readonly error: string }
export const graphJobMissing: CatchupNotFound<typeof graphJobMissingCode>;
export const graphJobEvicted: CatchupNotFound<typeof graphJobEvictedCode>;
export function pinnedJobMissing(job: string): CatchupNotFound<typeof pinnedJobMissingCode>;
