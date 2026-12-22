/**
 * Client-side deadlines for daemon HTTP requests, shared by the CLI and MCP
 * clients so both give every route the same deadline and read the same
 * environment overrides. Below them, how long a client waits before it repeats
 * a request the daemon answered with its retryable authority 503.
 */

import { startRequestAbortLifecycle } from './request-abort-lifecycle.js';
import { authorityRetryDelayMs, isRetryableAuthorityAnswer, RETRYABLE_AUTHORITY_CODES } from '../runtime/daemon-authority-retry.mjs';
import { MAX_NODE_TIMER_DELAY_MS } from './node-timer.js';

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

const RETRY_RESERVE_MS = 1_000;

/** Only GETs and the two read-only POST routes share the ordinary read policy. */
export function isDaemonRead({ method, path }: DaemonRequestRoute): boolean {
  return method === 'GET' || (method === 'POST'
    && ['/api/query', '/api/profile/query-catalog/read'].includes(withoutQuery(path)));
}

export function daemonReadReplayCodes(route: DaemonRequestRoute): readonly string[] {
  return isDaemonRead(route) ? RETRYABLE_AUTHORITY_CODES : [];
}

export function daemonAuthorityRetryWaitMs(
  response: Pick<Response, 'status' | 'headers'>, body: unknown, retry: number,
  repeatOn: readonly string[] | undefined, remainingMs: number,
): number | null {
  if (!isRetryableAuthorityAnswer(response.status, body, repeatOn)) return null;
  const wait = authorityRetryDelayMs(retry, response.headers.get('retry-after'));
  return wait !== null && wait + RETRY_RESERVE_MS < remainingMs ? wait : null;
}

export interface DaemonRequestBudget {
  readonly signal: AbortSignal;
  readonly caller?: AbortSignal;
  release?(): void;
  remainingMs(): number;
}

export function daemonRequestBudget(timeoutMs: number, caller?: AbortSignal): DaemonRequestBudget {
  const end = performance.now() + timeoutMs;
  const remainingMs = () => end - performance.now();
  if (!caller) return { signal: AbortSignal.timeout(timeoutMs), remainingMs };
  // Keep the deadline alive independently of the combined signal on older Node releases.
  const { signal, dispose } = startRequestAbortLifecycle(timeoutMs, [caller]);
  return { signal, caller, release: dispose, remainingMs };
}

/** The request owns its deadline through retries and the last body read. */
export async function withDaemonRequestBudget<T>(
  timeoutMs: number,
  run: (budget: DaemonRequestBudget) => Promise<T>,
  mapFailure: (error: unknown, signal: AbortSignal) => unknown,
  caller?: AbortSignal,
): Promise<T> {
  const budget = daemonRequestBudget(timeoutMs, caller);
  try {
    return await run(budget);
  } catch (error) {
    throw mapFailure(error, budget.signal);
  } finally {
    budget.release?.();
  }
}

export function decodeDaemonBody(text: string): unknown {
  try { return JSON.parse(text); } catch { return undefined; }
}

/** Error bodies are consumed once. A received status survives a broken body stream. */
export async function fetchDaemonReadWithRetry(
  repeatOn: readonly string[], { signal, caller, remainingMs }: DaemonRequestBudget,
  send: (signal: AbortSignal) => Promise<Response>,
  failure: (error: DaemonResponseFailure) => Error = error => error,
): Promise<Response> {
  for (let retry = 0; ; retry++) {
    signal.throwIfAborted();
    const response = await send(signal);
    if (response.ok) return response;
    let text: string;
    try { text = await readDaemonText(response, caller); }
    catch (error) {
      if (error instanceof DaemonResponseFailure) throw failure(error);
      throw error;
    }
    const body = decodeDaemonBody(text);
    const refusal = () => failure(new DaemonResponseFailure(response, 'http', text, body));
    const wait = repeatOn.length && !signal.aborted
      ? daemonAuthorityRetryWaitMs(response, body, retry, repeatOn, remainingMs()) : null;
    if (wait === null) throw refusal();
    signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const cancel = () => { clearTimeout(timer); reject(signal.reason); };
      const timer = setTimeout(() => { signal.removeEventListener('abort', cancel); resolve(); }, wait);
      signal.addEventListener('abort', cancel, { once: true });
    });
    if (remainingMs() <= RETRY_RESERVE_MS) throw refusal();
  }
}

/** Preserve the received status and whether the body was complete for the client's error policy. */
export class DaemonResponseFailure extends Error {
  constructor(readonly response: Response, readonly phase: 'http' | 'body', readonly text: string,
    readonly data: unknown, cause?: unknown) {
    super(`Daemon HTTP ${response.status} (${phase})`, { cause });
  }
  get status(): number { return this.response.status; }
}

async function readDaemonText(response: Response, caller?: AbortSignal): Promise<string> {
  let text: string;
  try { text = await response.text(); }
  catch (cause) {
    caller?.throwIfAborted();
    throw new DaemonResponseFailure(response, 'body', '', undefined, cause);
  }
  caller?.throwIfAborted();
  return text;
}

export async function fetchDaemonTextWithRetry(
  repeatOn: readonly string[], budget: DaemonRequestBudget, send: (signal: AbortSignal) => Promise<Response>,
): Promise<string> {
  const response = await fetchDaemonReadWithRetry(repeatOn, budget, send);
  return readDaemonText(response, budget.caller);
}
