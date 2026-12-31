import { isTransientRpcTransportFailureWithoutTransaction } from '@origintrail-official/dkg-chain';
import type { PublisherStartupOutcome } from '../publisher-runner.js';
import { PublisherWalletBootstrapStalledError } from '../publisher-startup-admission.js';

/** Wait after the first startup attempt that failed because the chain was unavailable. */
export const PUBLISHER_STARTUP_RETRY_INITIAL_DELAY_MS = 15_000;
/** The wait doubles after each further failure up to this cap; retries go on until startup or shutdown. */
export const PUBLISHER_STARTUP_RETRY_MAX_DELAY_MS = 300_000;

/**
 * Whether a failed async-publisher startup came from the chain being unreachable, so the same
 * startup can succeed later without operator action. Only typed signals count, never message text:
 *   - a chain transport failure that names no transaction, as the chain package's
 *     `isTransientRpcTransportFailureWithoutTransaction` defines it (`RPC_ENDPOINTS_EXHAUSTED`,
 *     i.e. "... failed on all configured RPC endpoints", `RPC_TIMEOUT`,
 *     `RPC_REQUEST_GOVERNOR_QUEUE_FULL`). The failover client raises `RPC_ENDPOINTS_EXHAUSTED` once a
 *     read failed on every endpoint, one or several, and chain initialisation wraps raw transport
 *     errors the same way;
 *   - a wallet identity read that made no RPC progress for its inactivity bound: it hung with no
 *     per-attempt cap (a node with one RPC endpoint) or the local RPC queue refused it throughout.
 * Everything else stays a permanent `publisher_startup_failed`, including uncoded network errors and
 * local errors whose text happens to mention a timeout or a status number (a wallet address
 * containing `500`). Throw-safe: a check that throws reads as permanent.
 */
export function isTransientPublisherStartupFailure(error: unknown): boolean {
  try {
    return error instanceof PublisherWalletBootstrapStalledError
      || isTransientRpcTransportFailureWithoutTransaction(error);
  } catch {
    return false;
  }
}

/** Wait before the next attempt once `failures` consecutive attempts failed transiently (1-based). */
export function publisherStartupRetryDelayMs(
  failures: number,
  initialDelayMs = PUBLISHER_STARTUP_RETRY_INITIAL_DELAY_MS,
  maxDelayMs = PUBLISHER_STARTUP_RETRY_MAX_DELAY_MS,
): number {
  return Math.min(maxDelayMs, initialDelayMs * 2 ** Math.max(0, failures - 1));
}

export interface PublisherStartupRetryOptions {
  /** One complete startup attempt. It honours `signal` and reports a failure as an outcome. */
  readonly start: () => Promise<PublisherStartupOutcome>;
  /** Makes a settled outcome the daemon's live publisher state. */
  readonly setState: (outcome: PublisherStartupOutcome) => void;
  /** The daemon's startup controller signal; shutdown aborts it. */
  readonly signal: AbortSignal;
  readonly log: (message: string) => void;
  readonly initialDelayMs?: number;
  readonly maxDelayMs?: number;
}

/**
 * The daemon's deferred async-publisher startup. A failure that
 * {@link isTransientPublisherStartupFailure} accepts is retried with capped exponential backoff.
 * The live state is not touched meanwhile, so it stays the initial `publisher_starting`
 * (retryable, no operator action) and status and error responses keep their shapes. Any other
 * outcome becomes the live state, as before. Attempts run one at a time. Once `signal` aborts, no
 * attempt starts, a pending wait ends at once, and a runtime that finished starting after the
 * abort is stopped instead of published.
 */
export async function runPublisherStartupWithRetry(options: PublisherStartupRetryOptions): Promise<void> {
  const { signal, log } = options;
  for (let failures = 1; !signal.aborted; failures += 1) {
    const outcome = await options.start();
    if (signal.aborted) {
      await outcome.runtime?.stop();
      return;
    }
    if (!('error' in outcome) || !isTransientPublisherStartupFailure(outcome.error)) {
      options.setState(outcome);
      if ('error' in outcome) log(`Async publisher startup failed: ${errorText(outcome.error)}`);
      return;
    }
    const delayMs = publisherStartupRetryDelayMs(failures, options.initialDelayMs, options.maxDelayMs);
    log(
      `Async publisher startup attempt ${failures} failed: ${errorText(outcome.error)}; `
        + `retrying in ${Math.round(delayMs / 1000)}s`,
    );
    await waitUnlessAborted(delayMs, signal);
  }
}

function errorText(error: unknown): string {
  return String((error as { message?: unknown } | null | undefined)?.message ?? error);
}

/** Resolves after `delayMs`, or at once when `signal` aborts, leaving no timer or listener behind. */
function waitUnlessAborted(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, delayMs);
    timer.unref?.();
    signal.addEventListener('abort', finish, { once: true });
  });
}
