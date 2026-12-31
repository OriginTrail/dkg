import { HttpError } from './http.js';

/**
 * What to show when the node refused a share request with 503 and completes the
 * share by itself (`recoveryState: 'pending'`), so that it isn't taken for a
 * failure and sent again. Null for every other error.
 */
export function describeShareStillRunning(assertionName: string, err: unknown): { kind: 'running'; message: string } | null {
  if (!(err instanceof HttpError) || err.status !== 503) return null;
  if ((err.body as { recoveryState?: unknown } | null | undefined)?.recoveryState !== 'pending') return null;
  return {
    kind: 'running',
    message: `${assertionName} is still being shared (${err.message}). The node completes this by itself: refresh in a minute, and don’t publish it before it is in Shared Working Memory.`,
  };
}
