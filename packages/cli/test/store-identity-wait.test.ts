import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DkgConfig } from '../src/config.js';
import { runPreAgentStoreBootSteps } from '../src/daemon/pre-agent-store-boot.js';
import { STORE_IDENTITY_WAIT_MS } from '../src/daemon/store-identity-wait.js';

/** How long one request to the store may take before the agent exists. */
const REQUEST_LIMIT_MS = 5_000;
const store = { backend: 'blazegraph', options: { url: 'http://store.invalid/sparql' } };

type Answer = () => Response | Promise<Response>;
const ok: Answer = () => new Response('{"boolean":true}');
const tag = (name?: string): Answer => () => new Response(JSON.stringify({
  results: { bindings: name === undefined ? [] : [{ name: { value: name } }] },
}));

/** No answer until the request is given up, as `fetch` reports that. */
const silent = (signal: AbortSignal) => new Promise<never>((_resolve, reject) => {
  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});
/** An answer that begins and never ends. */
const stalled = (signal: AbortSignal) => new Response(new ReadableStream({
  start(body) {
    body.enqueue(new TextEncoder().encode('{"results":'));
    signal.addEventListener('abort', () => body.error(signal.reason), { once: true });
  },
}));

/** An answer whose connection is lost half-way, as `fetch` reports that. */
const dropped = () => new Response(new ReadableStream({
  start(body) { body.enqueue(new TextEncoder().encode('{"results":')); },
  pull(body) { body.error(new TypeError('terminated')); },
}));

describe('the ownership check of a start whose store is slow', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    vi.spyOn(process, 'exit').mockImplementation((code) => { throw new Error(`exit ${code}`); });
  });
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  /**
   * Runs the real steps before the agent against a store that gives these answers to reads of the tag, the last one
   * from then on, on a clock that only the limits and the pauses move.
   */
  async function boot(reads: Array<(signal: AbortSignal) => Response | Promise<Response>>, ask: Answer = ok, signal?: AbortSignal) {
    const requests: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string; signal: AbortSignal }) => {
      const kind = init.body.startsWith('update=') ? 'write' : init.body.startsWith('query=ASK') ? 'ask' : 'read';
      requests.push(kind);
      if (kind === 'write') return ok();
      if (kind === 'ask') return ask();
      return reads[Math.min(requests.filter((request) => request === 'read').length, reads.length) - 1]!(init.signal);
    }));
    const lines: string[] = [];
    const startedAt = performance.now();
    let settled = false;
    const outcome = runPreAgentStoreBootSteps({
      managedOxigraph: null, runtimeStore: store, runtimeStoreConfig: { store } as unknown as DkgConfig,
      dataDir: '/nonexistent', nodeName: 'this-node', signal, log: (line) => { lines.push(line); },
    }).then(() => undefined, (error: unknown) => error as Error).finally(() => { settled = true; });
    while (!settled) {
      if (vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
      await new Promise((resolve) => { setImmediate(resolve); });
    }
    const count = (kind: string) => requests.filter((request) => request === kind).length;
    return {
      error: await outcome, lines, reads: count('read'), writes: count('write'), tookMs: performance.now() - startedAt,
      warnings: lines.filter((line) => line.includes('asking again')),
    };
  }

  it.each([['does not answer', silent], ['begins an answer and does not end it', stalled]])(
    'goes on once a store that %s for a while, and answers ASK, says whose it is', async (_what, slow) => {
      const { error, reads, writes, tookMs, warnings } = await boot([slow, slow, slow, tag('this-node')]);

      expect(error).toBeUndefined();
      expect(reads).toBe(4);
      // A read without an answer never counts as a store without a tag.
      expect(writes).toBe(0);
      expect(tookMs).toBe(3 * REQUEST_LIMIT_MS + 2_000 + 4_000 + 8_000);
      expect(warnings).toEqual([[2, 2], [4, 3], [8, 4]].map(([pause, attempt]) =>
        '[STORE-IDENTITY] the store answers, but did not say in time which node it belongs to; '
        + `asking again in ${pause} s (attempt ${attempt})`));
    });

  it('tags a store that says after a while that it has no tag', async () => {
    const { error, reads, writes } = await boot([silent, tag()]);

    expect(error).toBeUndefined();
    expect([reads, writes]).toEqual([2, 1]);
  });

  it('exits as before, but later, when the store never says whose it is', async () => {
    const { error, lines, reads, writes, tookMs, warnings } = await boot([silent]);

    expect(error?.message).toBe('exit 1');
    expect(lines.at(-1)).toMatch(/^\[STORE-IDENTITY\] failed to verify namespace ownership: identity SELECT failed: /);
    // Every announced attempt was made.
    expect(reads).toBe(warnings.length + 1);
    expect(reads).toBe(7);
    expect(writes).toBe(0);
    expect(tookMs).toBe(79_000);
    expect(tookMs).toBeLessThanOrEqual(STORE_IDENTITY_WAIT_MS + REQUEST_LIMIT_MS);
  });

  it.each<[string, (signal: AbortSignal) => Response | Promise<Response>, RegExp]>([
    ['belongs to another node', tag('other-node'), /owned by a different node/],
    ['refuses the connection', () => { throw new TypeError('fetch failed'); }, /failed to verify namespace ownership: .*fetch failed/],
    ['refuses the read', () => new Response('', { status: 503 }), /failed to verify namespace ownership: .*HTTP 503/],
    // It may be another node's store, so an answer that can't be read must not lead to a write.
    ['drops the connection in the middle of its answer', dropped, /failed to verify namespace ownership: .*terminated/],
    ['cuts its answer off', () => new Response('{"results":{"bindings":[{"name":'), /failed to verify namespace ownership: /],
    ['gives an empty answer', () => new Response(''), /failed to verify namespace ownership: /],
    ['answers with a web page', () => new Response('<html><body>Sign in</body></html>'), /failed to verify namespace ownership: /],
    ['answers with other JSON', () => new Response('{"boolean":true}'), /failed to verify namespace ownership: .*not a SPARQL result/],
    ['names no node in its answer', () => new Response('{"results":{"bindings":[{}]}}'), /failed to verify namespace ownership: .*not a SPARQL result/],
  ])('exits at once when the store %s', async (_what, answer, line) => {
    const { error, lines, reads, writes, tookMs, warnings } = await boot([answer]);

    expect(error?.message).toBe('exit 1');
    expect(lines.at(-1)).toMatch(line);
    expect([reads, writes, warnings.length, tookMs]).toEqual([1, 0, 0, 0]);
  });

  it('exits after the first timeout when the store does not answer ASK any more', async () => {
    let asked = 0;
    const { error, lines, reads, warnings } = await boot([silent], () => {
      asked += 1;
      if (asked > 1) throw new TypeError('fetch failed');
      return ok();
    });

    expect(error?.message).toBe('exit 1');
    expect(lines.at(-1)).toMatch(/failed to verify namespace ownership/);
    expect([asked, reads, warnings.length]).toEqual([2, 1, 0]);
  });

  it.each([['a read', REQUEST_LIMIT_MS - 1_000, 0], ['a pause', REQUEST_LIMIT_MS + 1_000, 1]])(
    'ends without an exit of its own when the node is asked to stop during %s', async (_when, afterMs, warned) => {
      const stop = new AbortController();
      setTimeout(() => stop.abort(new DOMException('asked to stop', 'AbortError')), afterMs);

      const { error, reads, warnings } = await boot([silent], ok, stop.signal);

      expect(error).toMatchObject({ name: 'AbortError', message: 'asked to stop' });
      expect(process.exit).not.toHaveBeenCalled();
      expect([reads, warnings.length]).toEqual([1, warned]);
    });
});
