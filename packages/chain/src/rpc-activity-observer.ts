// SPDX-License-Identifier: Apache-2.0

import { AsyncLocalStorage } from 'node:async_hooks';

/** Transient activity of the issuing operation, independent of RPC admission policy. */
export type RpcActivityObserver = () => void;
const activity = new AsyncLocalStorage<RpcActivityObserver | undefined>();

export function captureRpcActivityObserver(): RpcActivityObserver | undefined {
  return activity.getStore();
}

/** Explicit scope: undefined clears observation; ordinary nested async work inherits it. */
export function withRpcActivityObserver<T>(observer: RpcActivityObserver | undefined, fn: () => T): T {
  return activity.run(observer, fn);
}

/** Only a successful, uncancelled issuer reports activity; an observer cannot change its result. */
export function notifyRpcActivity(observer: RpcActivityObserver | undefined, signal?: AbortSignal): void {
  if (signal?.aborted) return;
  try { observer?.(); } catch { /* observation cannot change RPC success */ }
}
