// SPDX-License-Identifier: Apache-2.0
/** The watch over a restart, on a small server that answers as told: what it must notice, and what is fine. */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { sleep, type DevnetNode } from '../_bootstrap/harness.js';
import { watchThrough, type Ask } from './nodes.js';

interface Reply { status: number; body: object }
const RIGHT: Reply = { status: 200, body: { result: { bindings: [{ s: 'urn:a', o: '"A"' }] } } };
const EMPTY = { status: 200, body: { result: { bindings: [] } } };
const TRY_AGAIN = { status: 503, body: { code: 'NOT_LOADED', retryable: true } };
const NOT_FOUND = { status: 404, body: { error: 'no such graph' } };
const question: Ask = { name: 'a question', contextGraphId: 'g', sparql: 'SELECT', options: {}, right: [{ s: 'urn:a', o: 'A' }] };

let server: Server | undefined;
const close = async (): Promise<void> => {
  const closing = server;
  server = undefined;
  if (closing) await new Promise<void>((done) => { closing.close(() => done()); closing.closeAllConnections(); });
};
afterEach(close);

/** A server that gives these answers in turn, and the last one from then on. */
async function listen(port: number, answers: readonly Reply[]): Promise<number> {
  const left = [...answers];
  const started = createServer((_req, res) => {
    const { status, body } = left.length > 1 ? left.shift()! : left[0]!;
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
  });
  server = started;
  await new Promise<void>((done) => { started.listen(port, '127.0.0.1', done); });
  return (started.address() as AddressInfo).port;
}

/** Watches a node that gives `before`, goes away, and comes back with `answers`. */
async function watchReturn(answers: readonly Reply[], limitMs = 20_000, before: readonly Reply[] = [RIGHT]) {
  const port = await listen(0, before);
  return watchThrough({ num: 9, apiPort: port, authToken: '' } as DevnetNode, [question], async () => {
    await sleep(700);
    await close();
    await sleep(2_500);
    await listen(port, answers);
  }, limitMs, 1_500);
}

describe('the watch over a restart', () => {
  it('is content with "try again" and then the right rows', async () => {
    const watched = await watchReturn([TRY_AGAIN, TRY_AGAIN, RIGHT]);
    expect(watched.wrong, watched.seen.join('\n')).toEqual([]);
    expect(watched.rightAfterMs).toBeGreaterThan(0);
    expect(watched.seen.join('\n')).toContain('503 NOT_LOADED, try again');
  });

  it.each([['an empty answer', EMPTY, '0 rows instead of 1'], ['an error that does not say "try again"', NOT_FOUND, 'HTTP 404']] as const)(
    'notices %s, also a single one before the right rows',
    async (_name, answer, says) => {
      const watched = await watchReturn([TRY_AGAIN, answer, RIGHT]);
      expect(watched.wrong).toHaveLength(1);
      expect(watched.wrong[0]).toContain(says);
      expect(watched.rightAfterMs).not.toBeNull();
    },
  );

  it('lets an error pass while the node stops, and notices the same one once it is back', async () => {
    const stopping = [RIGHT, NOT_FOUND];
    expect((await watchReturn([TRY_AGAIN, RIGHT], 20_000, stopping)).wrong).toEqual([]);
    expect((await watchReturn([NOT_FOUND, RIGHT], 20_000, stopping)).wrong).toHaveLength(1);
  }, 45_000);

  it('says so when the right rows never come', async () => {
    const watched = await watchReturn([TRY_AGAIN], 7_000);
    expect(watched.rightAfterMs).toBeNull();
  });

  it('does not accept a node that never went away', async () => {
    const port = await listen(0, [RIGHT]);
    const node = { num: 9, apiPort: port, authToken: '' } as DevnetNode;
    const watched = await watchThrough(node, [question], async () => {}, 3_000, 1_000);
    expect(watched.wrong.join('\n')).toContain('never went away');
  });

  it('passes on why a restart failed', async () => {
    const port = await listen(0, [RIGHT]);
    const node = { num: 9, apiPort: port, authToken: '' } as DevnetNode;
    await expect(watchThrough(node, [question], async () => { throw new Error('no such script'); }, 3_000)).rejects.toThrow('no such script');
  });
});
