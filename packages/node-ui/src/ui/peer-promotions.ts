import { post } from './http.js';
import type { FeedEvent } from './hooks/activity-event.js';

export async function peerPromotions(contextGraphId: string, signal?: AbortSignal) {
  const { events } = await post<{ events: FeedEvent[] }>('/api/query/peer-promotions', { contextGraphId }, signal);
  return events;
}
