import { post } from './http.js';
import type { FeedEvent } from './hooks/activity-event.js';

export async function peerPromotions(contextGraphId: string) {
  const { events } = await post<{ events: FeedEvent[] }>('/api/query/peer-promotions', { contextGraphId });
  return events;
}
