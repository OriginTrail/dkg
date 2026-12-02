// SPDX-License-Identifier: Apache-2.0
import { waitForRfc64ScheduledResponsibilityDelayV1 } from './rfc64/abort-v1.js';

/** Bounded background repair; explicit bootstrap calls keep their one-pass result. */
const RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 240_000, 480_000] as const;
const owners = new WeakMap<object, Map<string, () => void>>();

export function cancelRfc64MetadataBootstrapRetry(owner: object, contextGraphId: string): void {
  owners.get(owner)?.get(contextGraphId)?.();
}

export function scheduleRfc64MetadataBootstrapRetry(
  owner: object, contextGraphId: string,
  options: {
    stopSignal: AbortSignal;
    isLive: () => boolean;
    /** True only when another bounded attempt may help. */
    run: (signal: AbortSignal) => Promise<boolean>;
    onError: (error: unknown) => void;
  },
): void {
  if (options.stopSignal.aborted || !options.isLive()) return;
  let running = owners.get(owner);
  if (!running) owners.set(owner, running = new Map());
  if (running.has(contextGraphId)) return;
  const controller = new AbortController();
  const finish = () => {
    options.stopSignal.removeEventListener('abort', finish);
    if (running.get(contextGraphId) === finish) running.delete(contextGraphId);
    controller.abort(new Error('metadata bootstrap retry retired'));
  };
  running.set(contextGraphId, finish);
  options.stopSignal.addEventListener('abort', finish, { once: true });
  void (async () => {
    try {
      for (const delayMs of RETRY_DELAYS_MS) {
        if (controller.signal.aborted || !options.isLive()) return;
        await waitForRfc64ScheduledResponsibilityDelayV1(controller.signal, delayMs);
        if (!options.isLive()) return;
        try {
          if (!await options.run(controller.signal)) return;
        } catch (error) {
          if (!controller.signal.aborted) options.onError(error);
        }
      }
    } catch (error) {
      if (!controller.signal.aborted) options.onError(error);
    } finally { finish(); }
  })();
}
