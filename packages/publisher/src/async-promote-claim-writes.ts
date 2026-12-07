import type { PromoteJob } from './async-promote-queue-types.js';
import type { PromoteJobWriteDurability } from './promote-admission-persistence.js';

interface ClaimWriteHost {
  sharesLane(left: PromoteJob, right: PromoteJob): boolean;
  claim(job: PromoteJob, workerId: string): PromoteJob;
  write(job: PromoteJob, durability: PromoteJobWriteDurability): Promise<void>;
  flush(): void | Promise<void>;
}

/** Persist sorted eligible jobs under the queue's mutation lock before workers can execute them. */
export async function persistAvailablePromoteClaims(
  workers: readonly string[],
  eligible: readonly PromoteJob[],
  { sharesLane, claim, write, flush }: ClaimWriteHost,
): Promise<{ claims: PromoteJob[]; failure?: { cause: unknown } }> {
  const claims: PromoteJob[] = [];
  // listUnlocked sorted once; filtering preserves the claim order.
  let failure: { cause: unknown } | undefined;
  const durability = workers.length > 1 ? 'next-flush' : 'flush';
  for (const next of eligible) {
    if (claims.length === workers.length) break;
    if (claims.some(active => sharesLane(active, next))) continue;
    try {
      const claimed = claim(next, workers[claims.length]!);
      await write(claimed, durability);
      claims.push(claimed);
    } catch (cause) {
      failure = { cause };
      break;
    }
  }
  if (durability === 'next-flush' && claims.length > 0) {
    // One snapshot covers all proved claims. A failed flush leaves all leases to normal queue recovery.
    try { await flush(); }
    catch (cause) { return { claims: [], failure: { cause } }; }
  }
  return failure ? { claims, failure } : { claims };
}
