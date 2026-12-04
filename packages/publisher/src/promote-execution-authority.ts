import type { PromoteExecutionAuthority } from './assertion-promote-types.js';
import { withKeyedLocks } from './keyed-lock.js';

// The daemon is the sole queue executor. Reconstructed queue instances share this
// fence; a replacement may claim/heartbeat while old domain work finishes, but
// cannot execute concurrently. Process exit drops both work and this fence.
// This is not a distributed lock for multiple daemons sharing a queue namespace.
const activeSections = new Map<string, Promise<void>>();

/** The queue supplies its lease policy; the execution fence never holds its mutation mutex. */
export function createPromoteExecutionAuthority(
  jobId: string, assertCurrent: () => Promise<void>,
): PromoteExecutionAuthority {
  return { assertCurrent, run: mutation => withKeyedLocks(activeSections, [jobId], async () => {
    await assertCurrent();
    return mutation();
  }) };
}
