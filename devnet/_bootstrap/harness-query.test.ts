// The request `queryNode` sends and the response shapes it decodes. Every
// devnet suite that reads through `POST /api/query` goes through this helper, so
// the request body is pinned here without a devnet: a new option (`assertionName`)
// must not change what a query that does not use it sends, and the three response
// shapes and the status-and-body diagnostics must keep working for all of them.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FeeData, Wallet, type JsonRpcPayload, type JsonRpcResult } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildQueryBody, postJson, queryNode, subscribeToGraph, waitFor, type DevnetNode, type QueryOpts } from './harness.js';
import { GasMarginProvider } from './gas-margin-provider.js';
import { expectPublishedValues, literalText, runsOnBlazegraph } from './published-values.js';

const NODE = { num: 3, apiPort: 9203, authToken: 'secret-token' } as unknown as DevnetNode;

/** The body the helper built before `assertionName`, verbatim: the oracle for "purely additive". */
function bodyBeforeAssertionName(sparql: string, opts: Omit<QueryOpts, 'assertionName'> = {}): Record<string, unknown> {
  const body: Record<string, unknown> = { sparql };
  if (opts.contextGraphId) body.contextGraphId = opts.contextGraphId;
  if (opts.view) body.view = opts.view;
  if (opts.subGraphName) body.subGraphName = opts.subGraphName;
  return body;
}

describe('buildQueryBody', () => {
  const SPARQL = 'SELECT ?s WHERE { ?s ?p ?o }';

  it('sends exactly what it sent before assertionName for every combination of the existing options', () => {
    const values = <T,>(set: T): Array<T | undefined | ''> => [undefined, '', set];
    let combinations = 0;
    for (const contextGraphId of values('devnet-test')) {
      for (const view of values('working-memory')) {
        for (const subGraphName of values('sub-1')) {
          const opts = { contextGraphId, view, subGraphName } as Omit<QueryOpts, 'assertionName'>;
          expect(JSON.stringify(buildQueryBody(SPARQL, opts))).toBe(JSON.stringify(bodyBeforeAssertionName(SPARQL, opts)));
          combinations += 1;
        }
      }
    }
    expect(combinations).toBe(27);
    expect(JSON.stringify(buildQueryBody(SPARQL))).toBe(JSON.stringify({ sparql: SPARQL }));
  });

  it('pins the body of a query that sets every existing option', () => {
    expect(JSON.stringify(buildQueryBody(SPARQL, { contextGraphId: 'cg', view: 'shared-working-memory', subGraphName: 'sg' })))
      .toBe('{"sparql":"SELECT ?s WHERE { ?s ?p ?o }","contextGraphId":"cg","view":"shared-working-memory","subGraphName":"sg"}');
  });

  it('forwards assertionName after the existing options, and only when it is set', () => {
    expect(JSON.stringify(buildQueryBody(SPARQL, { contextGraphId: 'agent-context', view: 'working-memory', assertionName: 'chat-turns' })))
      .toBe('{"sparql":"SELECT ?s WHERE { ?s ?p ?o }","contextGraphId":"agent-context","view":"working-memory","assertionName":"chat-turns"}');
    expect(buildQueryBody(SPARQL, { subGraphName: 'sg', assertionName: 'a' })).toEqual({ sparql: SPARQL, subGraphName: 'sg', assertionName: 'a' });
    expect(buildQueryBody(SPARQL, { assertionName: '' })).toEqual({ sparql: SPARQL });
    expect(buildQueryBody(SPARQL, { assertionName: undefined })).toEqual({ sparql: SPARQL });
  });
});

describe('queryNode', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Stub `fetch` with one canned answer and capture what `queryNode` sends. */
  function answering(status: number, json: unknown) {
    const requests: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      requests.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(json), { status });
    }));
    return requests;
  }

  const ROW = { s: '<urn:a>', o: '"1"' };

  it.each([
    ['the current daemon shape (result.bindings)', { result: { bindings: [ROW] } }],
    ['SPARQL 1.1 JSON (results.bindings)', { results: { bindings: [ROW] } }],
    ['the legacy flat shape (bindings)', { bindings: [ROW] }],
  ])('returns the bindings of %s', async (_label, json) => {
    answering(200, json);

    await expect(queryNode(NODE, 'SELECT ?s ?o WHERE { ?s ?p ?o }')).resolves.toEqual([ROW]);
  });

  it('sends the built body to /api/query with the node bearer token, assertionName included', async () => {
    const requests = answering(200, { result: { bindings: [] } });
    const opts = { contextGraphId: 'agent-context', view: 'working-memory', assertionName: 'chat-turns' };

    await queryNode(NODE, 'SELECT ?s WHERE { ?s ?p ?o }', opts);

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe('http://127.0.0.1:9203/api/query');
    expect(requests[0].headers.Authorization).toBe('Bearer secret-token');
    expect(requests[0].body).toEqual(buildQueryBody('SELECT ?s WHERE { ?s ?p ?o }', opts));
    expect(requests[0].body).toHaveProperty('assertionName', 'chat-turns');
  });

  it('keeps assertionName out of the request of a query that does not set it', async () => {
    const requests = answering(200, { bindings: [] });

    await queryNode(NODE, 'SELECT ?s WHERE { ?s ?p ?o }', { contextGraphId: 'devnet-test', view: 'verifiable-memory' });

    expect(requests[0].body).toEqual({ sparql: 'SELECT ?s WHERE { ?s ?p ?o }', contextGraphId: 'devnet-test', view: 'verifiable-memory' });
    expect(requests[0].body).not.toHaveProperty('assertionName');
  });

  it('fails with the node, the status and the body when the query is refused', async () => {
    answering(500, { error: 'store is down' });

    await expect(queryNode(NODE, 'SELECT ?s WHERE { ?s ?p ?o }'))
      .rejects.toThrow('query on node3 failed (500): {"error":"store is down"}');
  });

  it('throws on a 200 it does not recognise instead of reading it as zero rows', async () => {
    answering(200, { unexpected: 'shape' });

    await expect(queryNode(NODE, 'SELECT ?s WHERE { ?s ?p ?o }'))
      .rejects.toThrow('unrecognised /api/query response shape on node3: {"unexpected":"shape"}');
  });

  describe('the retryable authority 503', () => {
    const UNAVAILABLE = { error: 'temporarily unavailable', code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true };
    const SERVED = new Response(JSON.stringify({ result: { bindings: [ROW] } }));

    /** Answer each request with the next of `answers` (the last repeats), and note when it came. */
    function scripted(answers: Array<() => Response>) {
      const sentAt: number[] = [];
      const start = Date.now();
      vi.stubGlobal('fetch', vi.fn(async () => {
        sentAt.push(Date.now() - start);
        return answers[Math.min(sentAt.length - 1, answers.length - 1)]();
      }));
      return sentAt;
    }
    const unavailable = (retryAfter?: string) => () => new Response(JSON.stringify(UNAVAILABLE), {
      status: 503, ...(retryAfter === undefined ? {} : { headers: { 'Retry-After': retryAfter } }),
    });

    beforeEach(() => {
      vi.useFakeTimers();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
    });
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it('sends the same query again no sooner than Retry-After asks, and returns the rows it then gets', async () => {
      const sentAt = scripted([unavailable('3'), unavailable('3'), () => SERVED.clone()]);

      const rows = queryNode(NODE, 'SELECT ?s WHERE { ?s ?p ?o }', { contextGraphId: 'cg' });
      await vi.advanceTimersByTimeAsync(2_999);
      expect(sentAt).toEqual([0]);
      await vi.advanceTimersByTimeAsync(3_001);

      await expect(rows).resolves.toEqual([ROW]);
      expect(sentAt).toEqual([0, 3_000, 6_000]);
      const bodies = vi.mocked(fetch).mock.calls.map(([, init]) => init?.body);
      expect(new Set(bodies).size).toBe(1);
    });

    it('backs off on its own when no Retry-After is given', async () => {
      const sentAt = scripted([unavailable(), unavailable(), unavailable(), () => SERVED.clone()]);

      const rows = queryNode(NODE, 'SELECT ?s WHERE { ?s ?p ?o }');
      await vi.advanceTimersByTimeAsync(7_000);

      await expect(rows).resolves.toEqual([ROW]);
      expect(sentAt).toEqual([0, 1_000, 3_000, 7_000]);
    });

    it('fails with the status and body when the retries run out', async () => {
      const sentAt = scripted([unavailable('1')]);

      const rows = queryNode(NODE, 'SELECT ?s WHERE { ?s ?p ?o }');
      const refused = expect(rows).rejects.toThrow(/query on node3 failed \(503\): .*CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE/);
      await vi.advanceTimersByTimeAsync(60_000);

      await refused;
      expect(sentAt).toEqual([0, 1_000, 3_000, 7_000, 15_000]);
    });

    it('does not wait out a Retry-After longer than its bound', async () => {
      const sentAt = scripted([unavailable('120')]);

      await expect(queryNode(NODE, 'SELECT ?s WHERE { ?s ?p ?o }')).rejects.toThrow('failed (503)');
      expect(sentAt).toEqual([0]);
    });

    it.each([
      ['a busy store', 503, { error: 'busy', code: 'STORE_SCHEDULER_BUSY', retryable: true }],
      ['the code without the retryable mark', 503, { error: 'x', code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE' }],
      ['the same body under another status', 500, UNAVAILABLE],
      ['a refusal', 403, { error: 'Not authorized' }],
    ])('does not repeat %s', async (_label, status, json) => {
      const requests = answering(status, json);

      await expect(queryNode(NODE, 'SELECT ?s WHERE { ?s ?p ?o }')).rejects.toThrow(`failed (${status})`);
      expect(requests).toHaveLength(1);
    });

    it('waits for subscription authority before retrying the same edge subscription', async () => {
      const busy = { ...UNAVAILABLE, code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE' };
      const sentAt = scripted([
        () => new Response(JSON.stringify(busy), { status: 503, headers: { 'Retry-After': '3' } }),
        () => new Response(JSON.stringify({ subscribed: 'cg' })),
      ]);
      const result = subscribeToGraph(NODE, 'cg');
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(result).resolves.toMatchObject({ status: 200, json: { subscribed: 'cg' } });
      expect(sentAt).toEqual([0, 3_000]);
      for (const [url, init] of vi.mocked(fetch).mock.calls) {
        expect(url).toBe('http://127.0.0.1:9203/api/context-graph/subscribe');
        expect(init?.body).toBe(JSON.stringify({ contextGraphId: 'cg' }));
      }
    });

    it.each([
      [403, { error: 'Not authorized' }],
      [503, { code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', retryable: false }],
      [503, UNAVAILABLE],
    ])('surfaces a non-repeatable subscribe answer immediately (%s)', async (status, json) => {
      const requests = answering(status, json);
      await expect(subscribeToGraph(NODE, 'cg')).resolves.toMatchObject({ status, json });
      expect(requests).toHaveLength(1);
    });

    it('leaves postJson to report the answer as it came, for a suite that checks the status itself', async () => {
      const sentAt = scripted([unavailable('3')]);

      await expect(postJson(NODE, '/api/query', { sparql: 'x' })).resolves.toEqual({ status: 503, json: UNAVAILABLE });
      expect(sentAt).toEqual([0]);
    });
  });
});

// A node that just learned about a graph answers a retryable 503. Inside a wait that means "not yet".
describe('waitFor around queryNode', () => {
  const NOT_YET = { error: 'temporarily unavailable', code: 'SOME_READ_UNAVAILABLE', retryable: true };
  const rows = () => new Response(JSON.stringify({ result: { bindings: [{ o: '"x"' }] } }), { status: 200 });
  const failing = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Answer the n-th request with the n-th answer, and every later one with the last. */
  function answers(...makers: Array<() => Response>) {
    let n = 0;
    const fetchStub = vi.fn(async () => makers[Math.min(n++, makers.length - 1)]!());
    vi.stubGlobal('fetch', fetchStub);
    return fetchStub;
  }
  const found = async () => ((await queryNode(NODE, 'SELECT ?o WHERE { ?s ?p ?o }')).length > 0 ? true : null);

  it('asks again after a retryable 503 and gives the value once the node has it', async () => {
    const fetchStub = answers(() => failing(503, NOT_YET), () => failing(503, NOT_YET), rows);
    await expect(waitFor('a row', 5_000, 1, found)).resolves.toBe(true);
    expect(fetchStub).toHaveBeenCalledTimes(3);
  });

  it('names the last answer when the limit is reached', async () => {
    answers(() => failing(503, NOT_YET));
    await expect(waitFor('a row', 30, 1, found)).rejects.toThrow(
      /^timed out after 30ms waiting for: a row; last answer: query on node3 failed \(503\): .*SOME_READ_UNAVAILABLE/,
    );
  });

  it.each([
    ['a 503 that is not marked retryable', 503, { error: 'down' }],
    ['a 500 that is marked retryable', 500, NOT_YET],
    ['a refusal', 403, { error: 'no' }],
  ])('ends at once on %s', async (_label, status, body) => {
    const fetchStub = answers(() => failing(status, body), rows);
    await expect(waitFor('a row', 5_000, 1, found)).rejects.toThrow(`query on node3 failed (${status})`);
    expect(fetchStub).toHaveBeenCalledTimes(1);
  });

  it('leaves a retryable 503 an error outside a wait', async () => {
    answers(() => failing(503, NOT_YET), rows);
    await expect(queryNode(NODE, 'SELECT ?o WHERE { ?s ?p ?o }')).rejects.toThrow('query on node3 failed (503)');
  });
});

/** The provider that suites send transactions with, on canned answers in place of a chain. */
class CannedProvider extends GasMarginProvider {
  static readonly ANSWERS: Record<string, unknown> = {
    eth_chainId: '0x7a69', eth_blockNumber: '0x1', eth_getTransactionCount: '0x0', eth_estimateGas: '0x7a123',
  };

  override async _send(payload: JsonRpcPayload | JsonRpcPayload[]): Promise<JsonRpcResult[]> {
    return [payload].flat().map(({ id, method }) => {
      if (!(method in CannedProvider.ANSWERS)) throw new Error(`no canned answer for ${method}`);
      return { id, result: CannedProvider.ANSWERS[method] } as JsonRpcResult;
    });
  }

  override async getFeeData(): Promise<FeeData> {
    return new FeeData(1n, null, null);
  }
}

describe('GasMarginProvider', () => {
  it('gives the transaction of a connected wallet half as much gas again as the estimate', async () => {
    const provider = new CannedProvider('http://127.0.0.1:1', { chainId: 31337, name: 'localhost' }, { staticNetwork: true });
    try {
      const wallet = Wallet.createRandom().connect(provider);
      const populated = await wallet.populateTransaction({ to: wallet.address, type: 0 });
      expect(populated.gasLimit).toBe(500_003n + 250_001n);
    } finally {
      provider.destroy();
    }
  });
});

// `expectPublishedValues` is what the suites say "an update replaces" with, so what it accepts
// and refuses is pinned here.
describe('published values', () => {
  const STATEMENT = { contextGraphId: 'devnet-test', subject: 'urn:a', predicate: 'https://schema.org/name' };
  const ONCE = { timeoutMs: 0, intervalMs: 1 };
  let home: string;
  let node: DevnetNode;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'published-values-'));
    writeFileSync(join(home, 'config.json'), JSON.stringify({ store: { backend: 'oxigraph-server' } }));
    node = { num: 1, apiPort: 9201, authToken: 't', home } as unknown as DevnetNode;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(home, { recursive: true, force: true });
  });

  /** Answer the named view with `view` and a query without a view with `plain`. */
  function answering(view: string[], plain: string[]): void {
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const values = (JSON.parse(String(init.body)) as { view?: string }).view === 'verifiable-memory' ? view : plain;
      return new Response(JSON.stringify({ result: { bindings: values.map((value) => ({ o: `"${value}"` })) } }), { status: 200 });
    }));
  }

  describe('expectPublishedValues', () => {
    it('accepts exactly the wanted value, also when two copies hold it', async () => {
      answering(['new', 'new'], ['new']);
      await expectPublishedValues([node], STATEMENT, ['new'], ONCE);
    });

    it.each([
      ['the old value beside the new one in the view', ['old', 'new'], ['new'], /node1 \(oxigraph-server\), verifiable-memory view: \["new","old"\]$/],
      ['the old value beside the new one in the default query', ['new'], ['old', 'new'], /default query: \["new","old"\]$/],
      ['no value at all', [], ['new'], /verifiable-memory view: \[\]$/],
    ])('refuses %s and says what it saw', async (_label, view, plain, message) => {
      answering(view, plain);
      await expect(expectPublishedValues([node], STATEMENT, ['new'], ONCE)).rejects.toThrow(message);
    });
  });

  it('ends at once when a node refuses the query', async () => {
    const fetchStub = vi.fn(async () => new Response(JSON.stringify({ error: 'no' }), { status: 403 }));
    vi.stubGlobal('fetch', fetchStub);
    await expect(expectPublishedValues([node], STATEMENT, ['new'], { timeoutMs: 5_000, intervalMs: 1 })).rejects.toThrow('failed (403)');
    expect(fetchStub).toHaveBeenCalledTimes(2); // one per way of reading
  });

  it('reads the escapes of an N-Triples term, so that a text can be compared as it was written', () => {
    expect(literalText('"a \\"b\\" \\\\n \\n\\u010D \\U0001F600"@en')).toBe('a "b" \\n \nč 😀');
    expect(literalText({ type: 'literal', value: 'plain' })).toBe('plain');
  });

  describe('runsOnBlazegraph', () => {
    it('says NOT RUN for a node on another store, and fails where every store is required', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      vi.stubEnv('DEVNET_REQUIRE_ALL_BACKENDS', '');
      expect(runsOnBlazegraph(node, 'an update')).toBe(false);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('NOT RUN on Blazegraph: an update'));
      vi.stubEnv('DEVNET_REQUIRE_ALL_BACKENDS', '1');
      expect(() => runsOnBlazegraph(node, 'an update')).toThrow(/NOT RUN on Blazegraph/);
      writeFileSync(join(home, 'config.json'), JSON.stringify({ store: { backend: 'blazegraph' } }));
      expect(runsOnBlazegraph(node, 'an update')).toBe(true);
    });
  });
});
