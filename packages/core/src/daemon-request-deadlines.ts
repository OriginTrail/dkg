/**
 * Client-side deadlines for daemon HTTP requests, shared by the CLI and MCP
 * clients so both give every route the same deadline and read the same
 * environment overrides. Below them, when an agent client repeats a read the
 * daemon answered with "try again shortly", and how long a client waits before
 * it repeats a request answered with the retryable authority 503.
 */

import { retryAfterMs } from '../runtime/daemon-authority-retry.mjs';
import { MAX_NODE_TIMER_DELAY_MS } from './node-timer.js';
import { isTransportTimeoutError } from './request-abort-lifecycle.js';

/** Deadline for GET reads, which answer from local daemon state. */
export const DAEMON_READ_TIMEOUT_MS = 30_000;

/**
 * Deadline for the GET lists in {@link DAEMON_LIST_READ_ROUTES}, which walk
 * every context graph, sub-graph, PCA or publisher job (the PCA list reads
 * each account from the chain). It matches the node UI's graph-list deadline
 * and never falls below the read deadline.
 */
export const DAEMON_LIST_READ_TIMEOUT_MS = 60_000;

/** Paths, without a query string, of the GET routes that take the list deadline. */
export const DAEMON_LIST_READ_ROUTES: ReadonlySet<string> = new Set([
  '/api/context-graph/list',
  '/api/sub-graph/list',
  '/api/pca',
  '/api/publisher/jobs',
]);

/**
 * Deadline for every other request: several wait on peers or the chain.
 * `vm/publish` holds the request open for the publisher's storage-ACK window
 * (`ACK_TIMEOUT_MS`, 120 s, in packages/publisher/src/ack-collector.ts) plus
 * chain confirmation; registration, PCA and wallet routes wait for their
 * transactions. It stays under the 300 s Node's fetch waits on its own, so this
 * deadline, and a long mutation's outcome-unknown report, comes first.
 */
export const DAEMON_LONG_TIMEOUT_MS = 240_000;

/** Environment overrides, in ms, for the read and long deadlines. */
export const DAEMON_READ_TIMEOUT_ENV = 'DKG_API_READ_TIMEOUT_MS';
export const DAEMON_LONG_TIMEOUT_ENV = 'DKG_API_LONG_TIMEOUT_MS';

export type DaemonRequestDeadlineClass = 'read' | 'list-read' | 'long';

export interface DaemonRequestRoute {
  readonly method: string;
  /** The request path; a query string is ignored. */
  readonly path: string;
}

/**
 * The route or path without its query string. A plain `indexOf` keeps this
 * linear on any input (a `/\?.*$/` replace is flagged by CodeQL as
 * polynomial on strings with many `?`).
 */
function withoutQuery(route: string): string {
  const query = route.indexOf('?');
  return query === -1 ? route : route.slice(0, query);
}

/** GET reads take the read class (the list class for the list routes); every other method the long class. */
export function classifyDaemonRequestDeadline(
  route: DaemonRequestRoute,
): DaemonRequestDeadlineClass {
  if (route.method !== 'GET') return 'long';
  return DAEMON_LIST_READ_ROUTES.has(withoutQuery(route.path)) ? 'list-read' : 'read';
}

export interface DaemonRequestDeadlineOptions {
  /** Deadline in ms for GET reads (default `DKG_API_READ_TIMEOUT_MS`, else 30 000). */
  readonly readTimeoutMs?: number;
  /**
   * Deadline in ms for every other request (default `DKG_API_LONG_TIMEOUT_MS`,
   * else 240 000; never below the read deadline).
   */
  readonly longTimeoutMs?: number;
}

export interface DaemonRequestDeadlines {
  readonly readTimeoutMs: number;
  readonly listReadTimeoutMs: number;
  readonly longTimeoutMs: number;
  /** The deadline, in ms, of one request by its method and path. */
  timeoutMsFor(route: DaemonRequestRoute): number;
}

/** A deadline override from the environment; unset or empty means none. */
function timeoutFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
): number | undefined {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return undefined;
  const value = Number(raw);
  // A longer value would not survive as a timer: Node fires it after 1 ms.
  if (!/^\d+$/.test(raw) || value < 1 || value > MAX_NODE_TIMER_DELAY_MS) {
    throw new Error(
      `${name} must be a whole number of milliseconds from 1 to ${MAX_NODE_TIMER_DELAY_MS}, got "${raw}"`,
    );
  }
  return value;
}

/**
 * Resolve a client's deadlines once: an explicit option wins, then its
 * environment variable (validated only when it is consulted), then the
 * default. The list deadline never falls below the read deadline, nor the
 * long deadline below the read deadline.
 */
export function resolveDaemonRequestDeadlines(
  options: DaemonRequestDeadlineOptions = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): DaemonRequestDeadlines {
  const readTimeoutMs = options.readTimeoutMs
    ?? timeoutFromEnv(env, DAEMON_READ_TIMEOUT_ENV)
    ?? DAEMON_READ_TIMEOUT_MS;
  const listReadTimeoutMs = Math.max(DAEMON_LIST_READ_TIMEOUT_MS, readTimeoutMs);
  const longTimeoutMs = Math.max(
    options.longTimeoutMs ?? timeoutFromEnv(env, DAEMON_LONG_TIMEOUT_ENV) ?? DAEMON_LONG_TIMEOUT_MS,
    readTimeoutMs,
  );
  const byClass: Readonly<Record<DaemonRequestDeadlineClass, number>> = Object.freeze({
    read: readTimeoutMs,
    'list-read': listReadTimeoutMs,
    long: longTimeoutMs,
  });
  return Object.freeze({
    readTimeoutMs,
    listReadTimeoutMs,
    longTimeoutMs,
    timeoutMsFor: (route: DaemonRequestRoute) => byClass[classifyDaemonRequestDeadline(route)],
  });
}

/** How often a read is asked again, and the longest it waits before each time. */
export const DAEMON_READ_REPEATS = 2;
export const DAEMON_READ_REPEAT_MAX_WAIT_MS = 5_000;

/** The wait when the daemon names none, and the time a repeat must have left to be answered in. */
const DEFAULT_READ_REPEAT_WAIT_MS = 1_000;
const READ_REPEAT_MARGIN_MS = 1_000;

/** The daemon's request to try again shortly: a 503 with `retryable: true`. */
export interface DaemonRetryRequest {
  readonly afterMs: number;
  /** The same in words, for the error a client reports. */
  readonly hint: string;
}

/** Only these are harmless to repeat for sure: GET requests, and the query route, which only reads. */
function isDaemonRead({ method, path }: DaemonRequestRoute): boolean {
  return method === 'GET' || (method === 'POST' && withoutQuery(path) === '/api/query');
}

/**
 * What the daemon asks for in this answer, or `undefined` when it does not ask
 * to try again. A read with an `indeterminate` outcome ran into a limit of the
 * store: the same read would most likely do so again, so it gets `undefined` too.
 */
export function daemonRetryRequest(
  route: DaemonRequestRoute,
  answer: Pick<Response, 'status' | 'headers'>,
  body: unknown,
): DaemonRetryRequest | undefined {
  if (answer.status !== 503) return undefined;
  const { retryable, outcome } = (body ?? {}) as { retryable?: unknown; outcome?: unknown };
  if (retryable !== true) return undefined;
  const afterMs = retryAfterMs(answer.headers.get('retry-after')) ?? DEFAULT_READ_REPEAT_WAIT_MS;
  const hint = `The node asks to try again after ${Math.ceil(afterMs / 1_000)} s`;
  if (isDaemonRead(route)) return outcome === 'indeterminate' ? undefined : { afterMs, hint: `${hint}.` };
  const applied = outcome === 'indeterminate' ? ' It may already have been applied, in full or in part.' : '';
  return { afterMs, hint: `${hint}, with the same request.${applied}` };
}

/**
 * Send a request, and a read again while the daemon asks to try again shortly.
 * `send` rejects with an error whose `retry` is the {@link daemonRetryRequest}
 * of the answer. That error stands when the request is not a read, the repeats
 * are spent, the daemon asks for a longer wait than a repeat may take, or the
 * caller's `timeoutMs` has no room for the wait and another answer. When a
 * repeat runs into that limit, the daemon's last answer is thrown, not the timeout.
 */
export async function repeatDaemonRead<T>(
  route: DaemonRequestRoute,
  timeoutMs: number,
  send: () => Promise<T>,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let refusal: unknown;
  for (let repeats = isDaemonRead(route) ? DAEMON_READ_REPEATS : 0; ; repeats -= 1) {
    try {
      return await send();
    } catch (err) {
      if (refusal !== undefined && isTransportTimeoutError(err)) throw refusal;
      const waitMs = (err as { retry?: DaemonRetryRequest } | null | undefined)?.retry?.afterMs;
      if (repeats === 0 || waitMs === undefined || waitMs > DAEMON_READ_REPEAT_MAX_WAIT_MS
        || Date.now() + waitMs + READ_REPEAT_MARGIN_MS >= deadline) throw err;
      refusal = err;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

// Preserve the public client API while scripts execute this same build-free policy.
export {
  READ_AUTHORITY_CODE as DAEMON_READ_AUTHORITY_UNAVAILABLE_CODE,
  AUTHORITY_CODE as DAEMON_AUTHORITY_UNAVAILABLE_CODE,
  RETRYABLE_AUTHORITY_CODES as DAEMON_RETRYABLE_AUTHORITY_CODES,
  AUTHORITY_RETRY_DELAYS_MS as DAEMON_AUTHORITY_RETRY_DELAYS_MS,
  AUTHORITY_RETRY_MAX_DELAY_MS as DAEMON_AUTHORITY_RETRY_MAX_DELAY_MS,
  isRetryableAuthorityAnswer as isRetryableDaemonAuthorityAnswer,
  retryAfterMs as parseDaemonRetryAfterMs,
  authorityRetryDelayMs as daemonAuthorityRetryDelayMs,
} from '../runtime/daemon-authority-retry.mjs';
