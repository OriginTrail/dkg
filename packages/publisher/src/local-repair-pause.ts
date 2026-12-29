// SPDX-License-Identifier: Apache-2.0

/**
 * The pause between two tries to write the local records of a publish that the chain has confirmed.
 *
 * While the store is busy or cannot be reached, each try only adds to its load. So the pause of a job doubles
 * with every such failure, up to {@link MAX_PAUSE_MS}. New content or another publish of the asset that waits for
 * the job ends the pause: it is tried on the next recovery pass. Somebody who reads the job shortens the pause to
 * {@link READ_PAUSE_MS}, so that a client that asks all the time does not bring the load back. After any other
 * failure, such as a repair that finds the chain's answer inconsistent, every pass tries again.
 *
 * In memory only, so a restart begins anew. The instances of one store share it: the one that takes requests
 * says who waits, and the one that runs the queue tries. It decides only when a job is tried, never what becomes of it.
 */

import { isTransientRpcTransportFailureWithoutTransaction } from '@origintrail-official/dkg-chain';
import {
  isSparqlHttpResponseError, isStoreOperationTimeoutError, isStoreReadTransportFailure, isStoreSchedulerBusyError,
  type TripleStore,
} from '@origintrail-official/dkg-storage';

const FIRST_PAUSE_MS = 5_000;
/** Well below the five minutes after which the log of pending recoveries takes a repeated reason for a new one. */
const MAX_PAUSE_MS = 2 * 60_000;
/** The longest pause of a job that was read by its id since its last try. */
const READ_PAUSE_MS = 30_000;
const MAX_CAUSE_DEPTH = 8;
const PASSING_HTTP_STATUS = new Set([408, 429, 502, 503, 504]);
const TRANSPORT_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'EPIPE', 'ETIMEDOUT', 'EAI_AGAIN',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);

/**
 * Did a repair fail because the store was busy, did not answer in time or could not be reached, or because the
 * chain layer says the same of its endpoints? Only typed errors count, also as the cause of another one.
 */
export function isPassingRepairFailure(error: unknown): boolean {
  try {
    let current: unknown = error;
    for (let depth = 0; depth < MAX_CAUSE_DEPTH && typeof current === 'object' && current !== null; depth += 1) {
      if (isStoreSchedulerBusyError(current) || isStoreOperationTimeoutError(current) || isStoreReadTransportFailure(current)
        || isTransientRpcTransportFailureWithoutTransaction(current)
        || (isSparqlHttpResponseError(current) && PASSING_HTTP_STATUS.has(current.status))) return true;
      const { code, cause } = current as { code?: unknown; cause?: unknown };
      if (typeof code === 'string' && TRANSPORT_CODES.has(code)) return true;
      current = cause;
    }
  } catch {
    // An error that cannot be read says nothing about the store.
  }
  return false;
}

interface Pause { failures: number; triedAt: number; isAwaited: boolean; isRead: boolean }

const pausesByStore = new WeakMap<TripleStore, Map<string, Pause>>();

/** Somebody waits for this job: its next try comes with the next recovery pass. */
export function awaitLocalRepair(store: TripleStore, jobId: string): void {
  const pause = pausesByStore.get(store)?.get(jobId);
  if (pause) pause.isAwaited = true;
}

/** Somebody reads the state of this job, and may do so again and again. */
export function noteJobRead(store: TripleStore, jobId: string): void {
  const pause = pausesByStore.get(store)?.get(jobId);
  if (pause) pause.isRead = true;
}

export class LocalRepairPauses {
  private readonly pauses: Map<string, Pause>;

  constructor(store: TripleStore, private readonly now: () => number) {
    this.pauses = pausesByStore.get(store) ?? new Map<string, Pause>();
    pausesByStore.set(store, this.pauses);
  }

  isDue(jobId: string): boolean {
    const pause = this.pauses.get(jobId);
    if (!pause || pause.isAwaited) return true;
    const elapsed = this.now() - pause.triedAt;
    // A clock that was set back must not make the pause longer.
    return elapsed < 0 || elapsed >= Math.min(FIRST_PAUSE_MS * 2 ** (pause.failures - 1), pause.isRead ? READ_PAUSE_MS : MAX_PAUSE_MS);
  }

  /** A try begins: it answers everybody who waits or has read the job so far. */
  started(jobId: string): void {
    const pause = this.pauses.get(jobId);
    if (pause) pause.isAwaited = pause.isRead = false;
  }

  /** Who began to wait during the try still waits. */
  failed(jobId: string): void {
    const { failures = 0, isAwaited = false, isRead = false } = this.pauses.get(jobId) ?? {};
    this.pauses.set(jobId, { failures: failures + 1, triedAt: this.now(), isAwaited, isRead });
  }

  /** Forget every job that no longer waits for its repair. */
  keepOnly(waiting: ReadonlySet<string>): void {
    for (const jobId of this.pauses.keys()) if (!waiting.has(jobId)) this.pauses.delete(jobId);
  }

  clear(): void {
    this.pauses.clear();
  }
}
