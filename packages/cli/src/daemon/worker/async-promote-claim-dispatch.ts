import { asyncAdmissionUsage } from '@origintrail-official/dkg-core';
import type { AsyncPromoteQueue, PromoteJob } from '@origintrail-official/dkg-publisher';

export interface WorkerSlot {
  workerId: string;
  inFlight: Promise<void> | null;
  tickInFlight: Promise<boolean> | null;
}

interface ClaimDispatchOptions {
  queue: AsyncPromoteQueue;
  slots: readonly WorkerSlot[];
  canClaim(): boolean;
  currentSignal(): AbortSignal | undefined;
  claimSucceeded(): void;
  recordClaimFailure(workerId: string, cause: unknown): void;
  startClaimedJob(slot: WorkerSlot, job: PromoteJob, signal?: AbortSignal): void;
}

/** Fill free worker slots and retain ownership of each in-flight claim during shutdown. */
export function createPromoteClaimDispatch({
  queue, slots, canClaim, currentSignal, claimSucceeded, recordClaimFailure, startClaimedJob,
}: ClaimDispatchOptions) {
  let batchTickInFlight: Promise<number> | null = null;

  async function tickSlot(slot: WorkerSlot): Promise<boolean> {
    if (!canClaim() || slot.inFlight) return false;
    const shutdownSignal = currentSignal();
    let claimed: PromoteJob | null;
    try {
      claimed = await asyncAdmissionUsage.timeShareClaim(() => queue.claimNext(slot.workerId));
      claimSucceeded();
    } catch (err: unknown) {
      recordClaimFailure(slot.workerId, err);
      return false;
    }
    if (!claimed || shutdownSignal?.aborted) return false;
    startClaimedJob(slot, claimed, shutdownSignal);
    return true;
  }

  function scheduleTick(slot: WorkerSlot): Promise<boolean> {
    if (slot.tickInFlight) return slot.tickInFlight;
    const run = tickSlot(slot).finally(() => {
      if (slot.tickInFlight === run) {
        slot.tickInFlight = null;
      }
    });
    slot.tickInFlight = run;
    return run;
  }

  async function tickAllOnce(): Promise<number> {
    if (batchTickInFlight) return batchTickInFlight;
    if (!canClaim()) return 0;
    const availableSlots = slots.filter(slot => slot.inFlight === null && slot.tickInFlight === null);
    const claimAvailable = queue.claimAvailable?.bind(queue);
    if (claimAvailable && availableSlots.length > 1) {
      const shutdownSignal = currentSignal();
      const run = (async () => {
        let result: Awaited<ReturnType<typeof claimAvailable>>;
        try {
          result = await asyncAdmissionUsage.timeShareClaim(() => claimAvailable(availableSlots.map(slot => slot.workerId)));
        } catch (cause) {
          recordClaimFailure(availableSlots[0]!.workerId, cause);
          return 0;
        }
        if (shutdownSignal?.aborted) return 0;
        if (result.failure) recordClaimFailure(availableSlots[result.claims.length]!.workerId, result.failure.cause);
        else claimSucceeded();
        result.claims.forEach((job, index) => startClaimedJob(availableSlots[index]!, job, shutdownSignal));
        return result.claims.length;
      })().finally(() => { batchTickInFlight = null; });
      batchTickInFlight = run;
      return run;
    }
    let picked = 0;
    for (const slot of availableSlots) {
      const claimed = await scheduleTick(slot);
      if (!claimed) break;
      picked += 1;
    }
    return picked;
  }

  return {
    tickAllOnce,
    get batchTickInFlight() { return batchTickInFlight; },
  };
}
