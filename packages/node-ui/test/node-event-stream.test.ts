// The dashboard's live events: read with `fetch`, the token in the header, and
// reconnecting as before.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { subscribeNodeEvents, type NodeEvent } from '../src/ui/hooks/useNodeEvents.js';

/** A response body that the test writes to. */
function openResponse(init: ResponseInit = { headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const cancelled = vi.fn();
  const body = new ReadableStream<Uint8Array>({ start: (c) => { controller = c; }, cancel: cancelled });
  return {
    response: new Response(body, init),
    cancelled,
    write: (bytes: Uint8Array) => controller.enqueue(bytes),
    send: (text: string) => controller.enqueue(new TextEncoder().encode(text)),
    end: () => controller.close(),
    fail: () => controller.error(new Error('connection lost')),
  };
}

const fetchMock = vi.fn<typeof fetch>();
const settle = () => vi.advanceTimersByTimeAsync(0);
let events: NodeEvent[];
let unsubscribe: (() => void) | undefined;

async function subscribe(...streams: Array<ReturnType<typeof openResponse>>) {
  for (const stream of streams) fetchMock.mockResolvedValueOnce(stream.response);
  unsubscribe = subscribeNodeEvents((event) => events.push(event));
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('window', { __DKG_TOKEN__: 'served token' });
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  events = [];
});

afterEach(() => {
  unsubscribe?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('node event stream', () => {
  it('sends the token in the header and none in the address', async () => {
    await subscribe(openResponse());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/events');
    expect(init?.headers).toEqual({ Accept: 'text/event-stream', Authorization: 'Bearer served token' });
    expect(init?.cache).toBe('no-store');
  });

  it.each(['\n', '\r\n'])('reads events that arrive byte by byte, between comment lines (%j)', async (end) => {
    const stream = openResponse();
    await subscribe(stream);
    const text = [
      'event: connected', 'data: {}', '', ': heartbeat', '',
      'event: notification', 'data: {"type":', 'data:"größer"}', '',
      'event: join_request', '', // no data: nothing to deliver
      'event: unknown', 'data: {}', '',
      'event: project_synced', 'data: not JSON', '', '',
    ].join(end);
    for (const byte of new TextEncoder().encode(text)) stream.write(Uint8Array.of(byte));
    await settle();
    expect(events).toEqual([
      { type: 'connected', data: {} },
      { type: 'notification', data: { type: 'größer' } },
      { type: 'project_synced', data: {} },
    ]);
  });

  it.each(['end', 'fail'] as const)('connects again 3 seconds after the stream is lost (%s)', async (how) => {
    const first = openResponse();
    const second = openResponse();
    await subscribe(first, second);
    first.send('event: connected\ndata: {}\n\nevent: notification\ndata: {"cut":');
    await settle();
    first[how]();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    second.send('event: connected\ndata: {}\n\n');
    await settle();
    expect(events.map((event) => event.type)).toEqual(['connected', 'connected']);
  });

  it.each([
    ['a refused request', { status: 401, headers: { 'Content-Type': 'text/event-stream' } }],
    ['another content type', { headers: { 'Content-Type': 'application/octet-stream' } }],
  ])('closes the answer to %s before it connects again', async (_name, init) => {
    const refused = openResponse(init);
    await subscribe(refused, openResponse());
    expect(refused.cancelled).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('connects again after a network error', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await subscribe(openResponse());
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stops for good when the last listener leaves', async () => {
    const stream = openResponse();
    await subscribe(stream);
    unsubscribe!();
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('delivers nothing more once the last listener left during an event', async () => {
    const stream = openResponse();
    await subscribe(stream);
    const leave = subscribeNodeEvents(() => { unsubscribe!(); leave(); });
    stream.send('event: notification\ndata: {}\n\nevent: notification\ndata: {}\n\n');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(events).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not connect again when the listeners leave during the wait', async () => {
    const stream = openResponse();
    await subscribe(stream);
    stream.end();
    await settle();
    unsubscribe!();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
