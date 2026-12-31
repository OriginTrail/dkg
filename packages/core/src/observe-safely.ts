// SPDX-License-Identifier: Apache-2.0
/**
 * Invoke optional instrumentation synchronously without awaiting its result.
 * Neither a throw, a rejecting thenable nor a throwing `then` accessor may
 * change the observed operation's result or leave an unhandled rejection.
 */
export function observeSafely(callback: (() => unknown) | undefined): void {
  try {
    const result = callback?.();
    if (result !== null && result !== undefined
      && (typeof result === 'object' || typeof result === 'function')
      && typeof (result as PromiseLike<unknown>).then === 'function') {
      void Promise.resolve(result).catch(() => {});
    }
  } catch { /* Observation never owns the operation. */ }
}
