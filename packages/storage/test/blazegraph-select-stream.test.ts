import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordBlazegraphTimeout, blazegraphStall } from '../src/adapters/blazegraph-stalls.js';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';
import { LONG_SELECT_TIMEOUT_MS, openBlazegraphSelectStream, readBlazegraphLongSelect } from '../src/adapters/blazegraph-select-stream.js';
import { getExternalStorePrioritySchedulerSnapshot, StorePriorityScheduler } from '../src/store-priority-scheduler.js';
import { StoreReadHttpResponseError } from '../src/store-read-transport-failure.js';
import { storeRequestFailureOf } from '../src/store-request-failure.js';
import type { QueryOptions } from '../src/triple-store.js';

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
  const admitDirectly = <T>(send: (admitted: AbortSignal) => Promise<T>) => send(new AbortController().signal);
  /** A store that answers a cancel, and no query before the request's signal ends it. */
  const answerNone = () => setFetch((request) => {
    if (request.url.includes('cancelQuery')) return new Response('');
    return new Promise<Response>((_, reject) => request.init?.signal?.addEventListener('abort', () => reject(request.init!.signal!.reason), { once: true }));
  });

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
    answerNone();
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

  it('has nothing cancelled for a read that was never sent', async () => {
    answerNone();
    const refused = () => Promise.reject(new Error('the store queue is full'));
    await expect(openBlazegraphSelectStream({ url: URL_BASE, sparql: SELECT, admit: refused })).rejects.toThrow('the store queue is full');
    expect(seen).toEqual([]);
  });

  it('reads a long SELECT whole, under a server deadline past its own', async () => {
    setFetch(() => json(answer(1_200)));
    const result = await new BlazegraphStore(URL_BASE, { timeout: 20 }).longSelect(SELECT);
    expect(result).toEqual({ type: 'bindings', variables: ['s'], bindings: Array.from({ length: 1_200 }, (_, i) => ({ s: `urn:s${i}` })) });
    const [{ url, init }] = seen as [Seen];
    expect(url).toMatch(new RegExp(`^${URL_BASE}\\?queryId=[0-9a-f-]{36}$`));
    expect(init!.headers).toMatchObject({ 'X-BIGDATA-MAX-QUERY-MILLIS': '285000' });
    expect(cancels()).toEqual([]);
  });

  it('sends a long SELECT once a slot of the store is free, and gives the slot back at once, so work that shares it goes on', async () => {
    const held = new Map<BodyInit | null | undefined, (response: Response) => void>();
    const FIRST = 'INSERT DATA { GRAPH <urn:g> { <urn:s> <urn:p> "first" } }';
    setFetch((request) => ([SELECT, FIRST].includes(String(request.init?.body))
      ? new Promise<Response>((resolve) => { held.set(request.init!.body, resolve); }) : new Response('')));
    // As on a node with two or three CPUs: one slot for acknowledgements, and one for all other work.
    const scheduler = new StorePriorityScheduler({ maxConcurrent: 2 });
    const store = new BlazegraphStore(URL_BASE, { scheduler });
    const writing = store.update(FIRST);
    await vi.waitFor(() => expect(held.has(FIRST)).toBe(true));
    // It waits its turn behind the write that holds the slot.
    const reading = store.longSelect(SELECT, { priority: 'background' });
    await vi.waitFor(() => expect(scheduler.snapshot).toMatchObject({ normalInflight: 1, backgroundQueued: 1 }));
    expect(held.has(SELECT)).toBe(false);
    held.get(FIRST)!(new Response(''));
    await writing;
    await vi.waitFor(() => expect(held.has(SELECT)).toBe(true));
    await vi.waitFor(() => expect(scheduler.snapshot).toMatchObject({ normalInflight: 0, backgroundInflight: 0 }));
    const quad = { subject: 'urn:s', predicate: 'urn:p', object: '"o"', graph: 'urn:g' };
    await store.insert([quad]);
    await store.insert([quad], { priority: 'background' });
    held.get(SELECT)!(json(answer(1)));
    expect(await reading).toMatchObject({ type: 'bindings', bindings: [{ s: 'urn:s0' }] });
  });

  it('honours a longer configured timeout while writes use the released slot', async () => {
    vi.useFakeTimers();
    try {
      let respond!: (answer: Response) => void;
      setFetch(({ init }) => init?.body === SELECT
        ? new Promise<Response>(resolve => { respond = resolve; }) : new Response(''));
      const scheduler = new StorePriorityScheduler({ maxConcurrent: 2 });
      const store = new BlazegraphStore(URL_BASE, { timeout: 300_000, scheduler });
      const reading = store.longSelect(SELECT, { priority: 'background' });
      await vi.advanceTimersByTimeAsync(290_000);
      expect(seen[0]!.init!.headers).toMatchObject({ 'X-BIGDATA-MAX-QUERY-MILLIS': '305000' });
      expect(seen[0]!.init!.signal?.aborted).toBe(false);
      expect(scheduler.snapshot.backgroundInflight).toBe(0);
      await store.insert([{ subject: 'urn:s', predicate: 'urn:p', object: '"o"', graph: 'urn:g' }]);
      respond(json(answer(1)));
      expect(await reading).toMatchObject({ bindings: [{ s: 'urn:s0' }] });
      expect(cancels()).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it('ends the ordinary deadline at dispatch even if fetch setup crosses it', async () => {
    vi.useFakeTimers();
    try {
      setFetch(({ init }) => {
        const signal = init?.signal;
        if (!signal) throw new Error('missing signal');
        vi.advanceTimersByTime(25);
        signal.throwIfAborted();
        return json(answer(1));
      });
      const store = new BlazegraphStore(URL_BASE, { timeout: 20 });
      expect(await store.longSelect(SELECT)).toMatchObject({ bindings: [{ s: 'urn:s0' }] });
      expect(cancels()).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it.each([
    ['before its answer', 20],
    ['within its answer', 600_000],
    ['within the text of an error', 20],
  ])('ends a long SELECT that stalls %s at its own deadline, with the store\'s at %i ms, cancels it, and notes how long it ran', async (stall, timeout) => {
    const budget = Math.max(timeout, LONG_SELECT_TIMEOUT_MS);
    vi.useFakeTimers();
    try {
      if (stall === 'before its answer') answerNone();
      else setFetch((request) => {
        if (request.url.includes('cancelQuery')) return new Response('');
        const { body } = heldBody(answer(3).slice(0, 40), request.init?.signal);
        return stall === 'within its answer' ? json(body) : new Response(body, { status: 503 });
      });
      const settled = vi.fn();
      const store = new BlazegraphStore(URL_BASE, { timeout });
      const reading = store.longSelect(SELECT, { source: 'long-count' });
      void reading.then(settled, settled);
      await vi.advanceTimersByTimeAsync(budget - 1);
      recordBlazegraphTimeout(store, 'other', Date.now() - 120_000);
      recordBlazegraphTimeout(store, 'other', Date.now() - 60_000);
      expect(blazegraphStall(store)).toBeUndefined();
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const error: unknown = await reading.catch((failure: unknown) => failure);
      expect(error).toMatchObject({ code: 'STORE_OPERATION_TIMEOUT', timeoutMs: budget });
      expect(blazegraphStall(store)?.lastTimeoutAt).toBe(Date.now());
      const queryId = idOf(seen[0]!);
      expect(cancels().map(idOf)).toEqual([queryId]);
      expect(storeRequestFailureOf(error)).toEqual({
        storeOperation: 'query', queuedMs: 0, ranMs: budget, queryId, cancel: { outcome: 'answered', status: 200, ms: 0 },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives a long SELECT its whole time from when it is sent, however long it waited for its slot', async () => {
    vi.useFakeTimers();
    try {
      const FIRST = 'INSERT DATA { GRAPH <urn:g> { <urn:s> <urn:p> "first" } }';
      let written: (() => void) | undefined;
      setFetch((request) => {
        if (request.url.includes('cancelQuery')) return new Response('');
        return new Promise<Response>((resolve, reject) => {
          if (request.init?.body === FIRST) written = () => resolve(new Response(''));
          request.init?.signal?.addEventListener('abort', () => reject(request.init!.signal!.reason), { once: true });
        });
      });
      const store = new BlazegraphStore(URL_BASE, { scheduler: new StorePriorityScheduler({ maxConcurrent: 2 }) });
      const writing = store.update(FIRST);
      const settled = vi.fn();
      const reading = store.longSelect(SELECT, { priority: 'background' });
      void reading.then(settled, settled);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(seen.map((request) => request.init?.body)).toEqual([FIRST]);
      written!();
      await writing;
      await vi.advanceTimersByTimeAsync(LONG_SELECT_TIMEOUT_MS - 1);
      expect(seen[1]!.init?.body).toBe(SELECT);
      expect(settled).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      const error: unknown = await reading.catch((failure: unknown) => failure);
      expect(error).toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
      expect(storeRequestFailureOf(error)).toMatchObject({ queuedMs: 5_000, ranMs: LONG_SELECT_TIMEOUT_MS });
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses an answer to a long SELECT that is not valid JSON, as a query does', async () => {
    setFetch(() => json(answer(1).replace('}]', '},]')));
    const store = new BlazegraphStore(URL_BASE);
    await expect(store.query(SELECT)).rejects.toThrow('not valid JSON');
    await expect(store.longSelect(SELECT)).rejects.toThrow('not valid JSON');
    // Each answer came whole, so there is nothing left to cancel.
    expect(seen.map((request) => request.init?.body)).toEqual([SELECT, SELECT]);
  });

  it('keeps caller cancellation distinct from a deadline during a delayed cancel response', async () => {
    vi.useFakeTimers();
    try {
      setFetch(request => {
        if (request.url.includes('cancelQuery')) return new Promise<Response>(resolve => setTimeout(() => resolve(new Response('')), 50));
        return new Promise<Response>((_, reject) => request.init?.signal?.addEventListener('abort',
          () => reject(request.init!.signal!.reason), { once: true }));
      });
      const job = new AbortController();
      const store = new BlazegraphStore(URL_BASE, { timeout: 20 });
      const reading = store.longSelect(SELECT, { signal: job.signal, source: 'long-count' }).catch(error => error);
      await vi.advanceTimersByTimeAsync(LONG_SELECT_TIMEOUT_MS - 1);
      recordBlazegraphTimeout(store, 'other', Date.now() - 120_000);
      recordBlazegraphTimeout(store, 'other', Date.now() - 60_000);
      const reason = new Error('job cancelled');
      job.abort(reason);
      await vi.advanceTimersByTimeAsync(51);
      expect(await reading).toBe(reason);
      expect(cancels()).toHaveLength(1);
      expect(blazegraphStall(store)).toBeUndefined();
    } finally { vi.useRealTimers(); }
  });

  it('cancels a long SELECT when the job ends, and when its admission fails after it was sent', async () => {
    answerNone();
    const job = new AbortController();
    const reading = new BlazegraphStore(URL_BASE).longSelect(SELECT, { signal: job.signal });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    job.abort(new Error('the job ends'));
    await expect(reading).rejects.toThrow('the job ends');
    const late = async <T>(send: (admitted: AbortSignal) => Promise<T>): Promise<T> => {
      await admitDirectly(send);
      throw new Error('admitted too late');
    };
    await expect(readBlazegraphLongSelect({ url: URL_BASE, sparql: SELECT, admit: late })).rejects.toThrow('admitted too late');
    expect(cancels().map(idOf)).toEqual([idOf(seen[0]!), idOf(seen[2]!)]);
    expect([seen[0], seen[2]].map((request) => request!.init?.signal?.aborted)).toEqual([true, true]);
  });

  describe.each(['streamSelect', 'longSelect'] as const)('%s', (form) => {
    /** The SELECT, its rows read to the end. */
    const read = async (store: BlazegraphStore, options?: QueryOptions): Promise<unknown> => (form === 'longSelect'
      ? store.longSelect(SELECT, options) : (await store.streamSelect(SELECT, options)).read(10, async () => {}));

    it('reads no more of an answer once it is past the caller\'s limit, and cancels the query', async () => {
      const text = answer(1_000);
      let chunks = 0;
      setFetch((request) => (request.url.includes('cancelQuery') ? new Response('') : json(new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new TextEncoder().encode(text.slice(chunks * 100, (chunks += 1) * 100)));
          if (chunks * 100 >= text.length) controller.close();
        },
      }, { highWaterMark: 0 }))));
      await expect(read(new BlazegraphStore(URL_BASE), { maxResponseBytes: 250 })).rejects.toMatchObject({ code: 'STORE_RESPONSE_TOO_LARGE', maxBytes: 250 });
      expect(chunks).toBe(3);
      expect(cancels().map(idOf)).toEqual([idOf(seen[0]!)]);
    });

    it('is refused inside a query read admission, which it would outlive, before it is sent', async () => {
      setFetch(() => json(answer(1)));
      const store = new BlazegraphStore(URL_BASE);
      await expect(store.withQueryReadAdmission(() => read(store))).rejects.toThrow('not supported inside a query read admission');
      expect(seen).toEqual([]);
      await read(store);
      expect(seen).toHaveLength(1);
    });
  });
});
