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

describe('a node that asks to try again shortly', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ['a GET', (client: DkgDaemonClient) => client.getFullStatus()],
    ['a query', (client: DkgDaemonClient) => client.query('ASK {}')],
  ])('gets %s again and its answer is returned', async (_name, read) => {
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
    await expect(memory.search('winter plans')).rejects.toThrow('All memory query layers failed');
    expect(fetcher).toHaveBeenCalledTimes(9);
  });
});
