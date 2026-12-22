export interface CatchupNotFound { readonly code: string; readonly error: string }
export const graphJobMissing: CatchupNotFound;
export const graphJobEvicted: CatchupNotFound;
export function pinnedJobMissing(job: string): CatchupNotFound;
