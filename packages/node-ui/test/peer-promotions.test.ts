import { mergeActivity, type FeedEvent } from '../src/ui/hooks/activity-event.js';
import { afterEach, expect, it, vi } from 'vitest';
import { peerPromotions } from '../src/ui/peer-promotions.js';
import { buildLifecycleActivityRows } from '../src/ui/hooks/useProjectActivity.js';

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('renders typed remote promotions without constructing a browser query', async () => {
  const op = { eventUri: 'urn:op', agentUri: 'did:dkg:agent:b', kind: 'promoted', publishedAt: '2026-01-01T00:00:00Z' };
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ events: [
    { ...op, subjectUri: 'urn:ka', subGraph: 'sales', timeSource: 'finalized' },
    { ...op, eventUri: 'urn:legacy', subjectUri: 'urn:root' },
  ] }));
  vi.stubGlobal('fetch', fetch);
  const { signal } = new AbortController();
  const peer = await peerPromotions('cg', signal);
  expect(fetch).toHaveBeenCalledWith('/api/query/peer-promotions', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ contextGraphId: 'cg' }), signal: expect.any(AbortSignal),
  }));
  expect(buildLifecycleActivityRows(peer.events)).toMatchObject([
    { authorUri: 'did:dkg:agent:b', entity: { uri: 'urn:ka' }, subGraph: 'sales', event: 'promoted', timeSource: 'finalized' },
    { entity: { uri: 'urn:root' }, event: 'promoted' },
  ]);
});

it('expires a stalled response and forwards a change of scope', async () => {
  vi.useFakeTimers();
  const fetch = vi.fn(async () => ({ ok: true, json: () => new Promise(() => {}) }));
  vi.stubGlobal('fetch', fetch);
  const stalled = expect(peerPromotions('cg')).rejects.toMatchObject({
    name: 'TimeoutError', message: 'Request timed out after 10s',
  });
  await vi.advanceTimersByTimeAsync(10_000);
  await stalled;
  const next = new AbortController();
  const reading = peerPromotions('next', next.signal);
  next.abort(new Error('graph changed'));
  await expect(reading).rejects.toThrow('graph changed');
});

it('keeps readable events and the overflow row while requesting another partial-page read', async () => {
  const events = Array.from({ length: 41 }, (_, i) => ({ eventUri: 'urn:op:' + i }));
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ events, retryable: true }))
    .mockResolvedValueOnce(Response.json({ events: events.slice(0, 40) })));
  expect(await peerPromotions('cg')).toEqual({ events, retryable: true });
  expect(await peerPromotions('cg')).toEqual({ events: events.slice(0, 40), retryable: false });
});

it('exposes the server retry delay for rate-limited feeds', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'busy' }, {
    status: 429, headers: { 'Retry-After': '8' },
  })));
  await expect(peerPromotions('cg')).rejects.toMatchObject({ status: 429, retryAfterMs: 8_000 });
});

it('deduplicates relayed shares by operation and scope without collapsing an asset history', () => {
  const local: FeedEvent = { eventUri: 'urn:event', subjectUri: 'urn:assertion', kind: 'promoted',
    publishedAt: '2026-01-01T00:00:00Z', agentUri: 'urn:author', shareOperationId: 'operation-1' };
  const peer = { ...local, eventUri: 'urn:remote', subjectUri: 'urn:asset' };
  const next = { ...peer, eventUri: 'urn:next', shareOperationId: 'operation-2' };
  const other = { ...peer, subGraph: 'other' };
  const legacy = { ...peer, shareOperationId: undefined };
  expect(mergeActivity([local], [peer, next, other, legacy])).toEqual([local, next, other, legacy]);
});

it('distinguishes a failed POST from a caller cancellation', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
  await expect(peerPromotions('cg')).rejects.toMatchObject({ name: 'NetworkError' });
  await expect(peerPromotions('cg', AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
});
