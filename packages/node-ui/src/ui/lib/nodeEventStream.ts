// The node's live event stream (`GET /api/events`), read with `fetch` so that
// the API token travels in the Authorization header: `EventSource` can't send
// headers. It behaves like the part of `EventSource` that `useNodeEvents` uses,
// and it never reconnects by itself.

export interface NodeEventStream {
  addEventListener(type: string, listener: (event: { data: string }) => void): void;
  /** Called once when the stream is refused, fails or ends; not after `close()`. */
  onerror: (() => void) | null;
  close(): void;
}

export function openNodeEventStream(url: string, token: string | undefined): NodeEventStream {
  const listeners = new Map<string, (event: { data: string }) => void>();
  const controller = new AbortController();
  const stream: NodeEventStream = {
    addEventListener: (type, listener) => { listeners.set(type, listener); },
    onerror: null,
    close: () => controller.abort(),
  };

  let type = '';
  let data: string[] = [];
  const readLine = (line: string) => {
    if (line === '') {
      // A blank line ends an event; one without data is not dispatched.
      if (data.length > 0 && !controller.signal.aborted) listeners.get(type || 'message')?.({ data: data.join('\n') });
      type = '';
      data = [];
      return;
    }
    // `field: value`. A line that starts with a colon is a comment (heartbeat).
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
    if (field === 'event') type = value;
    else if (field === 'data') data.push(value);
  };

  const read = async () => {
    const response = await fetch(url, {
      headers: { Accept: 'text/event-stream', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      cache: 'no-store',
      signal: controller.signal,
    });
    const contentType = response.headers.get('content-type') ?? '';
    if (!response.ok || !response.body || !contentType.toLowerCase().startsWith('text/event-stream')) {
      // Let go of the connection, or each retry would hold one more open.
      await response.body?.cancel();
      return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      // An event that the end of the stream cuts off is dropped.
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      // A CR at the very end may be half of a CRLF: it waits for the next chunk.
      const lines = buffer.split(/\r\n|\n|\r(?!$)/);
      buffer = lines.pop()!;
      lines.forEach(readLine);
    }
  };

  void read().catch(() => {}).then(() => {
    if (!controller.signal.aborted) stream.onerror?.();
  });
  return stream;
}
