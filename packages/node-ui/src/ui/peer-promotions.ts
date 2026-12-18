import { authHeaders, BASE, fetchBoundedJson, HttpError } from './http.js';
import type { FeedEvent } from './hooks/activity-event.js';

export async function peerPromotions(contextGraphId: string, signal?: AbortSignal, onPartial?: () => void) {
  const { response, body } = await fetchBoundedJson(BASE + '/api/query/peer-promotions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ contextGraphId }), signal,
  }, { timeoutMs: 10_000, maxResponseBytes: null });
  if (!response.ok) throw new HttpError(response.status, (body as { error?: string })?.error, body);
  if ((body as { retryable?: boolean })?.retryable) onPartial?.();
  const { events } = body as { events: FeedEvent[] };
  return events;
}
