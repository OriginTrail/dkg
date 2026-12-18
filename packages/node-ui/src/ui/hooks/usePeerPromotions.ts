import { useEffect, useRef } from 'react';
import { isMemoryGraphEventRelevant, MEMORY_GRAPH_REFRESH_DEBOUNCE_MS, useNodeEvents } from './useNodeEvents.js';
import { useFetch } from '../hooks.js';
import { peerPromotions } from '../peer-promotions.js';
import { useAgentsStore } from '../stores/agents.js';

export function usePeerPromotions(contextGraphId: string | undefined, active = true) {
  const peer = useAgentsStore(s => s.nodeStatus?.peerId);
  const result = useFetch(
    signal => peerPromotions(contextGraphId!, signal), [contextGraphId, peer], 0,
    { enabled: active && Boolean(contextGraphId && peer), scope: JSON.stringify([contextGraphId, peer]), retention: 'scope' },
  );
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
