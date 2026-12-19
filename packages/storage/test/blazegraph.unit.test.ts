/**
 * BlazegraphStore unit tests with mocked fetch (03 §16 — graph isolation via GRAPH IRIs;
 * no live Blazegraph required).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { performance } from 'node:perf_hooks';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';
import {
  externalStorePriorityScheduler,
  getExternalStorePrioritySchedulerSnapshot,
  StorePriorityScheduler,
} from '../src/store-priority-scheduler.js';
import { storeRequestFailureOf } from '../src/store-request-failure.js';
import { SparqlTermValidationError } from '@origintrail-official/dkg-core';
import { observeInvalidSparqlTerms } from './helpers/invalid-sparql-term-observer.js';

async function waitForCondition(
  predicate: () => boolean,
  message: string,
  timeoutMs = 1_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(message);
}

function blazeSelectResponse(): Response {
  return new Response(
    JSON.stringify({
      head: { vars: ['name'] },
      results: { bindings: [{ name: { type: 'literal', value: 'Alice' } }] },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

function blazeListGraphsResponse(): Response {
  return new Response(
    JSON.stringify({
      head: { vars: ['g'] },
      results: { bindings: [{ g: { type: 'uri', value: 'http://g1' } }] },
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } },
  );
}

async function outcomeWithin(work: Promise<unknown>, timeoutMs: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work.then(
        () => 'resolved',
        (error: unknown) => error,
      ),
      new Promise<'still-pending'>((resolve) => {
        timer = setTimeout(() => resolve('still-pending'), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function blockEventLoopFor(durationMs: number): void {
  const end = performance.now() + durationMs;
  while (performance.now() < end) {
    // Deliberately keep timers from firing so the post-await clock check owns
    // timeout classification when the awaited work rejects.
  }
}

describe('BlazegraphStore (mocked HTTP)', () => {
  const baseUrl = 'http://blaze.test/sparql';

  let fetchCalls: [input: string | URL | Request, init?: RequestInit][];
  let originalFetch: typeof globalThis.fetch;

  function setFetch(handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
    globalThis.fetch = (async (input: any, init?: any) => {
      fetchCalls.push([input, init]);
      return handler(input, init);
    }) as typeof fetch;
  }

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    fetchCalls = [];
    setFetch(async () => new Response(null, { status: 200 }));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('strips trailing slash from endpoint URL', async () => {
    setFetch(async () => new Response(null, { status: 200 }));
    const s = new BlazegraphStore(`${baseUrl}/`);
    await s.insert([{ subject: 'http://ex.org/s', predicate: 'http://ex.org/p', object: '"o"', graph: 'http://ex.org/g' }]);
    expect(fetchCalls[0][0]).toBe(baseUrl);
  });

  it('insert is a no-op for empty quad list', async () => {
    const s = new BlazegraphStore(baseUrl);
    await s.insert([]);
    expect(fetchCalls).toHaveLength(0);
  });

  it('insert POSTs N-Quads with correct content type', async () => {
    setFetch(async () => new Response(null, { status: 200 }));
    const s = new BlazegraphStore(baseUrl);
    await s.insert([
      {
        subject: 'http://ex.org/s',
        predicate: 'http://ex.org/p',
        object: '"o"',
        graph: 'http://ex.org/g',
      },
    ]);
    expect(fetchCalls).toHaveLength(1);
    const [url, init] = fetchCalls[0];
    expect(url).toBe(baseUrl);
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)['Content-Type']).toBe('text/x-nquads');
    expect(String(init?.body)).toContain('<http://ex.org/s>');
    expect(String(init?.body)).toContain('<http://ex.org/g>');
  });

  // ── ASCII-safe insert body (devnet pr1386-term-canon astral regression) ──
  // Blazegraph's N-Quads parser reads the body byte-wise as ASCII (charset
  // ignored) and truncates \UXXXXXXXX escapes to their low 16 bits, so the
  // adapter must ship a pure-ASCII body using \uXXXX per UTF-16 code unit
  // (astral chars as their surrogate pair). Wire-format proof lives here; the
  // live round-trip proof is in blazegraph.integration.test.ts.
  it('insert body is pure ASCII: raw astral/BMP chars become UTF-16 \\uXXXX escapes', async () => {
    setFetch(async () => new Response(null, { status: 200 }));
    const s = new BlazegraphStore(baseUrl);
    await s.insert([
      // 😀 U+1F600 (surrogate pair D83D DE00), é U+00E9, 𠜎 U+2070E (pair D841 DF0E)
      { subject: 'http://ex.org/s', predicate: 'http://ex.org/p', object: '"café \u{1F600}\u{2070E}"', graph: 'http://ex.org/g' },
    ]);
    const body = String(fetchCalls[0][1]?.body);
    // eslint-disable-next-line no-control-regex
    expect(body).toMatch(/^[\x00-\x7F]*$/); // nothing non-ASCII on the wire
    expect(body).toContain('"caf\\u00E9 \\uD83D\\uDE00\\uD841\\uDF0E"');
  });

  it('insert rewrites in-range \\UXXXXXXXX escapes (Blazegraph truncates them) to surrogate-pair \\uXXXX', async () => {
    setFetch(async () => new Response(null, { status: 200 }));
    const s = new BlazegraphStore(baseUrl);
    await s.insert([
      { subject: 'http://ex.org/s', predicate: 'http://ex.org/p', object: '"esc\\U0001F600ape"', graph: 'http://ex.org/g' },
      // BMP big-U form also folds to the single-code-unit escape.
      { subject: 'http://ex.org/s2', predicate: 'http://ex.org/p', object: '"bmp\\U000000E9"', graph: 'http://ex.org/g' },
    ]);
    const body = String(fetchCalls[0][1]?.body);
    expect(body).toContain('"esc\\uD83D\\uDE00ape"');
    expect(body).toContain('"bmp\\u00E9"');
    expect(body).not.toContain('\\U0001F600');
  });

  it('insert leaves literal-backslash \\\\U sequences and out-of-range \\U escapes untouched', async () => {
    setFetch(async () => new Response(null, { status: 200 }));
    const s = new BlazegraphStore(baseUrl);
    await s.insert([
      // "\\U0001F600" in the term = ESCAPED backslash + text, NOT a \U escape.
      { subject: 'http://ex.org/s', predicate: 'http://ex.org/p', object: '"lit\\\\U0001F600"', graph: 'http://ex.org/g' },
      // \UFFFFFFFF > U+10FFFF is unrepresentable — must pass through unmangled.
      { subject: 'http://ex.org/s2', predicate: 'http://ex.org/p', object: '"bad\\UFFFFFFFFx"', graph: 'http://ex.org/g' },
    ]);
    const body = String(fetchCalls[0][1]?.body);
    expect(body).toContain('"lit\\\\U0001F600"');
    expect(body).toContain('"bad\\UFFFFFFFFx"');
  });

  it('insert escapes non-ASCII in IRIs too (UCHAR is valid in IRIREF)', async () => {
    setFetch(async () => new Response(null, { status: 200 }));
    const s = new BlazegraphStore(baseUrl);
    await s.insert([
      { subject: 'http://ex.org/café', predicate: 'http://ex.org/p', object: '"o"', graph: 'http://ex.org/g' },
    ]);
    const body = String(fetchCalls[0][1]?.body);
    // eslint-disable-next-line no-control-regex
    expect(body).toMatch(/^[\x00-\x7F]*$/);
    expect(body).toContain('<http://ex.org/caf\\u00E9>');
  });

  it('insert throws on HTTP error with body snippet', async () => {
    setFetch(async () => new Response('bad request', { status: 400, statusText: 'Bad Request' }));
    const s = new BlazegraphStore(baseUrl);
    await expect(
      s.insert([
        { subject: 'http://a', predicate: 'http://b', object: '"c"', graph: 'http://g' },
      ]),
    ).rejects.toThrow(/Blazegraph insert failed \(400\)/);
  });

  it('SELECT query parses JSON bindings (graph isolation query)', async () => {
    setFetch(async () => new Response(
      JSON.stringify({
        head: { vars: ['name'] },
        results: {
          bindings: [
            {
              name: { type: 'literal', value: 'Alice' },
            },
          ],
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    const s = new BlazegraphStore(baseUrl);
    const r = await s.query(
      'SELECT ?name WHERE { GRAPH <http://ctx/1> { ?s <http://schema.org/name> ?name } }',
    );
    expect(r.type).toBe('bindings');
    if (r.type === 'bindings') {
      expect(r.bindings).toHaveLength(1);
      expect(r.bindings[0].name).toBe('"Alice"');
    }
    const [, init] = fetchCalls[0];
    // Direct POST: raw query as the request body with application/sparql-query,
    // NOT URL-encoded form data (which would hit Jetty's maxFormContentSize cap).
    // charset=utf-8 is required — without it Jetty decodes the body ISO-8859-1
    // and non-ASCII literals in patterns never match.
    expect((init?.headers as Record<string, string>)['Content-Type']).toBe('application/sparql-query; charset=utf-8');
    expect(String(init?.body)).toMatch(/^SELECT /);
    expect(String(init?.body)).not.toMatch(/^query=/);
  });

  it('CONSTRUCT query carries charset=utf-8 on the request Content-Type', async () => {
    // Regression guard for the separate queryConstruct/DESCRIBE request path:
    // same ISO-8859-1 default-decode hazard as SELECT — without charset=utf-8
    // Jetty mojibakes any non-ASCII literal in the CONSTRUCT pattern/FILTER.
    setFetch(async () => new Response(
      '<http://ex.org/s> <http://schema.org/name> "caf\\u00E9" <http://ctx/1> .\n',
      { status: 200, headers: { 'Content-Type': 'text/x-nquads' } },
    ));
    const s = new BlazegraphStore(baseUrl);
    const r = await s.query('CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <http://ctx/1> { ?s ?p ?o } }');
    expect(r.type).toBe('quads');
    const [, init] = fetchCalls[0];
    expect((init?.headers as Record<string, string>)['Content-Type']).toBe('application/sparql-query; charset=utf-8');
    expect(String(init?.body)).toMatch(/^CONSTRUCT /);
  });

  it.each([
    [
      'CONSTRUCT',
      'BASE <http://ex.org/>\nPREFIX schema: <http://schema.org/>\nCONSTRUCT { <s> schema:name ?name } WHERE { <s> schema:name ?name }',
    ],
    [
      'DESCRIBE',
      'BASE <http://ex.org/>\nPREFIX schema: <http://schema.org/>\nDESCRIBE <s>',
    ],
  ])('uses an N-Quads Accept header for a BASE/PREFIX-prefixed %s query', async (
    _form,
    sparql,
  ) => {
    setFetch(async () => new Response(
      '<http://ex.org/s> <http://schema.org/name> "Alice" .\n',
      { status: 200, headers: { 'Content-Type': 'text/x-nquads' } },
    ));
    const s = new BlazegraphStore(baseUrl);
    const result = await s.query(sparql);
    expect(result.type).toBe('quads');
    const headers = fetchCalls[0][1]?.headers as Record<string, string>;
    expect(headers.Accept).toBe('text/x-nquads, application/n-quads');
  });

  it('sends a server-side query deadline on SELECT and CONSTRUCT, wider than the client deadline', async () => {
    // Without a server-side bound, a client abort leaves the query executing
    // on Blazegraph indefinitely (observed on mainnet: 10-32+ min past a 30s
    // abort, queryErrorCount=0 across 20,953 queries). The bound must be
    // WIDER than the client deadline so the client always aborts first.
    // The wire-level 35s expectation below independently documents the
    // operational contract for the default 30s client deadline.
    setFetch(async () => blazeSelectResponse());
    const s = new BlazegraphStore(baseUrl, { timeout: 30_000 });
    await s.query('SELECT ?s WHERE { ?s ?p ?o }');
    const selectHeaders = fetchCalls[0][1]?.headers as Record<string, string>;
    const sent = Number(selectHeaders['X-BIGDATA-MAX-QUERY-MILLIS']);
    expect(sent).toBe(35_000);
    expect(sent).toBeGreaterThan(30_000);

    fetchCalls.length = 0;
    setFetch(async () => new Response(
      '<http://ex.org/s> <http://ex.org/p> <http://ex.org/o> <http://ctx/1> .\n',
      { status: 200, headers: { 'Content-Type': 'text/x-nquads' } },
    ));
    await s.query('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }');
    const constructHeaders = fetchCalls[0][1]?.headers as Record<string, string>;
    expect(Number(constructHeaders['X-BIGDATA-MAX-QUERY-MILLIS']))
      .toBe(35_000);
  });

  it.each([100, 5_000, 30_000, 300_000])(
    'keeps abandoned server work to a fixed slack past a %ims client timeout',
    async (timeout) => {
      // A read the client abandons keeps running on Blazegraph until this
      // bound. Under overload, retries of the same read stack on top of
      // those copies, so the window past the client deadline must stay small
      // and must not grow with the configured timeout.
      setFetch(async () => blazeSelectResponse());
      const s = new BlazegraphStore(baseUrl, { timeout });
      await s.query('SELECT ?s WHERE { ?s ?p ?o }');
      const headers = fetchCalls[0][1]?.headers as Record<string, string>;
      expect(Number(headers['X-BIGDATA-MAX-QUERY-MILLIS']) - timeout).toBe(5_000);
    },
  );

  it('gives a read the longer deadline its caller asks for, on the client and on the server', async () => {
    // As the count that ends a read-graph copy of a large member graph does.
    setFetch(async () => ({
      ok: true,
      status: 200,
      text: async () => {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return JSON.stringify({ head: { vars: ['s'] }, results: { bindings: [] } });
      },
    }) as Response);
    const s = new BlazegraphStore(baseUrl, { timeout: 20 });
    const sent = () => {
      const headers = fetchCalls.at(-1)![1]?.headers as Record<string, string>;
      return Number(headers['X-BIGDATA-MAX-QUERY-MILLIS']);
    };
    await expect(s.query('SELECT ?s WHERE { ?s ?p ?o }', { minTimeoutMs: 10_000 })).resolves.toMatchObject({ type: 'bindings' });
    expect(sent()).toBe(15_000);
    // A read within a query read admission has the admission's, whatever it asks for itself.
    await expect(s.withQueryReadAdmission(() => s.query('SELECT ?s WHERE { ?s ?p ?o }', { minTimeoutMs: 20_000 }), { minTimeoutMs: 10_000 }))
      .resolves.toMatchObject({ type: 'bindings' });
    expect(sent()).toBe(15_000);
    // A shorter one, or one that is no whole number of milliseconds, leaves the store's.
    for (const minTimeoutMs of [5, 1.5, Number.NaN, -1]) {
      await expect(s.query('SELECT ?s WHERE { ?s ?p ?o }', { minTimeoutMs }), String(minTimeoutMs))
        .rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT', timeoutMs: 20 });
      expect(sent()).toBe(5_020);
    }
  });

  it.each(['before its answer', 'within its answer'])('ends a read that stalls %s at the longer deadline its caller asks for', async (stall) => {
    vi.useFakeTimers();
    try {
      setFetch(async (_url, init) => {
        const stalled = new Promise<never>((_resolve, reject) => {
          init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason as Error), { once: true });
        });
        return stall === 'before its answer' ? stalled : { ok: true, status: 200, text: () => stalled } as unknown as Response;
      });
      const s = new BlazegraphStore(baseUrl, { timeout: 20 });
      const settled = vi.fn();
      const read = s.query('SELECT ?s WHERE { ?s ?p ?o }', { minTimeoutMs: 10_000 });
      void read.then(settled, settled);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).not.toHaveBeenCalled();
      expect(fetchCalls[0]![1]!.signal!.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(settled).toHaveBeenCalledOnce();
      await expect(read).rejects.toMatchObject({ code: 'STORE_OPERATION_TIMEOUT', timeoutMs: 10_000 });
      expect(fetchCalls[0]![1]!.signal!.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    {
      name: 'CONSTRUCT',
      operation: 'construct',
      sparql: 'CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }',
      body: '<http://ex.org/s> <http://ex.org/p> <http://ex.org/o> <http://ctx/1> .\n',
    },
    {
      name: 'SELECT',
      operation: 'query',
      sparql: 'SELECT ?s WHERE { ?s ?p ?o }',
      body: JSON.stringify({ head: { vars: ['s'] }, results: { bindings: [] } }),
    },
  ])('rejects a well-formed $name body that completes after the client deadline', async ({ operation, sparql, body }) => {
    // The server bound only expires after the client deadline, so a body the
    // engine cuts short can only finish after it. Even when the cut lands on
    // a statement boundary and parses cleanly, the read must report the
    // deadline rather than return what arrived.
    setFetch(async () => ({
      ok: true,
      status: 200,
      text: async () => {
        blockEventLoopFor(25);
        return body;
      },
    }) as Response);
    const s = new BlazegraphStore(baseUrl, { timeout: 5 });

    const outcome = await outcomeWithin(s.query(sparql), 200);
    expect(outcome).toMatchObject({
      name: 'TimeoutError',
      code: 'STORE_OPERATION_TIMEOUT',
      operation,
      outcome: 'indeterminate',
    });
  });

  it('rejects a CONSTRUCT body truncated by an engine error instead of parsing it as partial data', async () => {
    // Blazegraph commits 200 and streams before it knows the query will fail,
    // then appends the error into the committed body. The tolerant n-quads
    // parser skips unmatched lines, so without the guard this returns a short
    // but structurally valid quad set — silent data loss.
    setFetch(async () => new Response(
      '<http://ex.org/s> <http://ex.org/p> <http://ex.org/o> <http://ctx/1> .\n'
      + 'java.util.concurrent.TimeoutException: query deadline exceeded\n'
      + '\tat com.bigdata.rdf.sail.webapp.BigdataRDFContext.run(BigdataRDFContext.java:1)\n',
      { status: 200, headers: { 'Content-Type': 'text/x-nquads' } },
    ));
    const s = new BlazegraphStore(baseUrl);
    await expect(s.query('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }'))
      .rejects.toThrow(/truncated CONSTRUCT result/i);
  });

  it('rejects a CONSTRUCT body cut mid-statement', async () => {
    setFetch(async () => new Response(
      '<http://ex.org/s> <http://ex.org/p> <http://ex.org/o> <http://ctx/1> .\n'
      + '<http://ex.org/s2> <http://ex.org/p2> <http://ex.or',
      { status: 200, headers: { 'Content-Type': 'text/x-nquads' } },
    ));
    const s = new BlazegraphStore(baseUrl);
    await expect(s.query('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }'))
      .rejects.toThrow(/truncated CONSTRUCT result/i);
  });

  it('rejects a final truncated literal even when the fragment ends with a period', async () => {
    // A punctuation-only guard mistakes the period inside this unfinished
    // literal for an N-Quads statement terminator, after which the tolerant
    // parser silently skips the line and returns only the first quad.
    setFetch(async () => new Response(
      '<http://ex.org/s1> <http://ex.org/p> <http://ex.org/o> <http://ctx/1> .\n'
      + '<http://ex.org/s2> <http://ex.org/p> "partial.',
      { status: 200, headers: { 'Content-Type': 'text/x-nquads' } },
    ));
    const s = new BlazegraphStore(baseUrl);
    await expect(s.query('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }'))
      .rejects.toThrow(/truncated CONSTRUCT result/i);
  });

  it('does not misread a trailing comment or an error-like literal as truncation', async () => {
    // Two false positives a narrower guard must not have: (1) a body whose
    // final line is a comment is complete, not cut short; (2) a STORED literal
    // containing Java-stack-trace text sits mid-line inside its quad (n-quads
    // forbids raw newlines in literals), so the line-start-anchored error scan
    // must not fire on it. User-published content is arbitrary — a KA holding
    // error logs must not poison every read of its graph.
    setFetch(async () => new Response(
      '<http://ex.org/s> <http://ex.org/p> "logs: at com.bigdata.Journal.run TimeoutException" <http://ctx/1> .\n'
      + '# end of results\n',
      { status: 200, headers: { 'Content-Type': 'text/x-nquads' } },
    ));
    const r = await new BlazegraphStore(baseUrl)
      .query('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }');
    expect(r.type).toBe('quads');
    expect((r as { quads: unknown[] }).quads).toHaveLength(1);
  });

  it('still accepts complete CONSTRUCT bodies, including empty results and comments', async () => {
    // The guard must not start rejecting shapes the tolerant parser has
    // always accepted, or it becomes a worse bug than the one it fixes.
    setFetch(async () => new Response('', { status: 200, headers: { 'Content-Type': 'text/x-nquads' } }));
    const empty = await new BlazegraphStore(baseUrl)
      .query('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }');
    expect(empty.type).toBe('quads');
    expect((empty as { quads: unknown[] }).quads).toHaveLength(0);

    setFetch(async () => new Response(
      '# a comment line\n'
      + '<http://ex.org/s> <http://ex.org/p> "lit"@en <http://ctx/1> .\n',
      { status: 200, headers: { 'Content-Type': 'text/x-nquads' } },
    ));
    const ok = await new BlazegraphStore(baseUrl)
      .query('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }');
    expect((ok as { quads: unknown[] }).quads).toHaveLength(1);
  });

  it.each([
    {
      name: 'SELECT',
      operation: 'query',
      run: (store: BlazegraphStore) => store.query('SELECT ?s WHERE { ?s ?p ?o }'),
    },
    {
      name: 'CONSTRUCT',
      operation: 'construct',
      run: (store: BlazegraphStore) => store.query('CONSTRUCT { ?s ?p ?o } WHERE { ?s ?p ?o }'),
    },
    {
      name: 'UPDATE',
      operation: 'update',
      run: (store: BlazegraphStore) => store.update('DELETE WHERE { ?s ?p ?o }'),
    },
    {
      name: 'bulk insert',
      operation: 'insert',
      run: (store: BlazegraphStore) => store.insert([
        { subject: 'http://s', predicate: 'http://p', object: '"o"', graph: 'http://g' },
      ]),
    },
  ])('applies its end-to-end timeout to an in-flight $name fetch', async ({ operation, run }) => {
    let seenSignal: AbortSignal | undefined;
    setFetch(async (url, init) => {
      if (String(url).includes('cancelQuery')) return new Response(null, { status: 200 });
      seenSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    });
    const s = new BlazegraphStore(baseUrl, { timeout: 20 });

    const outcome = await outcomeWithin(run(s), 200);
    expect(outcome).toMatchObject({
      name: 'TimeoutError',
      code: 'STORE_OPERATION_TIMEOUT',
      retryable: true,
      backend: 'blazegraph',
      operation,
      timeoutMs: 20,
      outcome: 'indeterminate',
    });
    expect(seenSignal?.aborted).toBe(true);
  });

  it('classifies a deadline that expires before scheduler admission as not started', async () => {
    const maxConcurrent = getExternalStorePrioritySchedulerSnapshot().maxConcurrent;
    const releases: Array<() => void> = [];
    const blockers = Array.from({ length: maxConcurrent }, (_, index) =>
      externalStorePriorityScheduler.run('ack', `test.blocker.${index}`, () =>
        new Promise<void>((resolve) => {
          releases.push(resolve);
        })));
    try {
      await waitForCondition(
        () => releases.length === maxConcurrent,
        'scheduler blockers were not all admitted',
      );
      const store = new BlazegraphStore(baseUrl, { timeout: 20 });
      const outcome = await outcomeWithin(store.insert([
        { subject: 'http://s', predicate: 'http://p', object: '"o"', graph: 'http://g' },
      ]), 200);

      expect(outcome).toMatchObject({
        code: 'STORE_OPERATION_TIMEOUT',
        backend: 'blazegraph',
        operation: 'insert',
        timeoutMs: 20,
        outcome: 'not_started',
      });
      expect(fetchCalls).toHaveLength(0);
    } finally {
      releases.forEach((release) => release());
      await Promise.all(blockers);
    }
  });

  it('reports TimeoutError when fetch rejects after the deadline clock but before its timer runs', async () => {
    const lateTransportFailure = new Error('late transport failure');
    setFetch(async () => {
      blockEventLoopFor(25);
      throw lateTransportFailure;
    });
    const s = new BlazegraphStore(baseUrl, { timeout: 5 });

    const outcome = await outcomeWithin(
      s.query('SELECT ?s WHERE { ?s ?p ?o }'),
      200,
    );
    expect(outcome).toMatchObject({ name: 'TimeoutError' });
    expect(outcome).not.toBe(lateTransportFailure);
  });

  it('reports TimeoutError when response text reading rejects after the deadline clock but before its timer runs', async () => {
    const lateDecodeFailure = new Error('late JSON failure');
    setFetch(async () => ({
      ok: true,
      status: 200,
      text: async () => {
        blockEventLoopFor(25);
        throw lateDecodeFailure;
      },
    }) as Response);
    const s = new BlazegraphStore(baseUrl, { timeout: 5 });

    const outcome = await outcomeWithin(
      s.query('SELECT ?s WHERE { ?s ?p ?o }'),
      200,
    );
    expect(outcome).toMatchObject({ name: 'TimeoutError' });
    expect(outcome).not.toBe(lateDecodeFailure);
  });

  it('preserves the exact caller abort reason while fetch is in flight', async () => {
    setFetch(async (_url, init) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    }));
    const controller = new AbortController();
    const reason = new Error('caller cancelled query');
    const s = new BlazegraphStore(baseUrl);
    const query = s.query('SELECT ?s WHERE { ?s ?p ?o }', { signal: controller.signal });
    await waitForCondition(() => fetchCalls.length === 1, 'query fetch did not start');

    controller.abort(reason);

    await expect(query).rejects.toBe(reason);
  });

  it('keeps the SELECT deadline active through response text reading', async () => {
    setFetch(async (_url, init) => {
      const body = new Promise<string>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
      return {
        ok: true,
        status: 200,
        text: () => body,
      } as Response;
    });
    const s = new BlazegraphStore(baseUrl, { timeout: 20 });

    const outcome = await outcomeWithin(
      s.query('SELECT ?s WHERE { ?s ?p ?o }'),
      200,
    );
    expect(outcome).toMatchObject({ name: 'TimeoutError' });
  });

  it('keeps the UPDATE deadline active while reading an error response body', async () => {
    setFetch(async (_url, init) => {
      const body = new Promise<string>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
      return {
        ok: false,
        status: 500,
        text: () => body,
      } as Response;
    });
    const s = new BlazegraphStore(baseUrl, { timeout: 20 });

    const outcome = await outcomeWithin(
      s.update('DELETE WHERE { ?s ?p ?o }'),
      200,
    );
    expect(outcome).toMatchObject({ name: 'TimeoutError' });
  });

  it('does not return a timeout until the aborted Blazegraph attempt has stopped', async () => {
    let calls = 0;
    let active = 0;
    let maxActive = 0;
    setFetch(async (_url, init) => {
      calls += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (calls > 1) {
        active -= 1;
        return blazeSelectResponse();
      }
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          // Model delayed HTTP/server cleanup after Blazegraph receives the
          // cancellation. The adapter must not release admission or reject the
          // caller until this underlying attempt has actually settled.
          setTimeout(() => {
            active -= 1;
            reject(init.signal?.reason);
          }, 20);
        }, { once: true });
      });
    });
    const s = new BlazegraphStore(baseUrl, { timeout: 5 });

    await expect(s.query('SELECT ?s WHERE { ?s ?p ?o }')).rejects.toBeDefined();
    expect(active).toBe(0);

    // The 5 ms budget above exists only to trigger cancellation. Reusing it
    // for the recovery probe makes this assertion depend on host scheduling
    // latency rather than on whether the previous attempt released its slot.
    const recoveryStore = new BlazegraphStore(baseUrl, { timeout: 200 });
    await expect(recoveryStore.query('SELECT ?s WHERE { ?s ?p ?o }')).resolves.toMatchObject({
      type: 'bindings',
    });
    expect(maxActive).toBe(1);
  });

  it('expires queued work before fetch and never dispatches it later', async () => {
    const before = getExternalStorePrioritySchedulerSnapshot();
    const normalSlots = before.maxConcurrent
      - before.ackReservedSlots
      - (before.healthReservedSlots ?? 0);
    const releases: Array<(response: Response) => void> = [];
    const blockers: Array<Promise<unknown>> = [];
    let fetchCount = 0;
    setFetch(async (_url, init) => {
      fetchCount++;
      return new Promise<Response>((resolve, reject) => {
        releases.push(resolve);
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    });

    try {
      const blockingStore = new BlazegraphStore(baseUrl, { timeout: 30_000 });
      for (let i = 0; i < normalSlots; i++) {
        blockers.push(blockingStore.query(
          `SELECT ?s WHERE { # queue-blocker-${i}\n?s ?p ?o }`,
          { priority: 'normal' },
        ));
      }
      await waitForCondition(
        () => fetchCount === normalSlots,
        `normal store lanes did not fill; fetchCount=${fetchCount}, slots=${normalSlots}`,
      );

      const deadlineStore = new BlazegraphStore(baseUrl, { timeout: 20 });
      const queued = deadlineStore.query(
        'SELECT ?s WHERE { # must-not-dispatch\n?s ?p ?o }',
        { priority: 'normal' },
      );
      const outcome = await outcomeWithin(queued, 200);
      expect(outcome).toMatchObject({ name: 'TimeoutError' });
      expect(fetchCount).toBe(normalSlots);

      for (const release of releases.splice(0)) release(blazeSelectResponse());
      await Promise.allSettled([...blockers, queued]);
      expect(fetchCount).toBe(normalSlots);
    } finally {
      for (const release of releases.splice(0)) release(blazeSelectResponse());
      await Promise.allSettled(blockers);
    }
  });

  it('detaches the caller abort listener after a completed operation', async () => {
    setFetch(async () => blazeSelectResponse());
    const caller = new AbortController();
    const addListener = vi.spyOn(caller.signal, 'addEventListener');
    const removeListener = vi.spyOn(caller.signal, 'removeEventListener');
    const s = new BlazegraphStore(baseUrl);

    await s.query('SELECT ?s WHERE { ?s ?p ?o }', { signal: caller.signal });
    expect(addListener).toHaveBeenCalledTimes(1);
    expect(removeListener).toHaveBeenCalledTimes(1);
    addListener.mockRestore();
    removeListener.mockRestore();
  });

  it('rejects invalid explicit operation timeouts', () => {
    expect(() => new BlazegraphStore(baseUrl, { timeout: 0 })).toThrow(/positive integer/);
  });

  it('routes ack-priority adapter queries ahead of queued background fetch work', async () => {
    const before = getExternalStorePrioritySchedulerSnapshot();
    expect(before.maxConcurrent).toBeGreaterThan(1);
    expect(before.ackReservedSlots).toBeGreaterThan(0);
    const backgroundSlots = before.maxConcurrent
      - before.ackReservedSlots
      - (before.healthReservedSlots ?? 0)
      - (before.normalReservedSlots ?? 0);
    const arrivals: Array<'listGraphs' | 'ack' | 'other'> = [];
    const releaseHeldListGraphs: Array<() => void> = [];
    const backgroundWork: Array<Promise<unknown>> = [];
    let listGraphRequests = 0;
    let queuedBackground: Promise<unknown> | undefined;
    let ackQuery: Promise<unknown> | undefined;

    setFetch(async (_url, init) => {
      const body = String(init?.body ?? '');
      if (body.includes('ack-priority-probe')) {
        arrivals.push('ack');
        return blazeSelectResponse();
      }
      if (body.includes('DISTINCT') && body.includes('?g')) {
        arrivals.push('listGraphs');
        listGraphRequests++;
        if (listGraphRequests <= backgroundSlots) {
          return new Promise<Response>((resolve) => {
            releaseHeldListGraphs.push(() => resolve(blazeListGraphsResponse()));
          });
        }
        return blazeListGraphsResponse();
      }
      arrivals.push('other');
      return blazeSelectResponse();
    });

    try {
      const s = new BlazegraphStore(baseUrl);
      for (let i = 0; i < backgroundSlots; i++) {
        backgroundWork.push(s.listGraphs({
          priority: 'background',
          source: `test.background.${i}`,
        }));
      }
      await waitForCondition(
        () => arrivals.filter((kind) => kind === 'listGraphs').length === backgroundSlots,
        `background listGraphs requests did not fill non-ACK lanes; arrivals=${arrivals.join(',')}`,
      );
      const saturated = getExternalStorePrioritySchedulerSnapshot();
      expect(saturated.backgroundInflight - before.backgroundInflight).toBe(backgroundSlots);

      queuedBackground = s.listGraphs({
        priority: 'background',
        source: 'test.background.queued',
      });
      const queued = getExternalStorePrioritySchedulerSnapshot();
      expect(queued.backgroundQueued - before.backgroundQueued).toBe(1);

      ackQuery = s.query(
        'SELECT ?name WHERE { # ack-priority-probe\n?s ?p ?o }',
        { priority: 'ack', source: 'test.ack' },
      );
      await waitForCondition(
        () => arrivals.includes('ack'),
        `ACK query did not reach fetch before queued background work; arrivals=${arrivals.join(',')}`,
      );

      expect(arrivals.slice(0, backgroundSlots)).toEqual(Array(backgroundSlots).fill('listGraphs'));
      expect(arrivals[backgroundSlots]).toBe('ack');
      expect(arrivals.filter((kind) => kind === 'listGraphs')).toHaveLength(backgroundSlots);
      await ackQuery;
    } finally {
      for (const release of releaseHeldListGraphs.splice(0)) release();
      await Promise.allSettled([
        ...backgroundWork,
        ...(queuedBackground ? [queuedBackground] : []),
        ...(ackQuery ? [ackQuery] : []),
      ]);
    }
  });

  it('ASK query returns boolean result', async () => {
    setFetch(async () => new Response(JSON.stringify({
      head: { link: ['https://example.test/results'] },
      boolean: true,
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    const s = new BlazegraphStore(baseUrl);
    const r = await s.query('ASK { GRAPH <http://g1> { ?s ?p ?o } }');
    expect(r.type).toBe('boolean');
    if (r.type === 'boolean') expect(r.value).toBe(true);
  });

  it.each([
    'PREFIX ex: <urn:ex:> ASK { ?s ex:p ?o }',
    'BASE <urn:base:> ASK { ?s <p> ?o }',
    '# leading comment\nASK { ?s ?p ?o }',
  ])('classifies prologue-prefixed ASK as boolean: %s', async (query) => {
    setFetch(async () => new Response(JSON.stringify({ head: {}, boolean: false }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    const result = await new BlazegraphStore(baseUrl).query(query);
    expect(result).toEqual({ type: 'boolean', value: false });
  });

  it('query throws when SPARQL endpoint returns error', async () => {
    setFetch(async () => new Response('syntax error', { status: 500 }));
    const s = new BlazegraphStore(baseUrl);
    await expect(s.query('SELECT * WHERE { ?s ?p ?o }')).rejects.toThrow(/Blazegraph query failed/);
  });

  it('CONSTRUCT returns quads from n-quads body', async () => {
    setFetch(async () => new Response(
      '<http://s> <http://p> "o" <http://g> .\n',
      { status: 200, headers: { 'Content-Type': 'text/x-nquads' } },
    ));
    const s = new BlazegraphStore(baseUrl);
    const r = await s.query('CONSTRUCT WHERE { ?s ?p ?o }');
    expect(r.type).toBe('quads');
    if (r.type === 'quads') {
      expect(r.quads.length).toBeGreaterThanOrEqual(1);
    }
  });

  it('dropGraph sends SPARQL UPDATE', async () => {
    setFetch(async () => new Response(null, { status: 200 }));
    const s = new BlazegraphStore(baseUrl);
    await s.dropGraph('http://ex.org/g1');
    expect(fetchCalls.length).toBeGreaterThan(0);
    // Direct POST: raw update body with application/sparql-update (not form-encoded).
    const call = fetchCalls.find((c) =>
      String(c[1]?.body).includes('DROP SILENT GRAPH'),
    );
    expect(call).toBeDefined();
    expect((call?.[1]?.headers as Record<string, string>)['Content-Type']).toBe('application/sparql-update; charset=utf-8');
  });

  describe('an update it gives up on', () => {
    /** A Blazegraph that holds every update until its request is aborted, and answers the cancel at once. */
    function holdUpdates(): { readonly cancelled: string[] } {
      const cancelled: string[] = [];
      setFetch(async (url, init) => {
        const target = new URL(String(url));
        if (target.searchParams.has('cancelQuery')) {
          cancelled.push(target.searchParams.get('queryId')!);
          return new Response(null, { status: 200 });
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        });
      });
      return { cancelled };
    }
    const sentId = () => new URL(String(fetchCalls[0]![0])).searchParams.get('queryId');

    it('is cancelled by its ID when its deadline passes, before the timeout returns', async () => {
      const { cancelled } = holdUpdates();
      const s = new BlazegraphStore(baseUrl, { timeout: 20 });
      const outcome = await outcomeWithin(s.update('INSERT { GRAPH <http://g> { ?s ?p ?o } } WHERE { ?s ?p ?o }'), 1_000);
      expect(outcome).toMatchObject({ name: 'TimeoutError', operation: 'update', outcome: 'indeterminate' });
      expect(sentId()).toMatch(/^[0-9a-f-]{36}$/);
      expect(cancelled).toEqual([sentId()]);
      expect(fetchCalls[1]![1]?.method).toBe('POST');
      // For the log of whoever gave up on it: how long it waited and ran, its ID, and the answer to its cancel.
      expect(storeRequestFailureOf(outcome)).toEqual({
        storeOperation: 'update', queuedMs: expect.any(Number), ranMs: expect.any(Number), queryId: sentId(),
        cancel: { outcome: 'answered', status: 200, ms: expect.any(Number) },
      });
    });

    it('is cancelled by its ID when the caller aborts it', async () => {
      const { cancelled } = holdUpdates();
      const controller = new AbortController();
      const reason = new Error('caller gave up');
      const s = new BlazegraphStore(baseUrl);
      const update = s.update('INSERT { GRAPH <http://g> { ?s ?p ?o } } WHERE { ?s ?p ?o }', { signal: controller.signal });
      await waitForCondition(() => fetchCalls.length === 1, 'update fetch did not start');
      controller.abort(reason);
      await expect(update).rejects.toBe(reason);
      expect(cancelled).toEqual([sentId()]);
    });

    /**
     * Two stores on one single-slot scheduler, as one Blazegraph's requests share their admission: the first gives up
     * on an update after 20 ms, and the second has an update waiting for the slot. Blazegraph holds the first update
     * until its request is aborted, answers the cancel as `cancel` says, and answers the waiting update at once.
     */
    function oneSlot(cancel: (init?: RequestInit) => Promise<Response>) {
      const slot = new StorePriorityScheduler({ maxConcurrent: 1, queueWaitTimeoutMs: 10_000 });
      const waiting = 'INSERT DATA { GRAPH <http://g> { <http://s> <http://p> "waiting" } }';
      setFetch(async (url, init) => {
        if (new URL(String(url)).searchParams.has('cancelQuery')) return cancel(init);
        if (String(init?.body) === waiting) return new Response(null, { status: 200 });
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        });
      });
      const giving = new BlazegraphStore(baseUrl, { isolatedScheduler: slot, timeout: 20 });
      const other = new BlazegraphStore(baseUrl, { isolatedScheduler: slot, timeout: 10_000 });
      const sent = (body: string) => fetchCalls.some(([, init]) => String(init?.body) === body);
      return { giving, waits: () => other.update(waiting), waitingSent: () => sent(waiting) };
    }

    it('keeps its slot until the cancel is answered, and still fails when the cancel cannot be sent', async () => {
      let answerCancel!: () => void;
      const cancelAnswered = new Promise<void>((resolve) => { answerCancel = resolve; });
      const { giving, waits, waitingSent } = oneSlot(async () => {
        await cancelAnswered;
        throw new Error('connection refused');
      });
      const update = giving.update('DELETE WHERE { ?s ?p ?o }');
      await waitForCondition(() => fetchCalls.length === 2, 'the cancel was not sent');
      const waiting = waits();
      // The slot is still the abandoned update's: the waiting update is not sent while the cancel is unanswered.
      expect(await outcomeWithin(update, 50)).toBe('still-pending');
      expect(await outcomeWithin(waiting, 50)).toBe('still-pending');
      expect(waitingSent()).toBe(false);
      answerCancel();
      const failed = await outcomeWithin(update, 1_000);
      expect(failed).toMatchObject({ name: 'TimeoutError', operation: 'update', outcome: 'indeterminate' });
      expect(storeRequestFailureOf(failed)).toMatchObject({ queryId: sentId(), cancel: { outcome: 'failed', reason: 'connection refused' } });
      // Then it frees the slot, and the waiting update goes.
      expect(await outcomeWithin(waiting, 1_000)).toBe('resolved');
      expect(fetchCalls).toHaveLength(3);
    });

    it('stops waiting for a cancel that never answers at the cancel deadline, keeps its error and frees its slot', async () => {
      // The cancel's own deadline: five seconds of real time, so the test fires it by hand.
      const cancelDeadlines: number[] = [];
      const cancelDeadline = new AbortController();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const spy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
        if (ms !== 5_000) return timeout(ms);
        cancelDeadlines.push(ms);
        return cancelDeadline.signal;
      });
      try {
        // A cancel that is never answered: its request ends only when its own signal aborts.
        const { giving, waits, waitingSent } = oneSlot((init) => new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        }));
        const update = giving.update('DELETE WHERE { ?s ?p ?o }');
        await waitForCondition(() => fetchCalls.length === 2, 'the cancel was not sent');
        expect(new URL(String(fetchCalls[1]![0])).searchParams.has('cancelQuery')).toBe(true);
        expect(cancelDeadlines).toEqual([5_000]);
        const waiting = waits();
        expect(await outcomeWithin(update, 50)).toBe('still-pending');
        expect(await outcomeWithin(waiting, 50)).toBe('still-pending');
        expect(waitingSent()).toBe(false);
        cancelDeadline.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
        const failed = await outcomeWithin(update, 1_000);
        expect(failed).toMatchObject({ name: 'TimeoutError', operation: 'update', outcome: 'indeterminate' });
        expect(storeRequestFailureOf(failed)).toMatchObject({ queryId: sentId(), cancel: { outcome: 'unanswered', ms: expect.any(Number) } });
        expect(await outcomeWithin(waiting, 1_000)).toBe('resolved');
        expect(fetchCalls).toHaveLength(3);
      } finally {
        spy.mockRestore();
      }
    });

    it('is not cancelled once Blazegraph answered it, even with an error', async () => {
      setFetch(async () => new Response('MALFORMED QUERY', { status: 400 }));
      const s = new BlazegraphStore(baseUrl);
      const failed = await s.update('DELETE WHERE { ?s ?p ?o }').catch((error: unknown) => error);
      expect(failed).toMatchObject({ message: expect.stringMatching(/Blazegraph update failed \(400\)/) });
      expect(fetchCalls).toHaveLength(1);
      // Its log has no ID and no cancel to name.
      expect(storeRequestFailureOf(failed)).toEqual({ storeOperation: 'update', queuedMs: expect.any(Number), ranMs: expect.any(Number) });
    });

    it('sends N-Quads without an ID, and sends no cancel for them', async () => {
      setFetch(async (_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      }));
      const s = new BlazegraphStore(baseUrl, { timeout: 20 });
      const outcome = await outcomeWithin(s.insert([{ subject: 'http://s', predicate: 'http://p', object: '"o"', graph: 'http://g' }]), 1_000);
      expect(outcome).toMatchObject({ name: 'TimeoutError', operation: 'insert' });
      expect(fetchCalls.map(([url]) => String(url))).toEqual([baseUrl]);
    });
  });

  it('update POSTs raw SPARQL to the endpoint with application/sparql-update and no COUNT scans', async () => {
    setFetch(async () => new Response(null, { status: 200 }));
    const s = new BlazegraphStore(baseUrl);
    const sparql = 'DELETE { GRAPH <http://ex.org/g> { ?s ?p ?o } } WHERE { GRAPH <http://ex.org/g> { ?s ?p ?o } }';
    const controller = new AbortController();
    await s.update(sparql, {
      priority: 'ack',
      source: 'test.blazegraph.update',
      signal: controller.signal,
    });
    // Exactly one HTTP call — the count-free contract: no before/after countQuads
    // (which would add SELECT COUNT round-trips, as deleteByPattern/prefix do).
    expect(fetchCalls).toHaveLength(1);
    const [url, init] = fetchCalls[0];
    // The update carries an ID it can be cancelled by, and nothing else in the URL.
    expect(String(url)).toMatch(new RegExp(`^${baseUrl}\\?queryId=[0-9a-f-]{36}$`));
    expect(init?.method).toBe('POST');
    // Direct POST: raw update body with application/sparql-update (not form-encoded).
    // charset=utf-8 keeps Jetty from ISO-8859-1-decoding non-ASCII literals.
    expect((init?.headers as Record<string, string>)['Content-Type']).toBe('application/sparql-update; charset=utf-8');
    expect(String(init?.body)).toBe(sparql);
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect(init?.signal).not.toBe(controller.signal);
    expect(fetchCalls.some((c) => /\bCOUNT\b/i.test(String(c[1]?.body ?? '')))).toBe(false);
    expect(fetchCalls.some((c) => String(c[1]?.body ?? '').startsWith('SELECT'))).toBe(false);
  });

  it('replaceGraph sends one staged MOVE update for the complete graph', async () => {
    const s = new BlazegraphStore(baseUrl);
    await s.replaceGraph('http://ex.org/g', [{
      subject: 'http://ex.org/new',
      predicate: 'http://ex.org/p',
      object: '"new"',
      graph: 'http://ex.org/g',
    }]);

    expect(fetchCalls).toHaveLength(1);
    const [, init] = fetchCalls[0];
    const body = String(init?.body);
    expect((init?.headers as Record<string, string>)['Content-Type'])
      .toBe('application/sparql-update; charset=utf-8');
    expect(body).toContain('urn:dkg:internal:atomic-graph-replace:');
    expect(body).toContain('INSERT DATA');
    // Non-SILENT: a missing staging graph must fail loudly, not report success.
    expect(body).toContain('MOVE GRAPH');
    expect(body).not.toContain('MOVE SILENT');
    expect(body).toContain('TO GRAPH <http://ex.org/g>');
    expect(body).toContain('<http://ex.org/new> <http://ex.org/p> "new" .');
  });

  it('replaceSubject sends ONE subject-scoped DELETE WHERE + INSERT DATA update (no MOVE)', async () => {
    const s = new BlazegraphStore(baseUrl);
    await s.replaceSubject('http://ex.org/g', 'http://ex.org/job', [{
      subject: 'http://ex.org/job',
      predicate: 'http://ex.org/p',
      object: '"new"',
      graph: 'http://ex.org/g',
    }]);

    // Exactly one update POST, application/sparql-update, subject-scoped: the
    // DELETE clears only <job>, INSERT DATA writes the new rows, and there is NO
    // whole-graph staging/MOVE (that would clobber other subjects in the graph).
    expect(fetchCalls).toHaveLength(1);
    const [, init] = fetchCalls[0];
    const body = String(init?.body);
    expect((init?.headers as Record<string, string>)['Content-Type'])
      .toBe('application/sparql-update; charset=utf-8');
    expect(body).toContain('DELETE WHERE');
    expect(body).toContain('<http://ex.org/job> ?p ?o');
    expect(body).toContain('INSERT DATA');
    expect(body).toContain('GRAPH <http://ex.org/g>');
    expect(body).toContain('<http://ex.org/job> <http://ex.org/p> "new" .');
    expect(body).not.toContain('MOVE GRAPH');
    expect(body).not.toContain('atomic-graph-replace:');
  });

  it('update honors pre-aborted options before dispatch', async () => {
    const s = new BlazegraphStore(baseUrl);
    const controller = new AbortController();
    const reason = new Error('cancel update');
    controller.abort(reason);

    await expect(
      s.update('DELETE WHERE { GRAPH <http://ex.org/g> { ?s ?p ?o } }', {
        priority: 'ack',
        signal: controller.signal,
      }),
    ).rejects.toBe(reason);
    expect(fetchCalls).toHaveLength(0);
  });

  it('update throws on non-OK response', async () => {
    setFetch(async () => new Response('boom', { status: 500 }));
    const s = new BlazegraphStore(baseUrl);
    await expect(
      s.update('DELETE WHERE { GRAPH <http://ex.org/g> { ?s ?p ?o } }'),
    ).rejects.toThrow(/Blazegraph update failed \(500\)/);
  });

  it('delete is a no-op for empty quad list', async () => {
    const s = new BlazegraphStore(baseUrl);
    await s.delete([]);
    expect(fetchCalls).toHaveLength(0);
  });

  it('delete sends SPARQL UPDATE DELETE DATA', async () => {
    setFetch(async () => new Response(null, { status: 200 }));
    const s = new BlazegraphStore(baseUrl);
    await s.delete([
      { subject: 'http://s', predicate: 'http://p', object: '"o"', graph: 'http://g' },
    ]);
    const call = fetchCalls.find((c) =>
      String(c[1]?.body).includes('DELETE DATA'),
    );
    expect(call).toBeDefined();
  });

  it('sparql update errors surface on delete failure', async () => {
    setFetch(async () => new Response('fail', { status: 500 }));
    const s = new BlazegraphStore(baseUrl);
    await expect(
      s.delete([{ subject: 'http://a', predicate: 'http://b', object: '"c"', graph: 'http://g' }]),
    ).rejects.toThrow(/Blazegraph update failed/);
  });

  it('deleteByPattern returns count delta from before/after COUNT', async () => {
    let call = 0;
    setFetch(async (_url, init) => {
      const body = String(init?.body ?? '');
      if (body.startsWith('SELECT')) {
        call++;
        return new Response(
          JSON.stringify({
            head: { vars: ['c'] },
            results: { bindings: [{ c: { type: 'literal', value: call === 1 ? '5' : '2' } }] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(null, { status: 200 });
    });
    const s = new BlazegraphStore(baseUrl);
    const removed = await s.deleteByPattern({ graph: 'http://g', subject: 'http://s' });
    expect(removed).toBe(3);
  });

  it('deleteByPatternWithoutCount sends one UPDATE and no COUNT queries', async () => {
    setFetch(async () => new Response(null, { status: 200 }));
    const s = new BlazegraphStore(baseUrl);

    await s.deleteByPatternWithoutCount({
      graph: 'http://g',
      subject: 'http://s',
    });

    expect(fetchCalls).toHaveLength(1);
    expect(String(fetchCalls[0]?.[1]?.body)).toContain('DELETE');
    expect(String(fetchCalls[0]?.[1]?.body)).not.toContain('SELECT');
  });

  it('deleteByPattern count branch keyed on direct-POST SELECT body', async () => {
    // Guards the direct-POST migration: count queries are sent as a raw
    // SPARQL body starting with SELECT, not as `query=...` form data.
    let sawRawSelect = false;
    setFetch(async (_url, init) => {
      const body = String(init?.body ?? '');
      if (body.startsWith('SELECT')) {
        sawRawSelect = true;
        return new Response(
          JSON.stringify({ head: { vars: ['c'] }, results: { bindings: [{ c: { type: 'literal', value: '1' } }] } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(null, { status: 200 });
    });
    const s = new BlazegraphStore(baseUrl);
    await s.deleteByPattern({ graph: 'http://g', subject: 'http://s' });
    expect(sawRawSelect).toBe(true);
  });

  it('deleteBySubjectPrefix returns count delta', async () => {
    let call = 0;
    setFetch(async (_url, init) => {
      const body = String(init?.body ?? '');
      if (body.startsWith('SELECT')) {
        call++;
        return new Response(
          JSON.stringify({
            head: { vars: ['c'] },
            results: { bindings: [{ c: { type: 'literal', value: call === 1 ? '10' : '4' } }] },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(null, { status: 200 });
    });
    const s = new BlazegraphStore(baseUrl);
    const removed = await s.deleteBySubjectPrefix('http://graph', 'http://prefix');
    expect(removed).toBe(6);
  });

  it('countQuads without graph uses UNION COUNT pattern', async () => {
    setFetch(async () => new Response(
      JSON.stringify({
        head: { vars: ['c'] },
        results: { bindings: [{ c: { type: 'literal', value: '99' } }] },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    const s = new BlazegraphStore(baseUrl);
    const n = await s.countQuads();
    expect(n).toBe(99);
    const body = String(fetchCalls[0][1]?.body);
    expect(body).toContain('UNION');
  });

  it('hasGraph uses ASK scoped to graph IRI', async () => {
    setFetch(async () => new Response(JSON.stringify({ boolean: false }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    const s = new BlazegraphStore(baseUrl);
    expect(await s.hasGraph('http://g')).toBe(false);
  });

  it('listGraphs maps binding ?g to IRIs', async () => {
    setFetch(async () => new Response(
      JSON.stringify({
        head: { vars: ['g'] },
        results: {
          bindings: [
            { g: { type: 'uri', value: 'http://g1' } },
            { g: { type: 'uri', value: 'http://g2' } },
          ],
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    ));
    const s = new BlazegraphStore(baseUrl);
    const graphs = await s.listGraphs();
    expect(graphs).toEqual(['http://g1', 'http://g2']);
  });

  it('CONSTRUCT failure throws Blazegraph construct failed', async () => {
    setFetch(async () => new Response('bad', { status: 502 }));
    const s = new BlazegraphStore(baseUrl);
    await expect(s.query('CONSTRUCT WHERE { ?s ?p ?o }')).rejects.toThrow(/Blazegraph construct failed/);
  });

  it('createGraph and close are no-ops', async () => {
    const s = new BlazegraphStore(baseUrl);
    await expect(s.createGraph('http://any')).resolves.toBeUndefined();
    await expect(s.close()).resolves.toBeUndefined();
    expect(fetchCalls).toHaveLength(0);
  });

  it('insert throws when a literal exceeds MUTF-8 65535 limit', async () => {
    setFetch(async () => new Response(null, { status: 200 }));
    const s = new BlazegraphStore(baseUrl);
    // 70 000 ASCII chars = 70 000 MUTF-8 bytes, exceeds 65 535
    const oversized = '"' + 'x'.repeat(70_000) + '"';
    await expect(s.insert([
      { subject: 'http://s1', predicate: 'http://p', object: '"small"', graph: 'http://g' },
      { subject: 'http://s2', predicate: 'http://p', object: oversized, graph: 'http://g' },
    ])).rejects.toMatchObject({ code: 'OVERSIZED_RDF_LITERAL' });
    expect(fetchCalls).toHaveLength(0);
  });

  it('insert allows 25KB ASCII literal (under MUTF-8 limit)', async () => {
    setFetch(async () => new Response(null, { status: 200 }));
    const s = new BlazegraphStore(baseUrl);
    const largeButValid = '"' + 'x'.repeat(25_000) + '"';
    await s.insert([
      { subject: 'http://s1', predicate: 'http://p', object: largeButValid, graph: 'http://g' },
    ]);
    expect(fetchCalls).toHaveLength(1);
    const body = String(fetchCalls[0][1]?.body);
    expect(body).toContain('http://s1');
  });

  it('insert keeps non-literal quads regardless of size', async () => {
    setFetch(async () => new Response(null, { status: 200 }));
    const s = new BlazegraphStore(baseUrl);
    const longUri = 'http://example.org/' + 'a'.repeat(80_000);
    await s.insert([
      { subject: longUri, predicate: 'http://p', object: '"o"', graph: 'http://g' },
    ]);
    expect(fetchCalls).toHaveLength(1);
    const body = String(fetchCalls[0][1]?.body);
    expect(body).toContain(longUri);
  });

  describe('RDF term formatting', () => {
    function respondToSparql(): void {
      setFetch(async (_url, init) => {
        const body = String(init?.body ?? '');
        if (body.startsWith('ASK')) {
          return new Response(JSON.stringify({ boolean: true }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (body.startsWith('SELECT')) {
          return new Response(
            JSON.stringify({ head: { vars: ['c'] }, results: { bindings: [{ c: { type: 'literal', value: '0' } }] } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(null, { status: 200 });
      });
    }
    const bodies = () => fetchCalls.map(([, init]) => String(init?.body));

    it('sends byte-identical SPARQL for well-formed terms', async () => {
      const observed = observeInvalidSparqlTerms();
      try {
        respondToSparql();
        const s = new BlazegraphStore(baseUrl);
        await s.deleteByPatternWithoutCount({
          graph: 'http://g',
          subject: '<http://s>',
          predicate: 'http://p',
          object: '"5"^^http://www.w3.org/2001/XMLSchema#integer',
        });
        await s.delete([
          { subject: 'http://s', predicate: 'http://p', object: '_:b0', graph: 'http://g' },
          { subject: '_:b0', predicate: 'http://q', object: '"v"@en', graph: 'http://g' },
        ]);
        await s.deleteBySubjectPrefix('http://g', 'http://s/');
        await s.dropGraph('http://g');
        await s.hasGraph('http://g');

        const component = 'GRAPH <http://g> {\n    <http://s> <http://p> ?b0 .\n    ?b0 <http://q> "v"@en .\n  }';
        expect(bodies()).toEqual([
          'DELETE { GRAPH <http://g> { <http://s> <http://p> "5"^^<http://www.w3.org/2001/XMLSchema#integer> } } '
            + 'WHERE { GRAPH <http://g> { <http://s> <http://p> "5"^^<http://www.w3.org/2001/XMLSchema#integer> } }',
          `DELETE { ${component} } WHERE { ${component} }`,
          'SELECT (COUNT(*) AS ?c) WHERE { GRAPH <http://g> { ?s ?p ?o } }',
          'DELETE { GRAPH <http://g> { ?s ?p ?o } } '
            + 'WHERE { GRAPH <http://g> { ?s ?p ?o . FILTER(STRSTARTS(STR(?s), "http://s/")) } }',
          'SELECT (COUNT(*) AS ?c) WHERE { GRAPH <http://g> { ?s ?p ?o } }',
          'DROP SILENT GRAPH <http://g>',
          'ASK { GRAPH <http://g> { ?s ?p ?o } }',
        ]);
        expect(observed.counted).toEqual([]);
        expect(observed.warnings).toEqual([]);
      } finally {
        observed.restore();
      }
    });

    it('refuses a malformed IRI before sending anything, and logs and counts it', async () => {
      const observed = observeInvalidSparqlTerms();
      try {
        respondToSparql();
        const s = new BlazegraphStore(baseUrl);
        await expect(s.dropGraph('http://g{x}')).rejects.toThrow(SparqlTermValidationError);
        expect(bodies()).toEqual([]);
        expect(observed.counted).toEqual([{
          value: 1,
          adapter: 'blazegraph',
          operation: 'dropGraph',
          position: 'graph',
          kind: 'iri',
          enforcement: 'reject',
        }]);
        expect(observed.warnings).toEqual([
          expect.stringContaining('blazegraph.dropGraph: invalid iri in SPARQL graph position (11 chars, fingerprint '),
        ]);
        expect(observed.warnings[0]).not.toContain('http://g{x}');
      } finally {
        observed.restore();
      }
    });

    it('refuses blank-node-safe deletes and subject prefixes no IRI can start with', async () => {
      const observed = observeInvalidSparqlTerms();
      try {
        respondToSparql();
        const s = new BlazegraphStore(baseUrl);
        await expect(s.delete([{ subject: 'http://s', predicate: 'http://p q', object: '"v"', graph: 'http://g' }]))
          .rejects.toThrow(SparqlTermValidationError);
        await expect(s.deleteBySubjectPrefix('http://g', 'http://s/\n"x"')).rejects.toThrow(SparqlTermValidationError);
        // Only the prefix delete's count query went out; neither delete was sent.
        expect(bodies()).toEqual(['SELECT (COUNT(*) AS ?c) WHERE { GRAPH <http://g> { ?s ?p ?o } }']);
        expect(observed.counted).toEqual([
          expect.objectContaining({ adapter: 'blazegraph', operation: 'delete', position: 'predicate' }),
          expect.objectContaining({
            adapter: 'blazegraph', operation: 'deleteBySubjectPrefix', position: 'subject-prefix', kind: 'iri',
          }),
        ]);
      } finally {
        observed.restore();
      }
    });

    it('labels the graph term of every graph-scoped operation', async () => {
      const observed = observeInvalidSparqlTerms();
      try {
        respondToSparql();
        const s = new BlazegraphStore(baseUrl);
        await s.hasGraph('http://g{x}');
        await s.countQuads('http://g{x}');
        await expect(s.deleteBySubjectPrefix('http://g{x}', 'urn:ok/')).rejects.toThrow(SparqlTermValidationError);
        await expect(s.deleteByPatternWithoutCount({ graph: 'http://g{x}' })).rejects.toThrow(SparqlTermValidationError);
        await expect(s.dropGraph('http://g{x}')).rejects.toThrow(SparqlTermValidationError);
        // Queries keep observe mode; every update refuses the term.
        const graphPoint = (operation: string, enforcement: string) => ({
          value: 1, adapter: 'blazegraph', operation, position: 'graph', kind: 'iri', enforcement,
        });
        expect(observed.counted).toEqual([
          graphPoint('hasGraph', 'observe'),
          graphPoint('countQuads', 'observe'),
          graphPoint('countQuads', 'observe'),
          graphPoint('deleteBySubjectPrefix', 'reject'),
          graphPoint('deleteByPattern', 'reject'),
          graphPoint('dropGraph', 'reject'),
        ]);
      } finally {
        observed.restore();
      }
    });
  });
});
