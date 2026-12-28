import { afterEach, describe, expect, it, vi } from 'vitest';
import { DkgClient } from '../src/client.js';
import { registerMemorySearchTool } from '../src/tools/memory-search.js';
import { FakeServer, makeConfig } from './harness.js';

const ANSWER = { peerId: 'peer-1', result: { type: 'bindings', bindings: [] } };
const refusal = (retryAfter: string | null, body: Record<string, unknown> = {}) => () => Response.json(
  { error: 'the store is busy', retryable: true, ...body },
  { status: 503, headers: retryAfter === null ? {} : { 'Retry-After': retryAfter } },
);
const answer = () => Response.json(ANSWER);

/** A client whose node gives these answers in turn, the last one from then on. */
function clientOf(answers: Array<() => Response>, readTimeoutMs?: number) {
  const fetcher = vi.fn<typeof fetch>(async () => (answers.length > 1 ? answers.shift()! : answers[0])());
  return { fetcher, client: new DkgClient({ config: makeConfig(), fetcher, readTimeoutMs }) };
}

const query = (client: DkgClient) => client.query({ sparql: 'SELECT * WHERE { ?s ?p ?o }', contextGraphId: 'team' });

const READS: Array<[string, (client: DkgClient) => Promise<unknown>]> = [
  ['a GET', (client: DkgClient) => client.getStatus()],
  ['a query', query],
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
    vi.restoreAllMocks();
  });

  it.each(READS)('gets %s again and its answer is returned', async (_name, read) => {
    const { client, fetcher } = clientOf([refusal('0'), answer]);
    await expect(read(client)).resolves.toBeDefined();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it('is asked three times at most, and then its reason and its wait are reported', async () => {
    const { client, fetcher } = clientOf([refusal('0')]);
    await expect(client.getStatus()).rejects.toMatchObject({
      name: 'DkgHttpError', status: 503, retry: { afterMs: 0 },
      message: 'GET /api/status → 503: the store is busy (The node asks to try again after 0 s.)',
    });
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('gives its reason and its wait when every layer of a memory search is refused', async () => {
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    // The first answer is the node's status, which names the agent.
    const { client } = clientOf([answer, refusal('0')]);
    const server = new FakeServer();
    registerMemorySearchTool(server.asMcpServer(), client, makeConfig());
    const result = await server.call('dkg_memory_search', { query: 'winter plans', projectId: 'team' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(
      /^All memory query layers failed.* agent-context-wm: .*the store is busy \(The node asks to try again after 0 s\.\)$/,
    );
  });

  it.each([['3', 3_000], [null, 1_000]])('waits as long as Retry-After %s says', async (retryAfter, waitMs) => {
    vi.useFakeTimers();
    const { client, fetcher } = clientOf([refusal(retryAfter), answer]);
    const status = client.getStatus();
    await vi.advanceTimersByTimeAsync(waitMs - 1);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(status).resolves.toEqual(ANSWER);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['the wait does not fit into the time limit', '2', 2_500],
    ['the node asks for more than 5 s', '6', 30_000],
  ])('is not asked again when %s', async (_name, retryAfter, readTimeoutMs) => {
    const { client, fetcher } = clientOf([refusal(retryAfter), answer], readTimeoutMs);
    await expect(client.getStatus()).rejects.toThrow(`(The node asks to try again after ${retryAfter} s.)`);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(READS)('reports the reason of the node when a repeat of %s runs into the time limit', async (_name, read) => {
    const { client, fetcher } = clientOf([refusal('0'), cutOff()]);
    await expect(read(client)).rejects.toMatchObject({
      name: 'DkgHttpError', status: 503, message: expect.stringContaining('the store is busy'),
    });
    expect(fetcher).toHaveBeenCalledTimes(2);

    const first = clientOf([cutOff()]);
    await expect(read(first.client)).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(first.fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(READS)('is not asked %s again when the store reached a limit of its own', async (_name, read) => {
    const { client, fetcher } = clientOf([refusal('0', { outcome: 'indeterminate' }), answer]);
    const error = await read(client).then(() => undefined, (e: Error) => e);
    expect(error).toMatchObject({ name: 'DkgHttpError', status: 503 });
    expect(error?.message).not.toContain('try again');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('is not asked again without `retryable: true`', async () => {
    const { client, fetcher } = clientOf([refusal('0', { retryable: undefined }), answer]);
    await expect(client.getStatus()).rejects.toThrow(/→ 503: the store is busy$/);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['', {}],
    [' It may already have been applied, in full or in part.', { outcome: 'indeterminate' }],
  ])('gets a write once, and the error says when to send it again.%s', async (applied, body) => {
    const { client, fetcher } = clientOf([refusal('3', body), answer]);
    await expect(client.knowledgeAssetShare({ contextGraphId: 'team', name: 'asset' })).rejects.toThrow(
      `→ 503: the store is busy (The node asks to try again after 3 s, with the same request.${applied})`,
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('gets an import once, and the error says when to send it again', async () => {
    const { client, fetcher } = clientOf([refusal('3'), answer]);
    await expect(client.importAssertionFile({
      contextGraphId: 'team', assertionName: 'asset', fileBuffer: Buffer.from('x'), fileName: 'x.md',
    })).rejects.toThrow('(The node asks to try again after 3 s, with the same request.)');
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
