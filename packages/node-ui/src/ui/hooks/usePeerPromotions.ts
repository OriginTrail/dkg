import { useFetch } from '../hooks.js';
import { peerPromotions } from '../peer-promotions.js';
import { useAgentsStore } from '../stores/agents.js';

export function usePeerPromotions(contextGraphId: string | undefined) {
  const peer = useAgentsStore(s => s.nodeStatus?.peerId);
  return useFetch(
    signal => peerPromotions(contextGraphId!, signal), [contextGraphId, peer], 0,
    { enabled: Boolean(contextGraphId && peer), scope: JSON.stringify([contextGraphId, peer]), retention: 'scope' },
  );
}
