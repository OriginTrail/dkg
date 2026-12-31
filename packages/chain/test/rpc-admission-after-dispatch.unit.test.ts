// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { INVALID_SPAN_CONTEXT, trace } from '@opentelemetry/api';
import { Network, Transaction, Wallet, ZeroHash, type JsonRpcProvider } from 'ethers';
import { RpcRequestGovernor } from '../src/rpc-request-governor.js';
import {
  withRpcRequestContext, withRpcRequestTimeout, createRpcRequestProvider, type RpcRequestWindow,
} from '../src/rpc-request-transport.js';
import { startLoopbackRpc, type LoopbackRpc } from './loopback-rpc-harness.js';
import { RpcFailoverClient } from '../src/rpc-failover-client.js';
import {
  RPC_BROADCAST_ATTEMPT_TIMEOUT_MS, RPC_LOG_SCAN_TIMEOUT_MS, RPC_READ_STALL_TIMEOUT_MS,
  RPC_RECEIPT_ATTEMPT_TIMEOUT_MS, RPC_SECURITY_GATE_ATTEMPT_TIMEOUT_MS,
} from '../src/evm-adapter-constants.js';
import { _resetRpcFailoverStatsForTest, getRpcFailoverStats } from '../src/rpc-failover-log.js';
import { resetRpcRequestTimingForTests, snapshotRpcRequestTiming } from '../src/rpc-request-timing.js';
import { createRpcTimeoutError } from '../src/chain-rpc-transport-error.js';
import { ValidatedRpcEndpoint } from '../src/validated-rpc-endpoint.js';

describe('RPC admission after earlier dispatches in the same operation', () => {
  const servers: LoopbackRpc[] = [];
  const providers: JsonRpcProvider[] = [];
  beforeEach(() => {
    resetRpcRequestTimingForTests();
    _resetRpcFailoverStatsForTest();
  });
  afterEach(async () => {
    for (const provider of providers.splice(0)) provider.destroy();
    for (const server of servers.splice(0)) await server.close();
  });

  async function setup(hang: string[] = []) {
    const rpc = await startLoopbackRpc({ hang });
    servers.push(rpc);
    const governor = new RpcRequestGovernor({
      maxRequestsPerSecond: 0.1, foregroundReservePercent: 0,
      burstRequests: 1, maxQueueSize: 8, startupJitterMs: 0,
    });
    const provider = createRpcRequestProvider(rpc.url, {
      network: Network.from(31_337), admission: governor, maxRetries: 0,
      providerOptions: { batchMaxCount: 1 },
    });
    providers.push(provider);
    const send = (id: number, method = 'eth_blockNumber') => provider._send({
      id, method, params: [], jsonrpc: '2.0',
    });
    return { rpc, governor, provider, send };
  }

  it('reports local capacity when a completed first request consumed the token', async () => {
    const { rpc, governor, send } = await setup();
    await expect(withRpcRequestTimeout(250, 'two reads', async () => {
      await send(1);
      return send(2);
    })).rejects.toMatchObject({ code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' });
    expect(rpc.totalHits()).toBe(1);
    expect(governor.snapshot()).toMatchObject({ foregroundQueued: 0, cancelled: 1 });
    const timing = snapshotRpcRequestTiming().foreground;
    expect(timing.admissionWait.count).toBe(1);
    expect(timing.admissionDeadlineWait.count).toBe(1);
    expect(timing.admissionDeadlineWait.totalMs).toBeGreaterThan(100);
    expect(timing.admissionCancelledWait.count).toBe(0);
    expect(timing.endpointLatency.count).toBe(1);
  });

  it('reports the same local capacity when the token was consumed outside the window', async () => {
    const { rpc, governor, send } = await setup();
    await governor.acquire('foreground');
    await expect(withRpcRequestTimeout(250, 'queued read', () => send(1)))
      .rejects.toMatchObject({ code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' });
    expect(rpc.totalHits()).toBe(0);
    expect(governor.snapshot().foregroundQueued).toBe(0);
  });

  it('retains endpoint timeout when a dispatched request is still awaiting a response', async () => {
    const { rpc, send } = await setup(['eth_blockNumber']);
    await expect(withRpcRequestTimeout(250, 'hanging read', () => send(1)))
      .rejects.toMatchObject({ code: 'RPC_TIMEOUT' });
    expect(rpc.totalHits()).toBe(1);
    await expect.poll(() => rpc.aborted('eth_blockNumber')).toBe(1);
  });

  it('does not hide a live endpoint behind a concurrent queued request', async () => {
    const { rpc, governor, send } = await setup(['eth_blockNumber']);
    await expect(withRpcRequestTimeout(250, 'parallel reads', async () => {
      return Promise.all([send(1), send(2)]);
    })).rejects.toMatchObject({ code: 'RPC_TIMEOUT' });
    expect(rpc.totalHits()).toBe(1);
    expect(governor.snapshot().foregroundQueued).toBe(0);
  });

  it('keeps the enclosing deadline authoritative over a longer nested deadline', async () => {
    const { rpc, governor, send } = await setup();
    const started = performance.now();
    const ended: Record<string, RpcRequestWindow> = {};
    await expect(withRpcRequestTimeout(250, 'outer', async () => {
      await send(1);
      return withRpcRequestTimeout(10_000, 'inner', () => send(2), (window) => { ended.inner = window; });
    }, (window) => { ended.outer = window; })).rejects.toMatchObject({ code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' });
    expect(performance.now() - started).toBeLessThan(2_000);
    // Both saw the wait, but only the deadline that passed is reported as expired.
    await expect.poll(() => ended).toMatchObject({ inner: { expired: false }, outer: { expired: true } });
    expect(ended.inner!.localWaitMs).toBeGreaterThan(50);
    expect(ended.outer!.localWaitMs).toBeGreaterThan(50);
    expect(rpc.totalHits()).toBe(1);
    expect(governor.snapshot().foregroundQueued).toBe(0);
  });

  it('preserves caller cancellation rather than relabelling it as local pressure', async () => {
    const { rpc, governor, send } = await setup();
    const caller = new AbortController();
    // Even a caller-owned timeout is a caller cancellation, not our attempt deadline.
    const reason = createRpcTimeoutError('caller cancelled publication');
    const ended: RpcRequestWindow[] = [];
    const pending = withRpcRequestContext({ signal: caller.signal }, () =>
      withRpcRequestTimeout(10_000, 'operation', async () => {
        await send(1);
        return send(2);
      }, (window) => ended.push(window)),
    ).then(() => undefined, (error: unknown) => error);
    await expect.poll(() => governor.snapshot().foregroundQueued).toBe(1);
    caller.abort(reason);
    expect(await pending).toBe(reason);
    expect(ended).toMatchObject([{ expired: false }]);
    expect(rpc.totalHits()).toBe(1);
    expect(governor.snapshot().foregroundQueued).toBe(0);
    expect(snapshotRpcRequestTiming().foreground).toMatchObject({
      admissionCancelledWait: { count: 1 }, admissionDeadlineWait: { count: 0 },
      endpointLatency: { count: 1 },
    });
  });

  it('does not exhaust or de-prefer the primary after one successful read and one local wait', async () => {
    const { rpc, governor, provider } = await setup();
    const backup = await startLoopbackRpc();
    servers.push(backup);
    const backupProvider = createRpcRequestProvider(backup.url, {
      network: Network.from(31_337), admission: governor, maxRetries: 0,
    });
    providers.push(backupProvider);
    const client = new RpcFailoverClient(() => [
      { providerForRequest: async () => provider, rpcUrl: rpc.url },
      { providerForRequest: async () => backupProvider, rpcUrl: backup.url },
    ], () => 'evm:31337', { prepareForSigning: async () => { throw new Error('read must never sign'); } });
    await expect(client.read('sequential RPC reads', async (selected) => {
      await selected._send({ id: 1, method: 'eth_blockNumber', params: [], jsonrpc: '2.0' });
      return selected._send({ id: 2, method: 'eth_blockNumber', params: [], jsonrpc: '2.0' });
    }, { deadlineMs: Date.now() + 250 })).rejects.toMatchObject({
      code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL',
    });
    expect(rpc.totalHits()).toBe(1);
    expect(backup.totalHits()).toBe(0);
    expect(getRpcFailoverStats()).toEqual(expect.objectContaining({
      failovers: 0, exhaustions: 0, preferredEstablishments: 0, byEndpointHost: {},
    }));
    expect(governor.snapshot().foregroundQueued).toBe(0);
    // Draining a governor log window cannot erase process-cumulative failed waits.
    governor.drainWindow();
    expect(snapshotRpcRequestTiming().foreground.admissionDeadlineWait.count).toBe(1);
  });
});

/**
 * #2949: a request the local queue admits just before its attempt's deadline leaves the endpoint almost no time to
 * answer. Real governor, transport and failover client on fake time; only `fetch` is replaced.
 */
describe('A read attempt whose time went to the local admission queue', () => {
  const PRIMARY = 'https://primary.example/';
  const BACKUP = 'https://backup.example/';
  const THIRD = 'https://third.example/';
  const NO_BLAME = { failovers: 0, byErrorClass: {}, byEndpointHost: {}, preferredEstablishments: 0 };
  const blame = () => {
    const { failovers, byErrorClass, byEndpointHost, preferredEstablishments } = getRpcFailoverStats();
    return { failovers, byErrorClass, byEndpointHost, preferredEstablishments };
  };
  const blamedPrimary = (errorClass: string, preferredEstablishments: number) => ({
    failovers: 1, byErrorClass: { [errorClass]: 1 }, byEndpointHost: { 'primary.example': 1 }, preferredEstablishments,
  });
  const providers: JsonRpcProvider[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    _resetRpcFailoverStatsForTest();
  });
  afterEach(() => {
    for (const provider of providers.splice(0)) provider.destroy();
    trace.disable();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /**
   * Endpoints behind one governor whose permits are spent, so the first request waits exactly `localWaitMs`.
   * An endpoint in `silent` answers only for its chain id; one in `failing` answers HTTP 503; one in `mined` has the receipt.
   */
  async function setup(localWaitMs: number, urls = [PRIMARY, BACKUP]) {
    const permits = Math.ceil(localWaitMs / 10_000); // the slowest governor admits one request in ten seconds
    const governor = new RpcRequestGovernor({
      maxRequestsPerSecond: (1_000 * permits) / localWaitMs, foregroundReservePercent: 0,
      burstRequests: 1, maxQueueSize: 8, startupJitterMs: 0,
    });
    for (let spent = 0; spent < permits; spent += 1) void governor.acquire('foreground');
    const sent: string[] = [];
    const silent = new Set<string>();
    const failing = new Set<string>();
    const mined = new Set<string>();
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      sent.push(url);
      const { id, method, params } = JSON.parse(new TextDecoder().decode(init.body as ArrayBuffer)) as {
        id: number; method: string; params: string[];
      };
      if (method === 'eth_chainId') return Response.json({ jsonrpc: '2.0', id, result: '0x7a69' });
      if (silent.has(url)) {
        return new Promise<Response>((_resolve, reject) => {
          init.signal!.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
        });
      }
      if (failing.has(url)) return new Response('unavailable', { status: 503 });
      const result = method === 'eth_sendRawTransaction' ? Transaction.from(params[0]!).hash
        : method !== 'eth_getTransactionReceipt' ? '0x10'
          : mined.has(url) ? minedReceipt(params[0]!) : null;
      return Response.json({ jsonrpc: '2.0', id, result });
    });
    const pool = urls.map((rpcUrl) => {
      const provider = createRpcRequestProvider(rpcUrl, {
        network: Network.from(31_337), admission: governor, maxRetries: 0,
      });
      providers.push(provider);
      return { rpcUrl, provider, providerForRequest: async () => provider };
    });
    const client = new RpcFailoverClient(() => pool, () => 'evm:31337', {
      prepareForSigning: async () => { throw new Error('this path must never sign'); },
    });
    /** Settle `work` on fake time and list the endpoints it reached, in order. */
    const run = async <T>(work: Promise<T>) => {
      const from = sent.length;
      let outcome: { value?: T; error?: any } | undefined;
      void work.then((value) => { outcome = { value }; }, (error: unknown) => { outcome = { error }; });
      for (let elapsed = 0; outcome === undefined && elapsed < 90_000; elapsed += 10) await vi.advanceTimersByTimeAsync(10);
      return { ...outcome, sent: sent.slice(from) };
    };
    return { client, pool, silent, failing, mined, run };
  }
  const blockNumber = (provider: JsonRpcProvider) => provider.send('eth_blockNumber', []);
  const minedReceipt = (transactionHash: string) => ({
    transactionHash, transactionIndex: '0x0', blockHash: ZeroHash, blockNumber: '0x10', status: '0x1', type: '0x2',
    from: `0x${'11'.repeat(20)}`, to: `0x${'22'.repeat(20)}`, contractAddress: null, logs: [], logsBloom: `0x${'00'.repeat(256)}`,
    gasUsed: '0x5208', cumulativeGasUsed: '0x5208', effectiveGasPrice: '0x1',
  });

  it('fails over, but the next read still starts at the endpoint that had no fair time to answer', async () => {
    const { client, silent, run } = await setup(3_900);
    silent.add(PRIMARY);

    expect(await run(client.read('point read', blockNumber)))
      .toMatchObject({ value: '0x10', sent: [PRIMARY, BACKUP] });
    expect(blame()).toEqual(NO_BLAME);

    silent.clear();
    expect(await run(client.read('point read', blockNumber))).toMatchObject({ value: '0x10', sent: [PRIMARY] });
  });

  it.each([
    ['point read', 'pointRead', RPC_READ_STALL_TIMEOUT_MS],
    ['security gate read', 'securityGatePointRead', RPC_SECURITY_GATE_ATTEMPT_TIMEOUT_MS],
    ['wide log scan', 'wideLogScan', RPC_LOG_SCAN_TIMEOUT_MS],
  ] as const)('%s: a timeout counts once the endpoint had a quarter of the attempt', async (label, policy, attemptMs) => {
    const starved = await setup(attemptMs * 0.76);
    starved.silent.add(PRIMARY);
    expect(await starved.run(starved.client.read(label, blockNumber, { policy })))
      .toMatchObject({ value: '0x10', sent: [PRIMARY, BACKUP] });
    expect(blame()).toEqual(NO_BLAME);

    const fair = await setup(attemptMs * 0.74);
    fair.silent.add(PRIMARY);
    expect(await fair.run(fair.client.read(label, blockNumber, { policy })))
      .toMatchObject({ value: '0x10', sent: [PRIMARY, BACKUP] });
    expect(blame()).toEqual(blamedPrimary('TIMEOUT', 1));
    // The endpoint that did not answer in a fair time is no longer tried first.
    expect(await fair.run(fair.client.read(label, blockNumber, { policy }))).toMatchObject({ sent: [BACKUP] });
  });

  it('applies the same rule to a receipt lookup', async () => {
    const starved = await setup(RPC_RECEIPT_ATTEMPT_TIMEOUT_MS * 0.76);
    starved.silent.add(PRIMARY);
    expect(await starved.run(starved.client.getReceipt('0xhash'))).toMatchObject({ value: null, sent: [PRIMARY, BACKUP] });
    expect(blame()).toEqual(NO_BLAME);

    const fair = await setup(RPC_RECEIPT_ATTEMPT_TIMEOUT_MS * 0.74);
    fair.silent.add(PRIMARY);
    expect(await fair.run(fair.client.getReceipt('0xhash'))).toMatchObject({ value: null, sent: [PRIMARY, BACKUP] });
    expect(blame()).toEqual(blamedPrimary('TIMEOUT', 0));
  });

  it('follows the backup that returned the receipt, without counting a failover', async () => {
    const { client, silent, mined, run } = await setup(3_900);
    silent.add(PRIMARY);
    mined.add(BACKUP);
    const { value: receipt, sent } = await run(client.getReceipt(ZeroHash));
    expect(sent).toEqual([PRIMARY, BACKUP]);
    expect(receipt).toMatchObject({ hash: ZeroHash, status: 1 });
    expect(blame()).toEqual({ ...NO_BLAME, preferredEstablishments: 1 });

    silent.clear();
    expect(await run(client.read('read after the write', blockNumber))).toMatchObject({ value: '0x10', sent: [BACKUP] });
  });

  it('follows the primary that returned the receipt of a transaction the backup had accepted', async () => {
    const { client, silent, failing, mined, run } = await setup(3_900);
    const sender = new Wallet(`0x${'01'.repeat(32)}`);
    const signed = await sender.signTransaction({ to: sender.address, nonce: 0, gasLimit: 21_000, gasPrice: 1, chainId: 31_337 });
    const txHash = Transaction.from(signed).hash!;
    failing.add(PRIMARY);
    expect(await run(client.broadcast(signed, txHash, 'approve'))).toEqual({ sent: [PRIMARY, BACKUP] });
    failing.clear();
    expect(await run(client.pendingNonce(sender.address, 'nonce'))).toMatchObject({ value: 16, sent: [BACKUP] });
    const before = blame();

    silent.add(BACKUP);
    mined.add(PRIMARY);
    expect(await run(client.getReceipt(txHash))).toMatchObject({ value: { hash: txHash }, sent: [BACKUP, PRIMARY] });
    expect(blame()).toEqual(before);

    silent.clear();
    expect(await run(client.read('allowance', blockNumber))).toMatchObject({ sent: [PRIMARY] });
    expect(await run(client.pendingNonce(sender.address, 'nonce'))).toMatchObject({ value: 16, sent: [PRIMARY] });
  });

  it('keeps a preferred backup that only the local queue held up', async () => {
    const { client, silent, failing, run } = await setup(3_900);
    failing.add(PRIMARY);
    await run(client.read('point read', blockNumber)); // the primary fails for real, so the backup is preferred
    const established = blame();
    failing.clear();
    silent.add(BACKUP);

    expect(await run(client.read('point read', blockNumber))).toMatchObject({ value: '0x10', sent: [BACKUP, PRIMARY] });
    expect(blame()).toEqual(established);

    silent.clear();
    expect(await run(client.read('point read', blockNumber))).toMatchObject({ value: '0x10', sent: [BACKUP] });
  });

  it('measures the wait against an attempt that the operation deadline shortened', async () => {
    const { client, silent, failing, run } = await setup(900);
    failing.add(PRIMARY);
    await run(client.read('point read', blockNumber)); // the backup is preferred
    const established = blame();
    failing.clear();
    silent.add(BACKUP);

    // The backup gets the request after 0.9s of an attempt that ends after one second, not after four.
    const { error, sent } = await run(client.read('point read', blockNumber, { deadlineMs: Date.now() + 1_000 }));
    expect(sent).toEqual([BACKUP]);
    expect(error).toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED', cause: { code: 'RPC_TIMEOUT' } });
    expect(blame()).toEqual(established);

    silent.clear();
    expect(await run(client.read('point read', blockNumber))).toMatchObject({ value: '0x10', sent: [BACKUP] });
  });

  it('does not excuse the next endpoint when that one fails before its attempt starts', async () => {
    const { client, silent, run } = await setup(RPC_RECEIPT_ATTEMPT_TIMEOUT_MS * 0.76, [PRIMARY, BACKUP, THIRD]);
    silent.add(PRIMARY);
    const span = trace.wrapSpanContext(INVALID_SPAN_CONTEXT);
    let attempts = 0;
    span.addEvent = () => {
      attempts += 1;
      if (attempts === 2) throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
      return span;
    };
    trace.setGlobalTracerProvider({
      getTracer: () => ({
        startSpan: () => span,
        startActiveSpan: (_name: string, _options: unknown, work: (active: typeof span) => unknown) => work(span),
      }) as any,
    });

    expect(await run(client.getReceipt('0xhash'))).toMatchObject({ value: null, sent: [PRIMARY, THIRD] });
    expect(blame()).toMatchObject({ failovers: 1, byEndpointHost: { 'backup.example': 1 } });
  });

  it('counts a local wait during the chain id validation that shares the attempt', async () => {
    const { client, pool, silent, run } = await setup(1_950);
    // The validation waits 1.95s and is answered, then the read itself waits until 3.9s of the 4s attempt.
    const validated = new ValidatedRpcEndpoint(pool[0]!.provider, PRIMARY, 31_337n);
    pool[0]!.providerForRequest = () => validated.providerForRequest();
    silent.add(PRIMARY);
    expect(await run(client.read('point read', blockNumber)))
      .toMatchObject({ value: '0x10', sent: [PRIMARY, PRIMARY, BACKUP] });
    expect(blame()).toEqual(NO_BLAME);
  });

  it('does not count time in which the endpoint already had a request, although another one was queued', async () => {
    const { client, silent, run } = await setup(2_100);
    silent.add(PRIMARY);
    // The primary has the first request from 2.1s to 4s; the second is still queued when the attempt ends.
    const parallel = (provider: JsonRpcProvider) => Promise.all([blockNumber(provider), blockNumber(provider)]);
    expect(await run(client.read('parallel reads', parallel))).toMatchObject({ sent: [PRIMARY, BACKUP, BACKUP] });
    expect(blame()).toEqual(blamedPrimary('TIMEOUT', 1));
  });

  it('still blames an endpoint that answers with an error after a long local wait', async () => {
    const { client, failing, run } = await setup(3_900);
    failing.add(PRIMARY);
    expect(await run(client.read('point read', blockNumber))).toMatchObject({ value: '0x10', sent: [PRIMARY, BACKUP] });
    expect(blame()).toEqual(blamedPrimary('SERVER_5XX', 1));
  });

  it('still blames an endpoint that let its own response deadline pass after a long local wait', async () => {
    const { client, silent, run } = await setup(RPC_LOG_SCAN_TIMEOUT_MS * 0.8);
    silent.add(PRIMARY);
    const scan = (provider: JsonRpcProvider) =>
      withRpcRequestContext({ responseStallPolicy: { timeoutMs: 5_000 } }, () => blockNumber(provider));
    expect(await run(client.read('log scan', scan, { policy: 'wideLogScan' }))).toMatchObject({ sent: [PRIMARY, BACKUP] });
    expect(blame()).toEqual(blamedPrimary('TIMEOUT', 1));
  });

  it('gives the caller the same timeout error when no endpoint answers', async () => {
    const { client, silent, run } = await setup(3_900);
    silent.add(PRIMARY).add(BACKUP);
    const { error, sent } = await run(client.read('point read', blockNumber));
    expect(sent).toEqual([PRIMARY, BACKUP]);
    expect(error).toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED', cause: { code: 'RPC_TIMEOUT' } });
    expect(error.message).toContain('timed out after');
    expect(getRpcFailoverStats().exhaustions).toBe(1);
    expect(blame()).toEqual(NO_BLAME);
  });

  it('leaves a broadcast as it was: the attempt counts and may have been accepted', async () => {
    const { client, silent, run } = await setup(RPC_BROADCAST_ATTEMPT_TIMEOUT_MS * 0.9);
    silent.add(PRIMARY).add(BACKUP);
    const { error, sent } = await run(client.broadcast('0xsigned', '0xhash', 'publish'));
    expect(sent).toEqual([PRIMARY, BACKUP]);
    expect(error).toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED', txHash: '0xhash', mayHaveBeenAccepted: true });
    expect(blame()).toEqual(blamedPrimary('TIMEOUT', 0));
  });
});
