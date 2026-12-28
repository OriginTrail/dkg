// SPDX-License-Identifier: Apache-2.0

import { withRetry } from '@origintrail-official/dkg-core';
import {
  isStoreOperationTimeoutError,
  isStoreReadTransportFailure,
  isStoreSchedulerBusyError,
} from '@origintrail-official/dkg-storage';

/**
 * No read is repeated later than this after the start's first one began. So a
 * store that stays silent ends the start after at most this time and the store's
 * own limit for one read, 30 s for a store over HTTP. Together with the store
 * requests before `DKGAgent.start` that can be more than the two minutes that
 * `dkg start` waits by default, and the node then goes on starting without it. It
 * is much less than the ten minutes after which a supervisor forgets a worker's
 * earlier crashes, so a store that never answers still makes it give up.
 */
export const START_STORE_READ_RETRY_MS = 75_000;
const FIRST_PAUSE_MS = 2_000;
const MAX_PAUSE_MS = 10_000;
/** The answers of a server that is up, but too busy or too slow. 502 can also mean that the store is gone. */
const SLOW_STORE_STATUS: ReadonlySet<unknown> = new Set([408, 429, 503, 504]);

/**
 * Runs a read that the start can't go on without. `what` names it for the
 * operator. The read may run several times, so it must not write anything, and
 * it hands the signal to the store, so that a stop ends a slow one too.
 */
export type StartStoreRead = <T>(what: string, read: (signal?: AbortSignal) => Promise<T>) => Promise<T>;

export interface StartStoreReadOptions {
  /** The configured kind of store, for an error that doesn't name it. */
  readonly backend?: string;
  /** Ends the pauses and the reads: the node is asked to stop. */
  readonly signal?: AbortSignal;
  readonly warn: (message: string) => void;
}

/**
 * The store reads of one start, which share one time limit. A store that is busy
 * for a moment would otherwise end the start, and the next worker would meet the
 * same busy store. Only a read that timed out, or that the node's own store queue or
 * the store's server refused as too busy, is repeated; every other failure is the
 * caller's at once.
 */
export function createStartStoreRead(options: StartStoreReadOptions): StartStoreRead {
  const { signal, warn } = options;
  let lastRepeatAt: number | undefined;
  return async (what, read) => {
    const startedAt = performance.now();
    lastRepeatAt ??= startedAt + START_STORE_READ_RETRY_MS;
    const repeatUntil = lastRepeatAt;
    let attempts = 0;
    try {
      return await withRetry(() => {
        attempts += 1;
        return read(signal);
      }, {
        maxAttempts: Number.POSITIVE_INFINITY,
        baseDelayMs: FIRST_PAUSE_MS,
        maxDelayMs: MAX_PAUSE_MS,
        jitter: 0,
        signal,
        isRetryable: (error) => slowStore(error, options.backend) !== undefined,
        onRetry: (attempt, pauseMs, error) => {
          // Before the pause: a read that would begin past the limit is neither announced nor waited for.
          if (performance.now() + pauseMs > repeatUntil) throw error;
          warn(
            `Node start: ${slowStore(error, options.backend)} when asked for ${what}; `
            + `asking again in ${seconds(pauseMs)} (attempt ${attempt + 1})`,
          );
        },
      });
    } catch (error) {
      const failure = slowStore(error, options.backend);
      if (failure === undefined) throw error;
      throw new Error(
        `The node can't start: ${failure} when asked for ${what}, `
        + `in ${attempts} attempt${attempts === 1 ? '' : 's'} over ${seconds(performance.now() - startedAt)}. `
        + 'Check that the store answers queries, then start the node again',
        { cause: error },
      );
    }
  };
}

/** What a slow store did, or nothing for any other failure. Never the store's address, its answer or the query. */
function slowStore(error: unknown, configured: string | undefined): string | undefined {
  if (isStoreOperationTimeoutError(error)) {
    const backend = error.backend ?? configured;
    return `the store${backend === undefined ? '' : ` (${backend})`} did not answer`
      + (error.timeoutMs === undefined ? ' in time' : ` within ${seconds(error.timeoutMs)}`);
  }
  if (isStoreSchedulerBusyError(error)) {
    return `the store${configured === undefined ? '' : ` (${configured})`} was too busy to answer`;
  }
  const status = httpStatus(error);
  if (SLOW_STORE_STATUS.has(status)) {
    return `the store${configured === undefined ? '' : ` (${configured})`} answered HTTP ${status}`;
  }
  return undefined;
}

/** The status of a read that a store over HTTP refused. Blazegraph's error has it on its cause. */
function httpStatus(error: unknown): unknown {
  if (!isStoreReadTransportFailure(error)) return undefined;
  return 'status' in error ? error.status : (error.cause as { status?: unknown } | undefined)?.status;
}

function seconds(ms: number): string {
  return `${Math.round(ms / 1_000)} s`;
}
