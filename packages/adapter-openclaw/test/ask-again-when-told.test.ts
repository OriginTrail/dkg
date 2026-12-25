import { afterEach, describe, expect, it, vi } from 'vitest';
import { DkgDaemonClient } from '../src/dkg-client.js';
import { DkgMemorySearchManager } from '../src/DkgMemoryPlugin.js';

const refusal = (retryAfter: string, body: Record<string, unknown> = {}) => () => Response.json(
  { error: 'the store is busy', retryable: true, ...body },
  { status: 503, headers: { 'Retry-After': retryAfter } },
);
const answer = () => Response.json({ peerId: 'peer-1', result: { bindings: [] } });

/** A client whose node gives these answers in turn, the last one from then on. */
function clientOf(answers: Array<() => Response>, timeoutMs?: number) {
  const fetcher = vi.fn<typeof fetch>(async () => (answers.length > 1 ? answers.shift()! : answers[0])());
  vi.stubGlobal('fetch', fetcher);
  return { fetcher, client: new DkgDaemonClient({ baseUrl: 'http://localhost:9200', apiToken: 'test', timeoutMs }) };
}

const READS: Array<[string, (client: DkgDaemonClient) => Promise<unknown>]> = [
  ['a GET', (client: DkgDaemonClient) => client.getFullStatus()],
  ['a query', (client: DkgDaemonClient) => client.query('ASK {}')],
];

/** Answers that never come: the request ends when the client's own time limit does. */
function cutOff() {
  const limit = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
  return () => {
    limit.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    throw limit.signal.reason;
  };
}

describe('a node that asks to try again shortly', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(READS)('gets %s again and its answer is returned', async (_name, read) => {
    const { client, fetcher } = clientOf([refusal('0'), answer]);
    await expect(read(client)).resolves.toMatchObject({ peerId: 'peer-1' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('is asked three times at most, and then its reason and its wait are reported', async () => {
    const { client, fetcher } = clientOf([refusal('0')]);
    await expect(client.getFullStatus()).rejects.toMatchObject({
      name: 'DkgDaemonHttpError', status: 503, retry: { afterMs: 0 },
      message: 'DKG daemon /api/status responded 503: {"error":"the store is busy","retryable":true}'
        + ' (The node asks to try again after 0 s.)',
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('waits as long as Retry-After says', async () => {
    vi.useFakeTimers();
    const { client, fetcher } = clientOf([refusal('3'), answer]);
    const status = client.getFullStatus();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(status).resolves.toMatchObject({ peerId: 'peer-1' });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the wait does not fit into the time limit', '2', 2_500],
    ['the node asks for more than 5 s', '6', 30_000],
  ])('is not asked again when %s', async (_name, retryAfter, timeoutMs) => {
    const { client, fetcher } = clientOf([refusal(retryAfter), answer], timeoutMs);
    await expect(client.getFullStatus()).rejects.toThrow(`(The node asks to try again after ${retryAfter} s.)`);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(READS)('reports the reason of the node when a repeat of %s runs into the time limit', async (_name, read) => {
    const { client, fetcher } = clientOf([refusal('0'), cutOff()]);
    await expect(read(client)).rejects.toMatchObject({
      name: 'DkgDaemonHttpError', status: 503, message: expect.stringContaining('the store is busy'),
    });
    expect(fetcher).toHaveBeenCalledTimes(2);

    const first = clientOf([cutOff()]);
    await expect(read(first.client)).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(first.fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(READS)('is not asked %s again when the store reached a limit of its own', async (_name, read) => {
    const { client, fetcher } = clientOf([refusal('0', { outcome: 'indeterminate' }), answer]);
    const error = await read(client).then(() => undefined, (e: Error) => e);
    expect(error).toMatchObject({ name: 'DkgDaemonHttpError', status: 503 });
    expect(error?.message).not.toContain('try again');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('is not asked again without `retryable: true`', async () => {
    const { client, fetcher } = clientOf([refusal('0', { retryable: undefined }), answer]);
    await expect(client.getFullStatus()).rejects.toThrow(/responded 503: \{"error":"the store is busy"\}$/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a share', (client: DkgDaemonClient) => client.knowledgeAssetShare('team', 'asset')],
    ['an import', (client: DkgDaemonClient) => client.importAssertionFile('team', 'asset', Buffer.from('x'), 'x.md')],
  ])('gets %s once, and the error says when to send it again', async (_name, write) => {
    const { client, fetcher } = clientOf([refusal('3'), answer]);
    await expect(write(client)).rejects.toThrow('(The node asks to try again after 3 s, with the same request.)');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('gets the queries of a memory search again, but those of the recall before a prompt once', async () => {
    const { client, fetcher } = clientOf([refusal('0')]);
    const memory = new DkgMemorySearchManager({
      client,
      resolver: { getSession: () => undefined, getDefaultAgentAddress: () => '0xabc', listAvailableContextGraphs: () => [] },
    });
    await expect(memory.searchNarrow('winter plans', { caller: 'hook' })).rejects.toThrow('All memory query layers failed');
    expect(fetcher).toHaveBeenCalledTimes(3);
    fetcher.mockClear();
    // The reason of the first layer, and that the node asks to try again.
    await expect(memory.search('winter plans')).rejects.toThrow(
      /^All memory query layers failed.* agent-context-wm: .*the store is busy.*\(The node asks to try again after 0 s\.\)$/,
    );
    expect(fetcher).toHaveBeenCalledTimes(9);
  });

  it.each([
    ['names shared memory left out at once when the other layers answer', ['shared-working-memory'], 1],
    ['still asks the other layers again when no layer is ready', ['working-memory', 'shared-working-memory', 'verifiable-memory'], 3],
  ])('%s', async (_case, refusedViews, otherAsks) => {
    const asked: string[] = [];
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_url, init) => {
      const { view } = JSON.parse(String(init?.body)) as { view: string };
      asked.push(view);
      return refusedViews.includes(view)
        ? refusal('0', { code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE' })()
        : answer();
    }));
    const memory = new DkgMemorySearchManager({
      client: new DkgDaemonClient({ baseUrl: 'http://localhost:9200', apiToken: 'test' }),
      resolver: { getSession: () => undefined, getDefaultAgentAddress: () => '0xabc', listAvailableContextGraphs: () => [] },
    });
    await memory.search('winter plans').catch(() => undefined);

    const asks = (view: string) => asked.filter((other) => other === view).length;
    expect(asks('shared-working-memory')).toBe(1);
    expect(asks('working-memory')).toBe(otherAsks);
    expect(asks('verifiable-memory')).toBe(otherAsks);
  });
});
