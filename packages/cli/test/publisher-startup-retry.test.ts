import { getEventListeners } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RpcEndpointsExhaustedError,
  RpcRequestGovernorQueueFullError,
  createRpcTimeoutError,
} from '@origintrail-official/dkg-chain';
import { generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { createTripleStore } from '@origintrail-official/dkg-storage';
import type { DkgConfig } from '../src/config.js';
import {
  createInitialPublisherState,
  startPublisherRuntimeWithOutcome,
  type PublisherRuntime,
  type PublisherStartupOutcome,
  type PublisherState,
} from '../src/publisher-runner.js';
import { PublisherStartupAdmission, PublisherWalletBootstrapStalledError } from '../src/publisher-startup-admission.js';
import { addPublisherWallet } from '../src/publisher-wallets.js';
import {
  PUBLISHER_STARTUP_RETRY_INITIAL_DELAY_MS,
  PUBLISHER_STARTUP_RETRY_MAX_DELAY_MS,
  isTransientPublisherStartupFailure,
  publisherStartupRetryDelayMs,
  runPublisherStartupWithRetry,
} from '../src/daemon/publisher-startup-retry.js';

// The exact availability values the status and async-ingress routes serve.
const STARTING = { available: false, reason: 'publisher_starting', retryable: true, operatorActionRequired: false } as const;
const STARTUP_FAILED = {
  available: false, reason: 'publisher_startup_failed', retryable: false, operatorActionRequired: true,
} as const;
const ENABLED_CONFIG = { publisher: { enabled: true } } as DkgConfig;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

/** One real macrotask: every microtask queued so far has run. Timers stay faked. */
const macrotask = () => new Promise<void>((resolve) => { setImmediate(resolve); });

function failed(error: unknown): PublisherStartupOutcome {
  return { runtime: null, availability: { ...STARTUP_FAILED }, error };
}

function started() {
  const stop = vi.fn(async () => {});
  const runtime = { stop, walletIds: ['0x0000000000000000000000000000000000000001'] } as unknown as PublisherRuntime;
  const outcome: PublisherStartupOutcome = { runtime, availability: { available: true } };
  return { outcome, stop };
}

const chainUnavailable = () => new RpcEndpointsExhaustedError(
  'IdentityStorage.getIdentityId read failed on all configured RPC endpoints (rpc-1.example, rpc-2.example): fetch failed',
  { rpcUrls: ['https://rpc-1.example', 'https://rpc-2.example'] },
);

function harness(start: () => Promise<PublisherStartupOutcome>) {
  const controller = new AbortController();
  let state: PublisherState = createInitialPublisherState(ENABLED_CONFIG);
  const log = vi.fn<(message: string) => void>();
  const setState = vi.fn((outcome: PublisherStartupOutcome) => { state = outcome; });
  let settled = false;
  const run = runPublisherStartupWithRetry({ start, setState, signal: controller.signal, log })
    .finally(() => { settled = true; });
  return {
    controller, log, setState, run,
    state: () => state,
    settled: () => settled,
    shutdown: () => controller.abort(new Error('Daemon is shutting down')),
  };
}

describe('isTransientPublisherStartupFailure', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('retries the stall the wallet bootstrap itself reports', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const admission = new PublisherStartupAdmission();
    const stalled = admission.readIdentity(() => new Promise<bigint>(() => {})).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(60_000);
    const error = await stalled;
    admission.dispose();
    expect(error).toBeInstanceOf(PublisherWalletBootstrapStalledError);
    expect(error).toMatchObject({ message: 'Publisher wallet bootstrap made no RPC progress for 60000ms' });
    expect(isTransientPublisherStartupFailure(error)).toBe(true);
  });

  it.each([
    ['every RPC endpoint failed a read', chainUnavailable()],
    ['chain initialisation exhausted its endpoints', new RpcEndpointsExhaustedError(
      'chain initialisation failed on all configured RPC endpoints (rpc-1.example): could not detect network',
    )],
    ['a bounded RPC request timed out', createRpcTimeoutError('IdentityStorage.getIdentityId exceeded its operation deadline')],
    ['the local RPC queue had no capacity', new RpcRequestGovernorQueueFullError(1)],
    ['wallet bootstrap made no RPC progress', new PublisherWalletBootstrapStalledError(
      'Publisher wallet bootstrap made no RPC progress for 60000ms',
    )],
    ['a raw refused connection', Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })],
    ['a rate-limited provider', Object.assign(new Error('too many requests'), { status: 429 })],
  ])('retries when %s', (_label, error) => {
    expect(isTransientPublisherStartupFailure(error)).toBe(true);
  });

  it.each([
    ['a contract revert', Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION' })],
    ['an invalid wallet key', Object.assign(new Error('invalid private key'), { code: 'INVALID_ARGUMENT' })],
    ['a wallet file error', new Error('Publisher wallets file is not valid JSON')],
    ['a recovery invariant', new Error(
      'AsyncLiftRunner requires included-job recovery support when included jobs remain after startup recovery',
    )],
    ['a value that is not an error', undefined],
    ['an error whose fields throw', { get code(): string { throw new Error('unreadable'); } }],
  ])('does not retry %s', (_label, error) => {
    expect(isTransientPublisherStartupFailure(error)).toBe(false);
  });
});

describe('publisherStartupRetryDelayMs', () => {
  it('starts at 15 s, doubles per failure and caps at 5 min', () => {
    expect(PUBLISHER_STARTUP_RETRY_INITIAL_DELAY_MS).toBe(15_000);
    expect(PUBLISHER_STARTUP_RETRY_MAX_DELAY_MS).toBe(300_000);
    expect([1, 2, 3, 4, 5, 6, 7, 100, 5_000].map((failures) => publisherStartupRetryDelayMs(failures)))
      .toEqual([15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000, 300_000]);
    expect(publisherStartupRetryDelayMs(0)).toBe(15_000);
    expect(publisherStartupRetryDelayMs(3, 1_000, 3_000)).toBe(3_000);
  });
});

describe('runPublisherStartupWithRetry', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('keeps publisher_starting while a chain-unavailable failure waits, then publishes the started runtime', async () => {
    const late = started();
    const start = vi.fn<() => Promise<PublisherStartupOutcome>>()
      .mockResolvedValueOnce(failed(chainUnavailable()))
      .mockResolvedValueOnce(late.outcome);
    const h = harness(start);
    await macrotask();
    expect(start).toHaveBeenCalledTimes(1);
    expect(h.setState).not.toHaveBeenCalled();
    expect(h.state()).toEqual({ runtime: null, availability: STARTING });
    expect(h.log.mock.calls).toEqual([[
      'Async publisher startup attempt 1 failed: IdentityStorage.getIdentityId read failed on all configured RPC '
        + 'endpoints (rpc-1.example, rpc-2.example): fetch failed; retrying in 15s',
    ]]);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(PUBLISHER_STARTUP_RETRY_INITIAL_DELAY_MS - 1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(h.state().availability).toEqual(STARTING);
    await vi.advanceTimersByTimeAsync(1);
    await macrotask();
    expect(start).toHaveBeenCalledTimes(2);
    expect(h.settled()).toBe(true);
    expect(h.setState).toHaveBeenCalledExactlyOnceWith(late.outcome);
    expect(h.state()).toBe(late.outcome);
    expect(h.state().availability).toEqual({ available: true });
    expect(h.log).toHaveBeenCalledTimes(1);
    expect(late.stop).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('doubles the wait after each failure, holds it at the 5 min cap and keeps retrying', async () => {
    const start = vi.fn(async () => failed(chainUnavailable()));
    const h = harness(start);
    await macrotask();
    const waits = [15_000, 30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000];
    for (const [index, waitMs] of waits.entries()) {
      expect(start).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(waitMs - 1);
      expect(start).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      await macrotask();
    }
    expect(start).toHaveBeenCalledTimes(waits.length + 1);
    expect(h.log.mock.calls.map(([line]) => /^Async publisher startup attempt (\d+) failed: .+; retrying in (\d+)s$/.exec(line)?.slice(1)))
      .toEqual([...waits, 300_000].map((waitMs, index) => [String(index + 1), String(waitMs / 1000)]));
    expect(h.setState).not.toHaveBeenCalled();
    expect(h.state().availability).toEqual(STARTING);
    // Nine waits left one abort listener and one timer, the current wait's.
    expect(getEventListeners(h.controller.signal, 'abort')).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(1);

    h.shutdown();
    await macrotask();
    expect(h.settled()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(h.controller.signal, 'abort')).toHaveLength(0);
  });

  it('ends a pending wait at once on shutdown and starts no further attempt', async () => {
    const start = vi.fn(async () => failed(chainUnavailable()));
    const h = harness(start);
    await macrotask();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(start).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1);

    h.shutdown();
    // No timer is advanced: the promise shutdown awaits settles on the abort itself.
    await macrotask();
    expect(h.settled()).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(PUBLISHER_STARTUP_RETRY_MAX_DELAY_MS * 4);
    expect(start).toHaveBeenCalledTimes(1);
    expect(h.setState).not.toHaveBeenCalled();
    expect(h.state().availability).toEqual(STARTING);
    expect(h.log).toHaveBeenCalledTimes(1);
  });

  it('stops a runtime that finished starting after shutdown and never publishes it', async () => {
    const late = started();
    const retried = deferred<PublisherStartupOutcome>();
    const start = vi.fn<() => Promise<PublisherStartupOutcome>>()
      .mockResolvedValueOnce(failed(chainUnavailable()))
      .mockReturnValueOnce(retried.promise);
    const h = harness(start);
    await macrotask();
    await vi.advanceTimersByTimeAsync(PUBLISHER_STARTUP_RETRY_INITIAL_DELAY_MS);
    await macrotask();
    expect(start).toHaveBeenCalledTimes(2);

    h.shutdown();
    await macrotask();
    // Shutdown waits for the attempt it cannot cancel from here.
    expect(h.settled()).toBe(false);
    retried.resolve(late.outcome);
    await macrotask();
    expect(h.settled()).toBe(true);
    expect(late.stop).toHaveBeenCalledTimes(1);
    expect(h.setState).not.toHaveBeenCalled();
    expect(h.state().availability).toEqual(STARTING);
    await vi.advanceTimersByTimeAsync(PUBLISHER_STARTUP_RETRY_MAX_DELAY_MS * 4);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('neither logs nor retries a failure that ends an attempt shutdown already aborted', async () => {
    const attempt = deferred<PublisherStartupOutcome>();
    const start = vi.fn(() => attempt.promise);
    const h = harness(start);
    h.shutdown();
    attempt.resolve(failed(new Error('Daemon is shutting down')));
    await macrotask();
    expect(h.settled()).toBe(true);
    expect(h.log).not.toHaveBeenCalled();
    expect(h.setState).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('waits for nothing when shutdown begins while the retry line is logged', async () => {
    const start = vi.fn(async () => failed(chainUnavailable()));
    const controller = new AbortController();
    const log = vi.fn(() => { controller.abort(new Error('Daemon is shutting down')); });
    await runPublisherStartupWithRetry({ start, setState: vi.fn(), signal: controller.signal, log });
    expect(log).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('starts nothing when shutdown came first', async () => {
    const start = vi.fn(async () => started().outcome);
    const controller = new AbortController();
    controller.abort(new Error('Daemon is shutting down'));
    await runPublisherStartupWithRetry({ start, setState: vi.fn(), signal: controller.signal, log: vi.fn() });
    expect(start).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('runs one attempt at a time, even when an attempt outlasts the backoff', async () => {
    const late = started();
    const attempts: ReturnType<typeof deferred<PublisherStartupOutcome>>[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const start = vi.fn(() => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const attempt = deferred<PublisherStartupOutcome>();
      attempts.push(attempt);
      return attempt.promise.finally(() => { inFlight -= 1; });
    });
    const h = harness(start);
    await vi.advanceTimersByTimeAsync(PUBLISHER_STARTUP_RETRY_MAX_DELAY_MS * 2);
    expect(start).toHaveBeenCalledTimes(1);
    attempts[0].resolve(failed(chainUnavailable()));
    await macrotask();
    await vi.advanceTimersByTimeAsync(PUBLISHER_STARTUP_RETRY_INITIAL_DELAY_MS);
    await macrotask();
    expect(start).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(PUBLISHER_STARTUP_RETRY_MAX_DELAY_MS * 2);
    expect(start).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    attempts[1].resolve(late.outcome);
    await macrotask();
    expect(h.settled()).toBe(true);
    expect(h.state()).toBe(late.outcome);
    expect(maxInFlight).toBe(1);
  });

  it('keeps a permanent failure as publisher_startup_failed with the existing log line and no retry', async () => {
    const error = new Error('Publisher wallets file is not valid JSON');
    const start = vi.fn(async () => failed(error));
    const h = harness(start);
    await macrotask();
    expect(h.settled()).toBe(true);
    expect(h.state()).toEqual({ runtime: null, availability: STARTUP_FAILED, error });
    expect(h.log.mock.calls).toEqual([['Async publisher startup failed: Publisher wallets file is not valid JSON']]);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(PUBLISHER_STARTUP_RETRY_MAX_DELAY_MS * 4);
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('ends the retries with publisher_startup_failed when a later attempt fails permanently', async () => {
    const permanent = Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION' });
    const start = vi.fn<() => Promise<PublisherStartupOutcome>>()
      .mockResolvedValueOnce(failed(chainUnavailable()))
      .mockResolvedValueOnce(failed(permanent));
    const h = harness(start);
    await macrotask();
    await vi.advanceTimersByTimeAsync(PUBLISHER_STARTUP_RETRY_INITIAL_DELAY_MS);
    await macrotask();
    expect(start).toHaveBeenCalledTimes(2);
    expect(h.settled()).toBe(true);
    expect(h.state()).toEqual({ runtime: null, availability: STARTUP_FAILED, error: permanent });
    expect(h.log.mock.calls.map(([line]) => line)).toEqual([
      expect.stringMatching(/^Async publisher startup attempt 1 failed: .+; retrying in 15s$/),
      'Async publisher startup failed: execution reverted',
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['no publisher wallets', { available: false, reason: 'no_publisher_wallets', retryable: false, operatorActionRequired: true }],
    ['a disabled publisher', { available: false, reason: 'publisher_disabled', retryable: false, operatorActionRequired: true }],
  ])('publishes %s as before, without a log line or a retry', async (_label, availability) => {
    const outcome = { runtime: null, availability } as PublisherStartupOutcome;
    const start = vi.fn(async () => outcome);
    const h = harness(start);
    await macrotask();
    expect(h.settled()).toBe(true);
    expect(h.state()).toBe(outcome);
    expect(h.log).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('describes a failure that carries no message by its string form', async () => {
    const start = vi.fn<() => Promise<PublisherStartupOutcome>>()
      .mockResolvedValueOnce(failed({ code: 'RPC_TIMEOUT' }))
      .mockResolvedValueOnce(failed('wallet store unavailable'));
    const h = harness(start);
    await macrotask();
    await vi.advanceTimersByTimeAsync(PUBLISHER_STARTUP_RETRY_INITIAL_DELAY_MS);
    await macrotask();
    expect(h.log.mock.calls).toEqual([
      ['Async publisher startup attempt 1 failed: [object Object]; retrying in 15s'],
      ['Async publisher startup failed: wallet store unavailable'],
    ]);
  });
});

describe('a real publisher startup against unreachable chain endpoints', () => {
  let dataDir: string | undefined;
  let closeStore: (() => Promise<void>) | undefined;

  afterEach(async () => {
    vi.unstubAllEnvs();
    await closeStore?.();
    closeStore = undefined;
    if (dataDir) await rm(dataDir, { recursive: true, force: true });
    dataDir = undefined;
  });

  // The incident's shape: with several endpoints the message names every one; with one it is the raw failure.
  it.each([
    ['two endpoints', ['http://127.0.0.1:1', 'http://127.0.0.1:2'], /read failed on all configured RPC endpoints \(127\.0\.0\.1:1, 127\.0\.0\.1:2\): /],
    ['one endpoint', ['http://127.0.0.1:1'], /fetch failed/],
  ])('with %s, fails with endpoint exhaustion, keeps publisher_starting and schedules a retry', async (_label, rpcUrls, message) => {
    vi.stubEnv('DKG_PUBLISHER_START_PAUSED', '');
    dataDir = await mkdtemp(join(tmpdir(), 'dkg-publisher-startup-retry-'));
    const store = await createTripleStore({ backend: 'oxigraph' });
    closeStore = () => store.close();
    await addPublisherWallet(dataDir, ethers.Wallet.createRandom().privateKey);
    const controller = new AbortController();
    const config = {
      name: 'publisher-startup-retry-test',
      apiPort: 0,
      listenPort: 0,
      nodeRole: 'edge',
      publisher: { enabled: true, pollIntervalMs: 600_000 },
    } as DkgConfig;
    const attemptLog = vi.fn<(message: string) => void>();
    const retryScheduled = deferred<string>();
    let state: PublisherState = createInitialPublisherState(config);
    const outcomes: PublisherStartupOutcome[] = [];
    const run = runPublisherStartupWithRetry({
      signal: controller.signal,
      setState: (outcome) => { state = outcome; },
      log: (line) => { if (line.includes('retrying in')) retryScheduled.resolve(line); },
      start: async () => {
        const outcome = await startPublisherRuntimeWithOutcome({
          dataDir: dataDir!,
          config,
          store,
          keypair: await generateEd25519Keypair(),
          // Nothing listens on these ports: every endpoint refuses the connection.
          chainBase: {
            rpcUrl: rpcUrls[0],
            rpcUrls,
            hubAddress: '0x1111111111111111111111111111111111111111',
            chainId: 'evm:31337',
          },
          startupSignal: controller.signal,
          log: attemptLog,
        });
        outcomes.push(outcome);
        return outcome;
      },
    });

    // A startup that settles without scheduling a retry ends the race instead of timing out.
    const line = await Promise.race([retryScheduled.promise, run.then(() => 'settled without a retry')]);
    expect(outcomes).toHaveLength(1);
    const [outcome] = outcomes;
    expect(outcome.availability).toEqual(STARTUP_FAILED);
    const error = 'error' in outcome ? outcome.error : undefined;
    expect(error).toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
    expect((error as Error).message).toMatch(message);
    expect(line).toBe(`Async publisher startup attempt 1 failed: ${(error as Error).message}; retrying in 15s`);
    expect(state).toEqual({ runtime: null, availability: STARTING });
    expect(attemptLog).not.toHaveBeenCalledWith(expect.stringContaining('Async publisher runner started'));

    controller.abort(new Error('Daemon is shutting down'));
    await run;
    expect(outcomes).toHaveLength(1);
    expect(state).toEqual({ runtime: null, availability: STARTING });
  }, 60_000);
});
