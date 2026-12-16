import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';
import { openBlazegraphSelectStream } from '../src/adapters/blazegraph-select-stream.js';
import { getExternalStorePrioritySchedulerSnapshot } from '../src/store-priority-scheduler.js';
import { StoreReadHttpResponseError } from '../src/store-read-transport-failure.js';

const URL_BASE = 'http://blazegraph-stream.test/bigdata/namespace/kb/sparql';
const SELECT = 'SELECT ?s WHERE { ?s ?p ?o }';

function answer(rows: number): string {
  return JSON.stringify({ head: { vars: ['s'] }, results: { bindings: Array.from({ length: rows }, (_, i) => ({ s: { type: 'uri', value: `urn:s${i}` } })) } });
}

function json(body: BodyInit | null, status = 200, type = 'application/sparql-results+json'): Response {
  return new Response(body, { status, headers: { 'Content-Type': type } });
}

/** A body that sends `first`, then waits: it ends when `end` is called, and fails when the request's signal aborts. */
function heldBody(first: string, signal: AbortSignal | null | undefined) {
  let end: (() => void) | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(first));
      end = () => controller.close();
      signal?.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  });
  return { body, end: () => end!() };
}

interface Seen { readonly url: string; readonly init: RequestInit | undefined }

describe('Blazegraph streamed SELECT', () => {
  let original: typeof globalThis.fetch;
  let seen: Seen[];
  const setFetch = (handler: (request: Seen) => Response | Promise<Response>) => {
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const request = { url: String(input), init };
      seen.push(request);
      return handler(request);
    }) as typeof fetch;
  };
  const cancels = () => seen.filter((request) => request.url.includes('cancelQuery'));
  const idOf = (request: Seen) => /queryId=([0-9a-f-]+)/.exec(request.url)![1];
  const admitDirectly = (send: (admitted: AbortSignal) => Promise<Response>) => send(new AbortController().signal);

  beforeEach(() => {
    original = globalThis.fetch;
    seen = [];
  });
  afterEach(() => {
    globalThis.fetch = original;
  });

  it('streams the rows of a SELECT sent with a query ID, for SPARQL JSON, under a long server deadline', async () => {
    setFetch(() => json(answer(5)));
    const stream = await openBlazegraphSelectStream({ url: URL_BASE, sparql: SELECT, admit: admitDirectly });
    const batches: string[][] = [];
    expect(await stream.read(2, async (rows) => { batches.push(rows.map((row) => row.s!)); })).toBe(5);
    expect(batches).toEqual([['urn:s0', 'urn:s1'], ['urn:s2', 'urn:s3'], ['urn:s4']]);
    const [request] = seen;
    expect(request!.url).toMatch(new RegExp(`^${URL_BASE}\\?queryId=[0-9a-f-]{36}$`));
    expect(request!.init?.method).toBe('POST');
    expect(request!.init?.body).toBe(SELECT);
    expect(request!.init?.headers).toMatchObject({ Accept: 'application/sparql-results+json', 'X-BIGDATA-MAX-QUERY-MILLIS': String(6 * 60 * 60 * 1000) });
    // A read that ended has nothing to cancel.
    await stream.cancel();
    expect(cancels()).toEqual([]);
  });

  it('cancels the query by its ID when the store answers with an error', async () => {
    setFetch((request) => (request.url.includes('cancelQuery') ? new Response('') : json('out of memory', 500, 'text/plain')));
    const opening = openBlazegraphSelectStream({ url: URL_BASE, sparql: SELECT, admit: admitDirectly });
    await expect(opening).rejects.toBeInstanceOf(StoreReadHttpResponseError);
    await expect(opening).rejects.toThrow(/streamed query failed \(500\): out of memory/);
    expect(cancels().map(idOf)).toEqual([idOf(seen[0]!)]);
  });

  it('refuses an answer in another format, and cancels the query', async () => {
    setFetch((request) => (request.url.includes('cancelQuery') ? new Response('') : json('?s\n<urn:s0>\n', 200, 'text/tab-separated-values')));
    await expect(openBlazegraphSelectStream({ url: URL_BASE, sparql: SELECT, admit: admitDirectly })).rejects.toThrow(/text\/tab-separated-values, not application\/sparql-results\+json/);
    expect(cancels()).toHaveLength(1);
  });

  it('cancels the query when its answer breaks off', async () => {
    setFetch((request) => {
      if (request.url.includes('cancelQuery')) return new Response('');
      return json(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(answer(3).slice(0, 60)));
          controller.error(new TypeError('terminated'));
        },
      }));
    });
    const stream = await openBlazegraphSelectStream({ url: URL_BASE, sparql: SELECT, admit: admitDirectly });
    await expect(stream.read(10, async () => {})).rejects.toThrow(/terminated/);
    expect(cancels().map(idOf)).toEqual([idOf(seen[0]!)]);
  });

  it('cancels the query once when the reader stops before the end, and ends the response', async () => {
    let held: ReturnType<typeof heldBody> | undefined;
    setFetch((request) => {
      if (request.url.includes('cancelQuery')) return new Response('');
      held = heldBody(answer(3).slice(0, 40), request.init?.signal);
      return json(held.body);
    });
    const stream = await openBlazegraphSelectStream({ url: URL_BASE, sparql: SELECT, admit: admitDirectly });
    await stream.cancel();
    await stream.cancel();
    expect(cancels()).toHaveLength(1);
    expect(seen[0]!.init?.signal?.aborted).toBe(true);
  });

  it('stops the read and cancels the query when the job ends', async () => {
    setFetch((request) => (request.url.includes('cancelQuery') ? new Response('') : json(heldBody(answer(3).slice(0, 40), request.init?.signal).body)));
    const job = new AbortController();
    const stream = await openBlazegraphSelectStream({ url: URL_BASE, sparql: SELECT, admit: admitDirectly, signal: job.signal });
    const reading = stream.read(10, async () => {});
    job.abort(new Error('the job ends'));
    await expect(reading).rejects.toThrow();
    expect(cancels()).toHaveLength(1);
  });

  it('ends a request the admission gives up on before the store answers, and cancels the query', async () => {
    setFetch((request) => {
      if (request.url.includes('cancelQuery')) return new Response('');
      return new Promise<Response>((_, reject) => request.init?.signal?.addEventListener('abort', () => reject(request.init!.signal!.reason), { once: true }));
    });
    const deadline = new AbortController();
    const opening = openBlazegraphSelectStream({ url: URL_BASE, sparql: SELECT, admit: (send) => send(deadline.signal) });
    await new Promise((resolve) => setTimeout(resolve, 10));
    deadline.abort(new Error('admission deadline'));
    await expect(opening).rejects.toThrow(/admission deadline/);
    expect(cancels()).toHaveLength(1);
  });

  it('gives the store slot back once the store answers, so other reads run while the rows wait', async () => {
    const before = getExternalStorePrioritySchedulerSnapshot();
    const held: Array<ReturnType<typeof heldBody>> = [];
    setFetch((request) => {
      if (request.url.includes('cancelQuery')) return new Response('');
      if (String(request.init?.body).includes('# streamed')) {
        const body = heldBody(answer(3).slice(0, 40), request.init?.signal);
        held.push(body);
        return json(body.body);
      }
      return json(answer(1), 200, 'application/json');
    });
    const store = new BlazegraphStore(`${URL_BASE}/slots`);
    // More streamed reads than the background lane has slots, each with its rows unread.
    const streams = await Promise.all(Array.from({ length: before.maxConcurrent + 1 }, () =>
      store.streamSelect(`${SELECT} # streamed`, { priority: 'background', source: 'test.stream' })));
    expect(getExternalStorePrioritySchedulerSnapshot().backgroundInflight).toBe(before.backgroundInflight);
    const result = await store.query(SELECT, { priority: 'background', source: 'test.other' });
    expect(result).toMatchObject({ type: 'bindings', bindings: [{ s: 'urn:s0' }] });
    await Promise.all(streams.map((stream) => stream.cancel()));
    expect(cancels()).toHaveLength(streams.length);
  });
});
