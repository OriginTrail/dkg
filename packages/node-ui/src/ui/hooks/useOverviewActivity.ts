import { assertionFeedEvent } from './activity-event.js';
import { useAssertionLifecycleEvents } from './useAssertionLifecycleEvents.js';
import { useMemoryGraphEvents } from './useNodeEvents.js';
import { usePeerPromotions } from './usePeerPromotions.js';

/** Sources resolve independently. Keep the timeline present while loading so
 * the feed never falls back to entity creation dates on the Overview. */
export function useOverviewActivity(contextGraphId: string, active: boolean) {
  const scope = active ? contextGraphId : undefined;
  const local = useAssertionLifecycleEvents(scope);
  const peer = usePeerPromotions(scope);
  const refresh = () => { if (active) peer.refresh(); };
  useMemoryGraphEvents(contextGraphId, peer.invalidate, { layers: ['swm'], coalesce: true, onConnected: active ? peer.invalidate : undefined });
  const sameGraph = local.resultContextGraphId === contextGraphId;
  return {
    refresh,
    events: active ? [...(sameGraph ? local.events.map(assertionFeedEvent) : []), ...(peer.data ?? [])] : undefined,
    error: active ? (sameGraph ? local.error : null) ?? peer.error : null,
  };
}
