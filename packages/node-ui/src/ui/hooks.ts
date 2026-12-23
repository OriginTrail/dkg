import { viewSession, type ViewParam, type ViewRead, type ViewRequest } from './lib/view-cache.js';
import { useMemo, useState, useEffect, useCallback, useRef } from 'react';
import { apiTokenSurvivesReload, currentApiToken } from './lib/apiToken.js';
import { truncateAddress } from './lib/format.js';

const RELOADED_FOR_401_KEY = '__dkg_401_reloaded';

// Storage can throw when site data is blocked; treat that as "already retried"
// so a 401 never becomes a reload loop.
function reloadedFor401(): boolean {
  try {
    return window.sessionStorage.getItem(RELOADED_FOR_401_KEY) === '1';
  } catch {
    return true;
  }
}

function markReloadedFor401(): boolean {
  try {
    window.sessionStorage.setItem(RELOADED_FOR_401_KEY, '1');
    return true;
  } catch {
    return false;
  }
}

/** Fetch on mount or an interval. A scope may be a string or a stable opaque request identity. */
export function useFetch<T>(
  fetcher: () => Promise<T>, deps: unknown[] = [], intervalMs = 0,
  options: { scope?: unknown; retention?: 'keep' | 'scope'; enabled?: boolean } = {},
) {
  return useRead(() => fetcher(), deps, intervalMs, options);
}

export function useAbortableFetch<T>(
  fetcher: (signal: AbortSignal) => Promise<T>, deps: unknown[] = [], intervalMs = 0,
  options: { scope?: unknown; retention?: 'keep' | 'scope'; enabled?: boolean; refreshOnVisibility?: boolean; clearOnAccessDenied?: boolean; deferInvalidation?: (error: ReadFailure) => boolean } = {},
) {
  return useRead(fetcher, deps, intervalMs, options);
}

/** Every primitive request parameter doubles as a cache discriminator and a React dependency. */
export function useViewFetch<A extends ViewParam[], T>(
  request: ViewRequest<A, T>, params: NoInfer<A>, intervalMs: number,
  options: { scope?: ViewParam; enabled?: boolean } = {},
) {
  const view = request.bind(params, options.scope);
  return useRead(() => view.load(), params, intervalMs, { enabled: options.enabled, view });
}

type ReadFailure = { message: string; status?: number; name?: string; retryAfterMs?: number };

function useRead<T>(
  fetcher: (signal: AbortSignal) => Promise<T>,
  deps: unknown[] = [],
  intervalMs = 0,
  options: { scope?: unknown; retention?: 'keep' | 'scope'; enabled?: boolean; refreshOnVisibility?: boolean; clearOnAccessDenied?: boolean; deferInvalidation?: (error: ReadFailure) => boolean; view?: ViewRead<T> } = {},
): { data: T | null; loading: boolean; refreshing: boolean; error: string | null; failure: ReadFailure | null; refresh: () => void; refreshIfIdle: () => void; invalidate: () => void } {
  const { enabled = true, view, refreshOnVisibility = true, deferInvalidation } = options;
  const session = view ? viewSession() : undefined;
  const key = view?.key;
  const identity = useMemo(() => ({ session, key, scope: options.scope }), [session, key, options.scope]);
  const scope = view ? identity : options.scope;
  const retention = view ? 'scope' : options.retention ?? 'keep';
  const [data, setData] = useState<{ scope?: unknown; value: T } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ReadFailure & { scope?: unknown } | null>(null);
  const startedScope = useRef(scope);
  const request = useRef<AbortController | null>(null);
  const dirty = useRef(false);

  const load = useCallback(async function read(force = true): Promise<void> {
    if (!enabled) return;
    // A slow poll must still be allowed to publish its result. Interval ticks
    // coalesce while it runs; explicit refreshes may supersede an old read.
    if (!force && request.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    dirty.current = false;
    try {
      const result = await fetcher(controller.signal);
      if (request.current === controller) {
        view?.keep(session, result);
        setData({ scope, value: result });
        setError(null);
      }
    } catch (err: any) {
      if (request.current === controller) {
        if ((view || options.clearOnAccessDenied) && (err?.status === 401 || err?.status === 403)) {
          session?.invalidate();
          setData(null);
        }
        if (err?.status === 401) {
          const hasToken = currentApiToken() !== undefined;
          // Reload once to pick up a rotated token — but only when the token
          // survives the reload; one held only in this page would be lost.
          if (hasToken && apiTokenSurvivesReload() && !reloadedFor401() && markReloadedFor401()) {
            window.location.reload();
            return;
          }
          setError({ scope, message: hasToken
            ? 'Authentication expired: refresh the page.'
            : 'API token required — enter it at the top of the page.' });
          return;
        }
        // A refresh queued during the failed request must also respect backoff.
        if (err && deferInvalidation?.(err)) dirty.current = false;
        setError({ scope, message: err?.message ?? 'Request failed', status: err?.status, name: err?.name, retryAfterMs: err?.retryAfterMs });
      }
    } finally {
      if (request.current === controller) {
        request.current = null;
        setLoading(false);
        if (dirty.current) void read(false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, scope, deferInvalidation, options.clearOnAccessDenied, ...deps]);

  useEffect(() => {
    startedScope.current = scope;
    setLoading(enabled);
    if (enabled) load();
    let timer: ReturnType<typeof setInterval> | null = null;
    const startTimer = () => {
      if (!enabled || intervalMs <= 0 || timer) return;
      timer = setInterval(() => { void load(false); }, intervalMs);
    };
    const stopTimer = () => {
      if (!timer) return;
      clearInterval(timer);
      timer = null;
    };
    // Pause polling while the tab is hidden (BUG-007). On the dashboard
    // alone, ~14 components polled `/api/wallets/balances` and friends
    // every 10–60s independently of tab visibility — when the user
    // switches away the daemon kept absorbing all of them. The
    // visibility listener stops the timer when hidden and fires one
    // immediate refresh on resume so stale data is replaced fast.
    const onVisibility = () => {
      if (typeof document === 'undefined') return;
      if (document.hidden) stopTimer();
      else { if (refreshOnVisibility) void load(false); startTimer(); }
    };
    if (typeof document === 'undefined' || !document.hidden) startTimer();
    if (enabled && typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
    return () => {
      dirty.current = false;
      request.current?.abort();
      request.current = null;
      stopTimer();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [load, intervalMs, refreshOnVisibility]);

  // Scoped reads retain data during a refresh, but never expose another
  // selection's data or error, including the render before effects run.
  const pending = enabled && (loading || (retention === 'scope' && startedScope.current !== scope));
  const own = retention !== 'scope' || data?.scope === scope;
  const cached = !own && pending && view ? view.cached(session) : null;
  return {
    data: own ? data?.value ?? null : cached,
    loading: pending && cached === null,
    refreshing: cached !== null,
    failure: retention === 'scope' && error?.scope !== scope ? null : error,
    error: retention === 'scope' && error?.scope !== scope ? null : error?.message ?? null,
    refresh: load,
    refreshIfIdle: useCallback(() => { void load(false); }, [load]),
    invalidate: () => {
      if (request.current === null) void load(false);
      else dirty.current = true;
    },
  };
}

/** Format bytes to human-readable string. */
export function formatBytes(bytes: number | null | undefined): string {
  if (bytes == null) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1048576) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1073741824) return `${(bytes / 1048576).toFixed(1)} MB`;
  return `${(bytes / 1073741824).toFixed(2)} GB`;
}

/** Format milliseconds to human-readable duration. */
export function formatDuration(ms: number | null | undefined): string {
  if (ms == null) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 3600000) return `${Math.floor(ms / 60000)}m ${Math.floor((ms % 60000) / 1000)}s`;
  const h = Math.floor(ms / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  return `${h}h ${m}m`;
}

/** Format a unix timestamp to local time string. */
/**
 * Render a timestamp as a date-aware short label (BUG-003).
 *
 * Same-day events show only `H:MM:SS` (the dense form historical
 * callers depend on for the realtime-tailing log views), entries from
 * earlier in the same week show `Wed 14:02`, and anything older shows
 * `Mar 11 14:02`. The previous implementation used
 * `toLocaleTimeString()` unconditionally, so a column showing 100 ops
 * displayed every entry as a clock — three days vs three minutes was
 * indistinguishable. Hovering still surfaces the full date+time via
 * the caller's `title` attribute when set.
 */
export function formatTime(ts: number | string | Date | null | undefined, now: Date = new Date()): string {
  if (ts == null || ts === '') return '—';
  const d = ts instanceof Date ? ts : new Date(ts);
  if (Number.isNaN(d.getTime())) return '—';
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) {
    return `Yesterday ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
  }
  const diffMs = now.getTime() - d.getTime();
  if (diffMs >= 0 && diffMs < 7 * 24 * 60 * 60 * 1000) {
    return `${d.toLocaleDateString(undefined, { weekday: 'short' })} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
  }
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

/** Shorten a UUID or peer ID. */
export function shortId(id: string | null | undefined, len = 8): string {
  if (!id) return '—';
  if (id.length <= len * 2) return id;
  return truncateAddress(id, len, 4);
}
