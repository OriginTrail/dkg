import { authHeaders, BASE, fetchBoundedJson, HttpError } from './http.js';
import type { FeedEvent } from './hooks/activity-event.js';

export async function peerPromotions(contextGraphId: string, signal?: AbortSignal) {
  const { response, body } = await fetchBoundedJson(BASE + '/api/query/peer-promotions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ contextGraphId }), signal,
  }, { timeoutMs: 10_000, maxResponseBytes: null }).catch(error => {
    if (!signal?.aborted && error instanceof TypeError) {
      throw Object.assign(new Error(error.message, { cause: error }), { name: 'NetworkError' });
    }
    throw error;
  });
  if (!response.ok) {
    const header = response.headers.get('Retry-After')?.trim();
    const delay = header && /^\d+$/.test(header) ? Number(header) * 1_000 : Date.parse(header ?? '') - Date.now();
    throw new HttpError(response.status, (body as { error?: string } | null)?.error, body,
      Number.isFinite(delay) ? Math.max(0, delay) : undefined);
  }
  const { events, retryable } = body as { events: FeedEvent[]; retryable?: boolean };
  return { events, retryable: retryable === true };
}
