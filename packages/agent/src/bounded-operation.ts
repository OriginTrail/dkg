// SPDX-License-Identifier: Apache-2.0

import { startRequestAbortLifecycle, trackPhysical, waitForOperation } from '@origintrail-official/dkg-core';

/** A timeout raised by {@link runBoundedOperation}. */
export class BoundedOperationTimeoutError extends Error {
  readonly code = 'BOUNDED_OPERATION_TIMEOUT';

  constructor(
    readonly operationLabel: string,
    readonly timeoutMs: number,
  ) {
    super(`${operationLabel} timed out after ${timeoutMs}ms`);
    this.name = 'BoundedOperationTimeoutError';
  }
}

export function isBoundedOperationTimeoutError(
  error: unknown,
): error is BoundedOperationTimeoutError {
  return error instanceof BoundedOperationTimeoutError
    || (
      error instanceof Error
      && (error as Error & { code?: unknown }).code === 'BOUNDED_OPERATION_TIMEOUT'
    );
}

export function createAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    if (reason.name === 'AbortError') return reason;
    const error = new Error(reason.message || 'aborted');
    error.name = 'AbortError';
    (error as Error & { cause?: unknown }).cause = reason;
    return error;
  }
  const error = new Error(typeof reason === 'string' ? reason : 'aborted');
  error.name = 'AbortError';
  return error;
}

/** Refuse cancelled work using the canonical normalized AbortError. */
export function throwIfOperationAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw createAbortError(signal.reason);
}

/**
 * `work`'s outcome, or the canonical normalized AbortError as soon as `signal`
 * aborts. Only the caller stops waiting: `work` goes on, and its late outcome
 * is consumed.
 */
export function untilOperationAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  trackPhysical(work);
  // Already running even when a pre-aborted caller cannot wait for it.
  if (signal.aborted) {
    void work.catch(() => {});
    return Promise.reject(createAbortError(signal.reason));
  }
  return waitForOperation(() => work, signal, () => { throw createAbortError(signal.reason); });
}

/**
 * Run one lazily-started operation with a caller-abort and deadline boundary.
 *
 * The operation is not started when the caller is already aborted. Once it is
 * started it receives a signal that aborts with either boundary. Late
 * fulfillment or rejection is consumed after timeout/abort so a non-cooperative
 * dependency cannot create an unhandled rejection.
 */
export function runBoundedOperation<T>(
  start: (signal: AbortSignal) => T | PromiseLike<T>,
  options: {
    timeoutMs: number;
    label: string;
    signal?: AbortSignal;
  },
): Promise<T> {
  const { timeoutMs, label, signal } = options;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.reject(new RangeError('timeoutMs must be a positive finite number'));
  }
  if (signal?.aborted) return Promise.reject(createAbortError(signal.reason));

  const boundary = startRequestAbortLifecycle(timeoutMs, [signal],
    () => new BoundedOperationTimeoutError(label, timeoutMs));
  return waitForOperation(() => trackPhysical(Promise.resolve(start(boundary.signal))), boundary.signal, () => {
    throw boundary.deadline.aborted ? boundary.deadline.reason : createAbortError(boundary.signal.reason);
  }).finally(() => boundary.dispose());
}
