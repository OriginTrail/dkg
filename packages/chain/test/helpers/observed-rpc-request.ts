import { activeRpcRequestContext } from '../../src/rpc-request-transport.js';
import { captureRpcActivityObserver } from '../../src/rpc-activity-observer.js';

/** Observe both independent scopes at a scripted transport boundary. */
export function captureObservedRpcRequest() {
  const onProgress = captureRpcActivityObserver();
  return { ...activeRpcRequestContext(), ...(onProgress === undefined ? {} : { onProgress }) };
}
export type ObservedRpcRequest = ReturnType<typeof captureObservedRpcRequest>;
