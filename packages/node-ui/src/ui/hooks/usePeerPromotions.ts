import { useEffect, useRef, useState } from 'react';
import { isMemoryGraphEventRelevant, MEMORY_GRAPH_REFRESH_DEBOUNCE_MS, useNodeEvents } from './useNodeEvents.js';
import { useFetch } from '../hooks.js';
import { peerPromotions } from '../peer-promotions.js';
import { useAgentsStore } from '../stores/agents.js';

export function usePeerPromotions(contextGraphId: string | undefined, active = true) {
  const peer = useAgentsStore(s => s.nodeStatus?.peerId);
  const [retry, setRetry] = useState<AbortSignal | null>(null);
  const result = useFetch(
    async signal => {
      try {
        let partial = false;
        const events = await peerPromotions(contextGraphId!, signal, () => { partial = true; });
        if (!signal.aborted) setRetry(partial ? signal : null);
        return events;
      } catch (error) {
        const failure = error as { status?: number; name?: string } | null;
        if (!signal.aborted) setRetry(failure?.status === 503 || failure?.name === 'TimeoutError' ? signal : null);
        throw error;
      }
    }, [contextGraphId, peer], 0,
    { enabled: active && Boolean(contextGraphId && peer), scope: JSON.stringify([contextGraphId, peer]), retention: 'scope' },
  );
  // An incomplete catalog can recover without another graph event. Keep the
  // last complete result in this scope and avoid overlapping refreshes.
  const { refreshIfIdle } = result;
  useEffect(() => {
    if (!active || !contextGraphId || !peer || !retry || retry.aborted) return;
    const timer = setTimeout(() => { if (!retry.aborted) refreshIfIdle(); }, 5_000);
    return () => clearTimeout(timer);
  }, [retry, active, contextGraphId, peer, refreshIfIdle]);
  const pending = useRef<ReturnType<typeof setTimeout> | null>(null);
  useNodeEvents(event => {
    if (!active || !contextGraphId || !peer || pending.current !== null) return;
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
  }, [contextGraphId, peer, active]);
  return result;
}
