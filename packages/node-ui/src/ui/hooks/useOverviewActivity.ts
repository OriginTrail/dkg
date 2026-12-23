import { assertionFeedEvent, mergeActivity } from './activity-event.js';
import { useAssertionLifecycleEvents } from './useAssertionLifecycleEvents.js';
import { useMemoryGraphEvents } from './useNodeEvents.js';
import { usePeerPromotions } from './usePeerPromotions.js';

/** Sources resolve independently. Keep the timeline present while loading so
 * the feed never falls back to entity creation dates on the Overview. */
export function useOverviewActivity(contextGraphId: string, active: boolean) {
  const local = useAssertionLifecycleEvents(contextGraphId, active);
  const peer = usePeerPromotions(contextGraphId, active);
  useMemoryGraphEvents(active ? contextGraphId : '', () => {
    if (active) local.invalidate();
  }, { layers: ['swm'] });
  const refresh = () => { if (active) { local.refresh(); peer.refresh(); } };
  return {
    refresh,
    events: active ? mergeActivity(local.events.map(assertionFeedEvent), peer.data ?? []) : undefined,
    error: active ? local.error ?? peer.error : null,
  };
}
