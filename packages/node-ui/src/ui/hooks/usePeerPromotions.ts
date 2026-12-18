import { useCallback, useEffect, useRef, useState } from 'react';
import { isMemoryGraphEventRelevant, MEMORY_GRAPH_REFRESH_DEBOUNCE_MS, useNodeEvents } from './useNodeEvents.js';
import { useAbortableFetch } from '../hooks.js';
import { peerPromotions } from '../peer-promotions.js';
import { useAgentsStore } from '../stores/agents.js';

function hasRetryDeadline(error: { status?: number; retryAfterMs?: number }) {
  return error.retryAfterMs != null && (error.status === 429 || error.status === 503);
}

export function usePeerPromotions(contextGraphId: string | undefined, active = true) {
  const peer = useAgentsStore(s => s.nodeStatus?.peerId);
  const scope = JSON.stringify([contextGraphId, peer]);
  // This timer survives Overview deactivation. Disabling the request itself
  // also covers the automatic initial read on reactivation.
  const deadlines = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const [limited, setLimited] = useState<ReadonlySet<string>>(() => new Set());
  const defer = useCallback((error: Parameters<typeof hasRetryDeadline>[0]) => {
    if (!hasRetryDeadline(error)) return false;
    const delay = Math.min(2_147_483_647, Math.max(1_000, error.retryAfterMs!));
    clearTimeout(deadlines.current.get(scope));
    setLimited(previous => new Set(previous).add(scope));
    deadlines.current.set(scope, setTimeout(() => {
      deadlines.current.delete(scope);
      setLimited(previous => {
        const next = new Set(previous);
        next.delete(scope);
        return next;
      });
    }, delay));
    return true;
  }, [scope]);
  useEffect(() => {
    const timers = deadlines.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);
  const coolingDown = limited.has(scope);
  // Revocation suppresses future graph events. Recheck while Overview is
  // visible so a lost grant clears retained rows even on a healthy stream.
  const result = useAbortableFetch(
    signal => peerPromotions(contextGraphId!, signal), [contextGraphId, peer], 30_000,
    { enabled: active && !coolingDown && Boolean(contextGraphId && peer), scope, retention: 'scope',
      refreshOnVisibility: false, clearOnAccessDenied: true, deferInvalidation: defer },
  );
  // A settled failure retains the prior page. Only retry the latest
  // outcome for this graph, never a superseded request or a prior scope.
  const { refreshIfIdle, data, failure } = result;
  const retry = failure
    ? (failure.status === 429 || failure.status === 503 || failure.name === 'TimeoutError' || failure.name === 'NetworkError') && failure
    : data?.retryable && data;
  const delay = Math.min(2_147_483_647, Math.max(1_000, failure?.retryAfterMs ?? 5_000));
  useEffect(() => {
    if (!active || !contextGraphId || !peer || !retry || (failure && hasRetryDeadline(failure))) return;
    const timer = setTimeout(refreshIfIdle, delay);
    return () => clearTimeout(timer);
  }, [retry, delay, active, contextGraphId, peer, refreshIfIdle, failure]);
  // The scheduled retry observes all changes up through its deadline.
  // Visibility and event refreshes observe the same deadline. Keep the
  // scheduled retry as the only automatic read while under Retry-After.
  useEffect(() => {
    if (!active || !contextGraphId || !peer || coolingDown || typeof document === 'undefined') return;
    const resume = () => { if (!document.hidden) refreshIfIdle(); };
    document.addEventListener('visibilitychange', resume);
    return () => document.removeEventListener('visibilitychange', resume);
  }, [contextGraphId, peer, active, coolingDown, refreshIfIdle]);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  useNodeEvents(event => {
    if (!active || !contextGraphId || !peer || coolingDown || pending.current !== null) return;
    if (event.type !== 'connected' && (event.type !== 'memory_graph_changed'
      || !isMemoryGraphEventRelevant(event.data, contextGraphId, ['swm']))) return;
    pending.current = setTimeout(() => {
      pending.current = null;
      result.invalidate();
    }, MEMORY_GRAPH_REFRESH_DEBOUNCE_MS);
  });
  useEffect(() => () => {
    if (pending.current !== null) clearTimeout(pending.current);
    pending.current = null;
  }, [contextGraphId, peer, active, coolingDown]);
  return { ...result, data: data?.events ?? null };
}
