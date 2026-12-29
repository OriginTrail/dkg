import { setTimeout as delay } from 'node:timers/promises';

/** Waits. When the signal ends it early, it throws the signal's own reason. */
export async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  try { await delay(ms, undefined, { signal }); }
  catch (error) { signal?.throwIfAborted(); throw error; }
}
