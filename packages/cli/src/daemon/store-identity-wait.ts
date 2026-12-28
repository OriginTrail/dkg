// SPDX-License-Identifier: Apache-2.0
import { withRetry } from '@origintrail-official/dkg-core';
import {
  checkExternalStoreReachable, checkOrSetStoreIdentity,
  type StoreIdentityTagOptions, type StoreIdentityTagResult,
} from './store-health-check.js';

/** The ownership tag is not asked for again later than this after the first time. */
export const STORE_IDENTITY_WAIT_MS = 75_000;

/**
 * {@link checkOrSetStoreIdentity} for a store that is slow for a moment. A busy
 * Blazegraph can answer `ASK` and keep every read of a named graph waiting. The
 * tag is one, and the first such read of a start. It is asked for again only when
 * it got no answer in time and the store still answers `ASK`. Any other result is
 * the caller's at once, and so is the last one when the time is up.
 */
export async function awaitStoreIdentity(
  options: StoreIdentityTagOptions & { signal?: AbortSignal; log: (message: string) => void },
): Promise<StoreIdentityTagResult> {
  const { signal, log } = options;
  const repeatUntil = performance.now() + STORE_IDENTITY_WAIT_MS;
  const unanswered = new Error('the store did not answer in time');
  let identity: StoreIdentityTagResult | undefined;
  try {
    return await withRetry(async () => {
      identity = await checkOrSetStoreIdentity(options);
      signal?.throwIfAborted();
      if (!identity.ok && identity.action === 'transport-error' && identity.timedOut
        && (await checkExternalStoreReachable(options)).ok) throw unanswered;
      return identity;
    }, {
      maxAttempts: Number.POSITIVE_INFINITY, baseDelayMs: 2_000, maxDelayMs: 10_000, jitter: 0, signal,
      isRetryable: (error) => error === unanswered,
      onRetry: (attempt, pauseMs) => {
        if (performance.now() + pauseMs > repeatUntil) throw unanswered;
        log('[STORE-IDENTITY] the store answers, but did not say in time which node it belongs to; '
          + `asking again in ${pauseMs / 1_000} s (attempt ${attempt + 1})`);
      },
    });
  } catch (error) {
    if (error !== unanswered || identity === undefined) throw error;
    return identity;
  }
}
