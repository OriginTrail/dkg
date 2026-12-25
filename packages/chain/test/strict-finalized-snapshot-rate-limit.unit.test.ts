import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import type { ChainIdV1, EvmAddressV1 } from '@origintrail-official/dkg-core';

const endpoint = vi.hoisted(() => ({ answer: (_method: string): Promise<Response> => Promise.reject(new Error('unset')) }));
// The endpoint is a function on the fake clock; nothing leaves the test.
vi.mock('../src/rpc-http1-dispatcher.js', () => ({
  chainRpcFetch: async (_url: string, init: { body: string; signal: AbortSignal }) => {
    const { id, method } = JSON.parse(init.body) as { id: number; method: string };
    const response = await Promise.race([endpoint.answer(method), new Promise<never>((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason as Error), { once: true });
    })]);
    return response.ok
      ? new Response(JSON.stringify({ jsonrpc: '2.0', id, result: await response.json() }))
      : response;
  },
}));

import { createStrictCurrentFinalizedEvmSnapshotScopeV1 } from '../src/index.js';
import { finalizedChainReadRegistryDepth, resetFinalizedChainReadRegistryForTests } from '../src/finalized-chain-read-admission.js';

const CHAIN_ID = '20430' as ChainIdV1;
const LATENCY_MS = 40;
const CALL = Object.freeze({ to: `0x${'11'.repeat(20)}` as EvmAddressV1, data: '0x11111111', maxReturnBytes: 32 });
const RESULTS: Record<string, unknown> = {
  eth_chainId: '0x4fce', eth_getCode: '0x6000', eth_call: `0x${'00'.repeat(31)}01`,
  eth_getBlockByNumber: { number: '0x7b', hash: `0x${'22'.repeat(32)}` },
};

beforeEach(() => {
  resetFinalizedChainReadRegistryForTests();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
});
afterEach(() => { vi.useRealTimers(); });

/** Answers after 40 ms, and refuses whatever comes above `perSecond` requests in one second. */
function limitedTo(perSecond: number) {
  let second = -1;
  let used = 0;
  endpoint.answer = async (method) => {
    const now = Math.floor(performance.now() / 1_000);
    if (now !== second) { second = now; used = 0; }
    used += 1;
    const refused = used > perSecond;
    await new Promise((resolve) => setTimeout(resolve, LATENCY_MS));
    return refused ? new Response('{}', { status: 429 }) : new Response(JSON.stringify(RESULTS[method]));
  };
}

/** Reads as the asset scan does: the ids four at a time, then four values per asset. */
async function readAssets(assets: number) {
  const startedAt = performance.now();
  const scope = createStrictCurrentFinalizedEvmSnapshotScopeV1({
    owner: 'rfc64', chainId: CHAIN_ID, endpoints: ['https://endpoint.example'],
  });
  let end = 'completed';
  let done = false;
  const reading = scope({ chainId: CHAIN_ID, signal: new AbortController().signal }, async (session) => {
    for (let read = 0; read < assets / 4 + assets; read += 1) await session.read([CALL, CALL, CALL, CALL]);
  }).catch((cause: { code: string; message: string }) => { end = `${cause.code}: ${cause.message}`; })
    .finally(() => { done = true; });
  while (!done) await vi.advanceTimersByTimeAsync(10);
  await reading;
  return { end, ms: performance.now() - startedAt };
}

describe('a pinned read on an endpoint with a request limit', () => {
  it('reads a graph of 100 assets at 25 requests a second', async () => {
    limitedTo(25);
    const { end, ms } = await readAssets(100);
    expect(end).toBe('completed');
    expect(ms).toBeGreaterThan(15_000);
    expect(ms).toBeLessThan(25_000);
  });

  it('ends 25 seconds after its start for a graph that is too large, and frees the chain slot', async () => {
    limitedTo(25);
    const { end, ms } = await readAssets(400);
    expect(end).toBe('rpc-timeout: Current-finalized snapshot on a rate-limited endpoint exceeded 25000ms');
    expect(ms).toBeGreaterThanOrEqual(24_990);
    expect(ms).toBeLessThanOrEqual(25_010);
    expect(finalizedChainReadRegistryDepth(CHAIN_ID)).toBe(0);
  });

  it('leaves a read that was never refused its 60 seconds', async () => {
    limitedTo(Number.POSITIVE_INFINITY);
    const { end, ms } = await readAssets(700);
    expect(end).toBe('completed');
    expect(ms).toBeGreaterThan(25_000);
  });
});
