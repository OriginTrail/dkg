// SPDX-License-Identifier: Apache-2.0

import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import type { TripleStore } from '../triple-store.js';

const MAX_PAUSE_MS = 2_000;
const PRESSURE_POLL_MS = 50;
const MAX_PRESSURE_WAIT_MS = 5_000;

/** How a job cuts its work. Each batch is one lock hold and one request. */
export interface ReadGraphBatching {
  /** Member graphs in the first copy batch; later batches grow or shrink toward {@link targetBatchMs}. */
  readonly graphsPerBatch: number;
  readonly maxGraphsPerBatch: number;
  /** The most triples one drop batch removes; later batches shrink toward {@link targetBatchMs}. */
  readonly triplesPerDrop: number;
  /**
   * The most triples one copy batch moves: the store holds them all at once
   * while it runs the operation. A batch of graphs that holds more is cut in
   * half until it fits, and one graph that holds more is copied in windows
   * of this size.
   */
  readonly triplesPerCopy: number;
  /** The time one copy or drop batch should take. */
  readonly targetBatchMs: number;
  /**
   * After each batch the job waits this share of the batch's time, and longer
   * while foreground work is queued on the store, so it never takes the store
   * from foreground work for long. An engine without store lanes runs a batch
   * beside queries; the pause is its time slice.
   */
  readonly pauseRatio: number;
  /**
   * Attempt limit per batch that the store times out on or that expires in the queue before dispatch
   * (`./batch-sends.ts`), and per other step of a build, such as a drop probe, that expires in the queue.
   */
  readonly batchAttempts: number;
  /** The wait before a batch or other step goes again. It doubles with each retry. */
  readonly retryDelayMs: number;
  /** The most time a build copies between two records of its progress (`./build-progress.ts`). */
  readonly checkpointMs: number;
}

export const DEFAULT_READ_GRAPH_BATCHING: ReadGraphBatching = Object.freeze({
  graphsPerBatch: 16,
  maxGraphsPerBatch: 256,
  triplesPerDrop: 10_000,
  triplesPerCopy: 50_000,
  targetBatchMs: 200,
  pauseRatio: 1,
  batchAttempts: 4,
  retryDelayMs: 1_000,
  checkpointMs: 10_000,
});

/** Halve a batch that took more than its target time; double one that took under a quarter of it. */
export function nextBatchSize(size: number, elapsedMs: number, batching: ReadGraphBatching): number {
  if (elapsedMs > batching.targetBatchMs) return Math.max(1, Math.floor(size / 2));
  return elapsedMs < batching.targetBatchMs / 4 ? Math.min(batching.maxGraphsPerBatch, size * 2) : size;
}

/** A turn for the event loop, then a batch's share of time ({@link ReadGraphBatching.pauseRatio}), and longer while foreground work waits on the store. */
export async function pauseAfterBatch(store: TripleStore, elapsedMs: number, batching: ReadGraphBatching, signal: AbortSignal | undefined): Promise<void> {
  await nextTurn(undefined, signal ? { signal } : undefined);
  const wait = Math.min(elapsedMs * batching.pauseRatio, MAX_PAUSE_MS);
  if (wait >= 1) await sleep(wait, undefined, signal ? { signal } : undefined);
  for (let waited = 0; foregroundQueued(store) && waited < MAX_PRESSURE_WAIT_MS; waited += PRESSURE_POLL_MS) {
    await sleep(PRESSURE_POLL_MS, undefined, signal ? { signal } : undefined);
  }
}

function foregroundQueued(store: TripleStore): boolean {
  const pressure = store.getPressureSnapshot?.();
  return pressure !== undefined && pressure.normalQueued + pressure.ackQueued + (pressure.healthQueued ?? 0) > 0;
}
