// SPDX-License-Identifier: Apache-2.0

/**
 * How long the work of one read-graph batch took (`./rebuild.ts`), from when it began in its lock hold. The batch's
 * wait for the read graph's lock is left out: a foreground write to one of the read graph's member graphs takes that
 * lock too, and a batch that waited behind such writes is no costlier for it. A job sizes its next batch by this time
 * and pauses after a batch by the whole of it, the wait included.
 */
export interface BatchClock {
  ms: number;
}

/** `work`, noting in `clock.ms` how long each run of it took. */
export function timed<T>(clock: BatchClock, work: () => Promise<T>): () => Promise<T> {
  return async () => {
    const began = performance.now();
    try {
      return await work();
    } finally {
      clock.ms = performance.now() - began;
    }
  };
}
