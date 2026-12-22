import { classifyRpcRetryDisposition } from '../src/evm-adapter-rpc.js';
import { isRpcRequestGovernorQueueFullError } from '../src/rpc-request-governor.js';
import { ValidatedRpcEndpoint } from '../src/validated-rpc-endpoint.js';
import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import {
  CONTEXT_GRAPH_NAME_HASH_ENUMERATION_CONCURRENCY,
  CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS,
  CONTEXT_GRAPH_NAME_HASH_GOVERNED_READ_TIMEOUT_MS,
} from '../src/evm-context-graph-name-hash-fence.js';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import {
  DEFAULT_RPC_REQUEST_GOVERNOR_POLICY,
  RpcRequestGovernor,
} from '../src/rpc-request-governor.js';
import { startLoopbackRpc } from './loopback-rpc-harness.js';
import { createRpcRequestProvider, activeRpcRequestAbortSignal, withRpcRequestContext } from '../src/rpc-request-transport.js';
import {
  callsForMethod,
  deferred,
  fixture,
  historicalFixture,
  minimalConfig,
  NAME_HASH,
  OTHER_HASH,
  providerHighWaterSnapshot,
  providerQuorumFixture,
  resolverInternals,
} from './context-graph-name-hash-reverse-resolution.fixtures.js';

describe('current-slot Context Graph name-hash reverse resolution', () => {
  it('keeps cold current-slot enumeration below the expensive large-registry range', () => {
    expect(CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS).toBeLessThanOrEqual(64n);
  });

  it('lets one governed name-hash read survive the default startup jitter', () => {
    expect(CONTEXT_GRAPH_NAME_HASH_GOVERNED_READ_TIMEOUT_MS)
      .toBeGreaterThan(DEFAULT_RPC_REQUEST_GOVERNOR_POLICY.startupJitterMs);
  });

  it('enumerates every current slot and returns the one exact match', async () => {
    const {
      adapter,
      fence,
      readContractWithOptions,
      resolveContractDeployBlock,
      queryEventLogsPage,
    } = fixture([
      null,
      OTHER_HASH,
      NAME_HASH,
      null,
      OTHER_HASH,
    ]);
    const slotReader = vi.spyOn(fence, 'readCurrentNameHash');

    await expect(adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBe(3n);

    expect(callsForMethod(readContractWithOptions, 'getLatestContextGraphId')).toHaveLength(2);
    const slotCalls = callsForMethod(readContractWithOptions, 'getNameHash');
    expect(slotCalls).toHaveLength(6);
    expect(slotCalls.map((call) => BigInt(call[3][0])).sort()).toEqual([
      1n, 2n, 3n, 3n, 4n, 5n,
    ]);
    expect(slotReader.mock.calls.filter((call) => call[1] === slotReader.mock.calls[0]![1])).toHaveLength(5);
    expect(slotReader.mock.calls.filter((call) => call[1] !== slotReader.mock.calls[0]![1])).toHaveLength(1);
    expect(resolveContractDeployBlock).not.toHaveBeenCalled();
    expect(queryEventLogsPage).not.toHaveBeenCalled();
  });

  it('passes the exact high-water snapshot explicitly into every range read', async () => {
    const { adapter, fence } = fixture([null, NAME_HASH]);
    const enumerationHighWaters = new Map([[{} as any, 2n]]);
    const verificationHighWaters = new Map([[{} as any, 2n]]);
    const enumerationSnapshot = {
      latestId: 2n,
      providerHighWaters: enumerationHighWaters,
      unavailableProviderCount: 0,
    };
    const verificationSnapshot = {
      latestId: 2n,
      providerHighWaters: verificationHighWaters,
      unavailableProviderCount: 0,
    };
    vi.spyOn(fence, 'loadProviderHighWaters')
      .mockResolvedValueOnce(enumerationSnapshot)
      .mockResolvedValueOnce(verificationSnapshot);
    const slotReader = vi.spyOn(fence, 'readCurrentNameHash').mockImplementation(
      async (id) => id === 2n ? NAME_HASH : null,
    );

    await expect(adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBe(2n);

    const rangeReads = slotReader.mock.calls.filter(
      (call) => call[1] === enumerationSnapshot,
    );
    expect(rangeReads).toHaveLength(2);
    expect(rangeReads.every((call) => call[1] === enumerationSnapshot)).toBe(true);
    const exactRead = slotReader.mock.calls.find((call) => call[1] === verificationSnapshot);
    expect(exactRead?.[1]).toBe(verificationSnapshot);
  });

  it('normalizes an uppercase bytes32 input before current-slot comparison', async () => {
    const { adapter, resolver } = fixture([NAME_HASH]);
    const upperCaseHash = `0x${'AB'.repeat(32)}`;
    const load = vi.spyOn(resolver, 'loadFromChain');

    await expect(adapter.resolveContextGraphIdByNameHash(upperCaseHash)).resolves.toBe(1n);
    expect(load).toHaveBeenCalledWith(NAME_HASH, expect.any(AbortSignal));
  });

  it('normalizes an uppercase bytes32 input before the historical exact-topic filter', async () => {
    const { adapter, filterFactory, getNameHash } = historicalFixture([[42n]]);
    const upperCaseHash = `0x${'AB'.repeat(32)}`;

    await expect(adapter.resolveContextGraphIdByNameHash(upperCaseHash)).resolves.toBe(42n);
    expect(filterFactory).toHaveBeenCalledWith(null, null, NAME_HASH);
    expect(getNameHash).toHaveBeenCalledWith(42n);
  });

  it('returns null only after every current slot misses', async () => {
    const { adapter, readContractWithOptions } = fixture([null, OTHER_HASH, null]);

    await expect(adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBeNull();
    expect(callsForMethod(readContractWithOptions, 'getNameHash')).toHaveLength(3);
  });

  it('does not negative-cache a current-slot miss when the registry advances', async () => {
    const { adapter, hashes, readContractWithOptions } = fixture([null, NAME_HASH]);
    let highWaterReads = 0;
    readContractWithOptions.mockImplementation(async (
      _contract: unknown,
      _label: string,
      method: string,
      args: readonly unknown[],
    ) => {
      if (method === 'getLatestContextGraphId') {
        highWaterReads += 1;
        return highWaterReads === 1 ? 1n : 2n;
      }
      return hashes.get(BigInt(args[0] as bigint)) ?? ethers.ZeroHash;
    });

    await expect(adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(
      /registry advanced from 1 to 2 during current-slot resolution/i,
    );
    await expect(adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBe(2n);

    expect(callsForMethod(readContractWithOptions, 'getLatestContextGraphId')).toHaveLength(4);
    expect(callsForMethod(readContractWithOptions, 'getNameHash').map(
      (call) => BigInt(call[3][0]),
    )).toEqual([1n, 1n, 2n, 2n]);
  });

  it('does not let a lower-high-water RPC hide a slot from a current backend', async () => {
    const primary = { id: 'lagging' };
    const backup = { id: 'current' };
    const { adapter, fence } = providerQuorumFixture({
      providers: [primary, backup],
      readNameHash: async (provider) => provider === primary ? ethers.ZeroHash : NAME_HASH,
    });

    await expect(fence.readCurrentNameHash(
      1n,
      providerHighWaterSnapshot([[primary, 0n], [backup, 1n]]),
    )).resolves.toBe(NAME_HASH);
    expect(adapter.rebindContract).toHaveBeenCalledTimes(1);
  });

  it.each(['local', 'mixed', 'answered', 'unknown', 'endpoint'] as const)('preserves only unanimous local refusals (%s)', async mode => {
    const first = {}, second = {};
    const local = Object.assign(new Error('not sent'), { code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' });
    const providers = ['mixed', 'answered'].includes(mode) ? [first, second] : [first];
    const { fence } = providerQuorumFixture({
      providers,
      readNameHash: async provider => {
        if (provider === second && mode === 'answered') return NAME_HASH;
        if (provider === second || mode === 'endpoint') throw new Error('endpoint failed');
        throw local;
      },
    });
    const snapshot = providerHighWaterSnapshot(providers.map(p => [p, 1n]), mode === 'unknown' ? 1 : 0);
    const result = fence.readCurrentNameHash(1n, snapshot);
    await expect(result).rejects.toBeInstanceOf(Error);
    expect(isRpcRequestGovernorQueueFullError(await result.catch(error => error))).toBe(mode === 'local');
  });

  it.each(['all local', 'revert', 'answered', 'timeout'])('requires unanimous registry high-water refusal (%s)', async mode => {
    const first = {}, second = {};
    const local = Object.assign(new Error('not sent'), { code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' });
    const revert = Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION' });
    const { adapter, getNameHash } = providerQuorumFixture({
      providers: [first, second],
      readHighWater: provider => {
        if (provider === first || mode === 'all local') throw local;
        if (mode === 'revert') throw revert;
        if (mode === 'timeout') throw Object.assign(new Error('transport timed out'), { code: 'RPC_TIMEOUT' });
        return 1n;
      },
    });
    const lookup = adapter.resolveContextGraphIdByNameHash(NAME_HASH);
    if (mode === 'all local') await expect(lookup).rejects.toBe(local);
    else {
      await expect(lookup).rejects.toBeInstanceOf(Error);
      const error = await lookup.catch(error => error);
      expect(isRpcRequestGovernorQueueFullError(error)).toBe(false);
      expect(classifyRpcRetryDisposition(error)).toBe(mode === 'timeout' ? 'failover' : 'fail');
      if (mode === 'revert') expect(error).toMatchObject({ cause: revert });
    }
    expect(getNameHash).not.toHaveBeenCalled();
  });

  it('cancels a queued slot read at its governed deadline without contacting the endpoint', async () => {
    const rpc = await startLoopbackRpc();
    const governor = new RpcRequestGovernor({
      maxRequestsPerSecond: 0.1, foregroundReservePercent: 0, burstRequests: 1, maxQueueSize: 8, startupJitterMs: 0,
    });
    const provider = createRpcRequestProvider(rpc.url, { maxRetries: 0, admission: governor });
    const { adapter } = providerQuorumFixture({
      providers: [provider],
      readHighWater: async () => { await governor.acquire('foreground'); return 1n; },
      readNameHash: async () => {
        await provider._send({ id: 1, jsonrpc: '2.0', method: 'eth_call', params: [{}, 'latest'] });
        return NAME_HASH;
      },
    });
    // Advance the RPC deadline without refilling the admission bucket's real clock.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const lookup = adapter.resolveContextGraphIdByNameHash(NAME_HASH);
      const refused = expect(lookup).rejects.toMatchObject({ code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' });
      await vi.advanceTimersByTimeAsync(20);
      expect(governor.snapshot().foregroundQueued).toBe(1);
      await vi.advanceTimersByTimeAsync(CONTEXT_GRAPH_NAME_HASH_GOVERNED_READ_TIMEOUT_MS);
      await refused;
      expect(governor.snapshot()).toMatchObject({ foregroundQueued: 0, cancelled: 1 });
      expect(rpc.totalHits()).toBe(0);
    } finally {
      vi.useRealTimers();
      provider.destroy();
      await rpc.close();
    }
  });

  it('gives both lookups the shared validation throttle when retry admission fails', async () => {
    const rpc = await startLoopbackRpc({ throttle: ['eth_chainId'] });
    const admission = { acquireActiveRequest: vi.fn().mockResolvedValueOnce(undefined)
      .mockRejectedValue(Object.assign(new Error('queue full'), { code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' })) };
    const provider = createRpcRequestProvider(rpc.url, { network: ethers.Network.from(31337), maxRetries: 1, admission });
    const { adapter } = providerQuorumFixture({ providers: [provider] });
    const endpoint = new ValidatedRpcEndpoint(provider, rpc.url, 31337n);
    const validation = vi.spyOn(endpoint, 'providerForRequest');
    adapter.validatedRpcEndpoint = () => endpoint;
    try {
      const lookups = [NAME_HASH, OTHER_HASH].map(hash =>
        adapter.resolveContextGraphIdByNameHash(hash).catch((error: unknown) => error));
      for (const error of await Promise.all(lookups)) {
        expect(error).toMatchObject({ code: 'SERVER_ERROR', status: 429 });
        expect(classifyRpcRetryDisposition(error)).toBe('failover');
        expect(isRpcRequestGovernorQueueFullError(error)).toBe(false);
      }
      expect(validation).toHaveBeenCalledTimes(2);
      expect(rpc.hits('eth_chainId')).toBe(1);
      expect(admission.acquireActiveRequest).toHaveBeenCalledTimes(2);
    } finally { provider.destroy(); await rpc.close(); }
  }, 8_000);

  it('keeps high-water failure transient after an endpoint throttles and the retry queue is full', async () => {
    const rpc = await startLoopbackRpc({ throttle: ['eth_call'] });
    const admission = { acquireActiveRequest: vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(Object.assign(new Error('queue full'), { code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' })) };
    const provider = createRpcRequestProvider(rpc.url, { maxRetries: 1, admission });
    const { adapter } = providerQuorumFixture({
      providers: [provider], readHighWater: async () => {
        await provider._send({ id: 1, jsonrpc: '2.0', method: 'eth_call', params: [{}, 'latest'] });
        throw new Error('unexpected high-water answer');
      },
    });
    try {
      const error = await adapter.resolveContextGraphIdByNameHash(NAME_HASH).catch((reason: unknown) => reason);
      expect(rpc.hits('eth_call')).toBe(1);
      expect(admission.acquireActiveRequest).toHaveBeenCalledTimes(2);
      expect(error).toMatchObject({ code: 'SERVER_ERROR', status: 429 });
      expect(classifyRpcRetryDisposition(error)).toBe('failover');
      expect(isRpcRequestGovernorQueueFullError(error)).toBe(false);
    } finally { provider.destroy(); await rpc.close(); }
  }, 8_000);

  it.each(['capture', 'revalidate'])('fences a historical head after a throttled %s waits on readmission', async phase => {
    const method = 'eth_getBlockByNumber';
    const rpc = await startLoopbackRpc({ throttle: [method] });
    const governor = new RpcRequestGovernor({
      maxRequestsPerSecond: 0.1, foregroundReservePercent: 0, burstRequests: 1, maxQueueSize: 1, startupJitterMs: 0,
    });
    const client = createRpcRequestProvider(rpc.url, { maxRetries: 1, admission: governor });
    const { adapter, provider, resolveContractDeployBlock } = historicalFixture();
    const getBlock = async (number: number) => {
      await client._send({ id: 1, jsonrpc: '2.0', method, params: [ethers.toQuantity(number), false] });
      throw new Error('unexpected anchor response');
    };
    if (phase === 'capture') {
      resolveContractDeployBlock.mockResolvedValue({
        fromBlock: 100, head: 101, scanProviders: [
          { provider: { getBlock }, backendHead: 101 }, { provider, backendHead: 101 },
        ],
      });
    } else {
      provider.getBlock.mockResolvedValueOnce({ number: 101, hash: `0x${'33'.repeat(32)}` })
        .mockImplementation(getBlock);
    }
    const schedule = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn, ms, ...args) =>
      schedule(fn, ms === CONTEXT_GRAPH_NAME_HASH_GOVERNED_READ_TIMEOUT_MS ? 3_500 : ms, ...args)) as typeof setTimeout);
    try {
      const lookup = adapter.resolveContextGraphIdByNameHash(NAME_HASH).catch((error: unknown) => error);
      await vi.waitFor(() => expect(governor.snapshot().foregroundQueued).toBe(1), { timeout: 3_000 });
      const result = await lookup;
      if (phase === 'capture') expect(result).toBe(42n);
      else expect(result).toMatchObject({ code: 'RPC_TIMEOUT' });
      expect(provider.getBlock).toHaveBeenCalledWith(101);
      expect(rpc.hits(method)).toBe(1);
      expect(governor.snapshot()).toMatchObject({ foregroundQueued: 0, cancelled: 1 });
    } finally { timer.mockRestore(); client.destroy(); await rpc.close(); }
  }, 8_000);

  it.each(['deadline', 'sibling'])('retains an endpoint 429 when the queued retry meets a %s', async mode => {
    const rpc = await startLoopbackRpc({ throttle: ['eth_call'] });
    const governor = new RpcRequestGovernor({
      maxRequestsPerSecond: 0.1, foregroundReservePercent: 0, burstRequests: 1, maxQueueSize: 1, startupJitterMs: 0,
    });
    const provider = createRpcRequestProvider(rpc.url, { maxRetries: 1, admission: governor });
    const { adapter } = providerQuorumFixture({
      providers: [provider], readHighWater: () => mode === 'sibling' ? 2n : 1n,
      readNameHash: async (_provider, id) => {
        if (id === 2n) {
          await vi.waitFor(() => expect(governor.snapshot().foregroundQueued).toBe(1), { timeout: 3_000 });
          throw Object.assign(new Error('refused'), { code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' });
        }
        await provider._send({ id: 1, jsonrpc: '2.0', method: 'eth_call', params: [{}, 'latest'] });
        return NAME_HASH;
      },
    });
    const schedule = globalThis.setTimeout;
    // Shorten only the governed deadline, keeping real timers for the loopback and ethers retry.
    const timer = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn, ms, ...args) =>
      schedule(fn, ms === CONTEXT_GRAPH_NAME_HASH_GOVERNED_READ_TIMEOUT_MS ? 3_500 : ms, ...args)) as typeof setTimeout);
    try {
      const lookup = adapter.resolveContextGraphIdByNameHash(NAME_HASH).catch(error => error);
      await vi.waitFor(() => expect(governor.snapshot().foregroundQueued).toBe(1), { timeout: 3_000 });
      expect(rpc.hits('eth_call')).toBe(1);
      const error = await lookup;
      expect(error).toBeInstanceOf(Error);
      expect(isRpcRequestGovernorQueueFullError(error)).toBe(false);
      if (mode === 'sibling') expect(error.message).toMatch(/unresolved sibling RPC/);
      expect(governor.snapshot()).toMatchObject({ foregroundQueued: 0, cancelled: 1 });
      expect(rpc.totalHits()).toBe(1);
    } finally { timer.mockRestore(); provider.destroy(); await rpc.close(); }
  }, 8_000);

  it.each([true, false])('cancels a sibling while preserving only local refusals (queued=%s)', async queued => {
    const rpc = await startLoopbackRpc({ hang: ['eth_call'] });
    const governor = new RpcRequestGovernor({
      maxRequestsPerSecond: 0.1, foregroundReservePercent: 0, burstRequests: 1, maxQueueSize: 1, startupJitterMs: 0,
    });
    if (queued) await governor.acquire('foreground');
    const provider = createRpcRequestProvider(rpc.url, { maxRetries: 0, admission: governor });
    const refusal = Object.assign(new Error('local refusal'), { code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' });
    const { adapter } = providerQuorumFixture({
      providers: [provider], readHighWater: () => 2n,
      readNameHash: async (_provider, id) => {
        if (id === 1n) {
          await vi.waitFor(() => expect(queued ? governor.snapshot().foregroundQueued : rpc.hits('eth_call')).toBe(1));
          if (queued) await governor.acquire('foreground');
          throw refusal;
        }
        await provider._send({ id: 2, jsonrpc: '2.0', method: 'eth_call', params: [{}, 'latest'] });
        return NAME_HASH;
      },
    });
    try {
      const lookup = adapter.resolveContextGraphIdByNameHash(NAME_HASH);
      if (queued) {
        await expect(lookup).rejects.toMatchObject({ code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' });
        expect(governor.snapshot()).toMatchObject({ foregroundQueued: 0, cancelled: 1 });
        expect(rpc.totalHits()).toBe(0);
      } else {
        await expect(lookup).rejects.toThrow('unresolved sibling RPC');
        await vi.waitFor(() => expect(rpc.aborted('eth_call')).toBe(1));
      }
    } finally { provider.destroy(); await rpc.close(); }
  });

  it.each(['range', 'verification'])('returns the original covering-provider refusal during %s', async phase => {
    let boundary = 0;
    const names = Array.from({ length: 7 }, (_, i) => ethers.id('slot-' + i));
    const local = Object.assign(new Error('not sent'), { code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' });
    const started: bigint[] = [];
    const { adapter } = providerQuorumFixture({
      providers: [{}],
      readHighWater: () => { boundary++; return BigInt(names.length); },
      readNameHash: async (_provider, id) => {
        if (phase === 'verification' && boundary === 1) return names[Number(id) - 1]!;
        started.push(id);
        if (started.length === 1) throw local;
        await new Promise(resolve => setImmediate(resolve));
        return names[Number(id) - 1]!;
      },
    });
    await expect(adapter.resolveContextGraphIdsByNameHashes(names)).rejects.toBe(local);
    expect(started).toHaveLength(CONTEXT_GRAPH_NAME_HASH_ENUMERATION_CONCURRENCY);
  });

  it.each(['range', 'verification'])('prefers a provider failure to a sibling refusal during %s', async phase => {
    const { adapter, fence } = fixture([NAME_HASH, OTHER_HASH]);
    const range = providerHighWaterSnapshot([[{}, 2n]]);
    const verification = providerHighWaterSnapshot([[{}, 2n]]);
    vi.spyOn(fence, 'loadProviderHighWaters').mockResolvedValueOnce(range).mockResolvedValueOnce(verification);
    const failure = new Error('provider returned invalid data');
    const pending = deferred<string>(), started = deferred<AbortSignal>();
    vi.spyOn(fence, 'readCurrentNameHash').mockImplementation(async (id, snapshot) => {
      if (snapshot !== (phase === 'range' ? range : verification)) return id === 1n ? NAME_HASH : OTHER_HASH;
      if (id === 1n) throw Object.assign(new Error('not sent'), { code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' });
      const effective = activeRpcRequestAbortSignal()!;
      started.resolve(effective);
      effective.addEventListener('abort', () => pending.reject(effective.reason), { once: true });
      return pending.promise;
    });
    const lookup = adapter.resolveContextGraphIdsByNameHashes([NAME_HASH, OTHER_HASH]);
    const rejected = expect(lookup).rejects.toBe(failure);
    const signal = await started.promise;
    await new Promise(resolve => setImmediate(resolve));
    try { expect(signal.aborted).toBe(false); } finally { pending.reject(failure); }
    await rejected;
  });

  it('fails closed when same-high-water RPCs disagree on a current slot', async () => {
    const primary = { id: 'fork-a' };
    const backup = { id: 'fork-b' };
    const { fence } = providerQuorumFixture({
      providers: [primary, backup],
      readNameHash: async (provider) => provider === primary ? ethers.ZeroHash : NAME_HASH,
    });

    await expect(fence.readCurrentNameHash(
      1n,
      providerHighWaterSnapshot([[primary, 1n], [backup, 1n]]),
    )).rejects.toThrow(
      /RPC backends disagree on current slot 1/i,
    );
  });

  it('fails closed when one of two covering RPCs is transiently unavailable', async () => {
    const failing = { id: 'failing' };
    const responding = { id: 'responding' };
    const { adapter, fence } = providerQuorumFixture({
      providers: [failing, responding],
      readNameHash: async (provider) => {
        if (provider === failing) {
          throw Object.assign(new Error('slot read timed out'), { code: 'RPC_TIMEOUT' });
        }
        return ethers.ZeroHash;
      },
    });

    await expect(fence.readCurrentNameHash(
      2n,
      providerHighWaterSnapshot([[failing, 2n], [responding, 2n]]),
    )).rejects.toThrow(
      /insufficient covering RPC quorum.*1 of 2 backends responded, need 2/i,
    );
    expect(adapter.rebindContract).toHaveBeenCalledTimes(2);
  });

  it.each([
    [
      'timeout',
      () => Object.assign(new Error('slot read timed out'), { code: 'RPC_TIMEOUT' }),
    ],
    [
      'HTTP 429',
      () => Object.assign(new Error('too many requests'), { status: 429 }),
    ],
  ])('accepts a two-of-three agreeing quorum when one RPC has a retryable %s', async (
    _failureKind,
    createFailure,
  ) => {
    const unavailable = { id: 'unavailable' };
    const respondingA = { id: 'responding-a' };
    const respondingB = { id: 'responding-b' };
    const { fence } = providerQuorumFixture({
      providers: [unavailable, respondingA, respondingB],
      readNameHash: async (provider) => {
        if (provider === unavailable) throw createFailure();
        return NAME_HASH;
      },
    });

    await expect(fence.readCurrentNameHash(
      2n,
      providerHighWaterSnapshot([
        [unavailable, 2n],
        [respondingA, 2n],
        [respondingB, 2n],
      ]),
    )).resolves.toBe(NAME_HASH);
  });

  it('fails closed when two of three covering RPCs are transiently unavailable', async () => {
    const unavailableA = { id: 'unavailable-a' };
    const unavailableB = { id: 'unavailable-b' };
    const responding = { id: 'responding' };
    const { fence } = providerQuorumFixture({
      providers: [unavailableA, unavailableB, responding],
      readNameHash: async (provider) => {
        if (provider !== responding) {
          throw Object.assign(new Error('slot read timed out'), { code: 'RPC_TIMEOUT' });
        }
        return NAME_HASH;
      },
    });

    await expect(fence.readCurrentNameHash(
      2n,
      providerHighWaterSnapshot([
        [unavailableA, 2n],
        [unavailableB, 2n],
        [responding, 2n],
      ]),
    )).rejects.toThrow(
      /insufficient covering RPC quorum.*1 of 3 backends responded, need 2/i,
    );
  });

  it.each([
    ['CALL_EXCEPTION', 'execution reverted'],
    ['BAD_DATA', 'could not decode result data'],
  ])('fails closed on non-retryable slot %s despite an agreeing majority', async (
    code,
    message,
  ) => {
    const invalid = { id: 'invalid' };
    const respondingA = { id: 'responding-a' };
    const respondingB = { id: 'responding-b' };
    const { fence } = providerQuorumFixture({
      providers: [invalid, respondingA, respondingB],
      readNameHash: async (provider) => {
        if (provider === invalid) {
          throw Object.assign(new Error(message), { code });
        }
        return NAME_HASH;
      },
    });

    await expect(fence.readCurrentNameHash(
      2n,
      providerHighWaterSnapshot([
        [invalid, 2n],
        [respondingA, 2n],
        [respondingB, 2n],
      ]),
    )).rejects.toThrow(
      /non-retryable failure for current slot 2/i,
    );
  });

  it('fails closed when fulfilled RPCs disagree despite reaching quorum', async () => {
    const unavailable = { id: 'unavailable' };
    const forkA = { id: 'fork-a' };
    const forkB = { id: 'fork-b' };
    const { fence } = providerQuorumFixture({
      providers: [unavailable, forkA, forkB],
      readNameHash: async (provider) => {
        if (provider === unavailable) {
          throw Object.assign(new Error('slot read timed out'), { code: 'RPC_TIMEOUT' });
        }
        return provider === forkA ? NAME_HASH : OTHER_HASH;
      },
    });

    await expect(fence.readCurrentNameHash(
      2n,
      providerHighWaterSnapshot([
        [unavailable, 2n],
        [forkA, 2n],
        [forkB, 2n],
      ]),
    )).rejects.toThrow(
      /RPC backends disagree on current slot 2/i,
    );
  });

  it('aborts an in-flight provider slot read instead of waiting for its stall timeout', async () => {
    const adapter: any = new EVMChainAdapter(minimalConfig());
    adapter.initialized = true;
    adapter.init = vi.fn(async () => {});
    const provider = { id: 'hung' };
    const storage = { getAddress: vi.fn(async () => '0x00000000000000000000000000000000000000c6') };
    const started = deferred<void>();
    adapter.contracts = { contextGraphStorage: storage };
    adapter.rebindContract = vi.fn(() => ({
      getNameHash: vi.fn(() => {
        started.resolve(undefined);
        return new Promise<string>(() => {});
      }),
    }));
    const { fence } = resolverInternals(adapter);
    const controller = new AbortController();
    const read = withRpcRequestContext({ signal: controller.signal }, () =>
      fence.readCurrentNameHash(1n, providerHighWaterSnapshot([[provider, 1n]])));
    await started.promise;
    controller.abort(new Error('sibling slot failed'));

    await expect(read).rejects.toThrow('sibling slot failed');
  });

  it('accepts a transient initial high-water failure after complete verification', async () => {
    const unavailable = { id: 'unavailable' };
    const respondingA = { id: 'responding-a' };
    const respondingB = { id: 'responding-b' };
    let unavailableReads = 0;
    const {
      adapter,
      getLatestContextGraphId,
      getNameHash,
    } = providerQuorumFixture({
      providers: [unavailable, respondingA, respondingB],
      readHighWater: async (provider) => {
        if (provider === unavailable && unavailableReads++ === 0) {
          throw Object.assign(new Error('high-water timed out'), { code: 'RPC_TIMEOUT' });
        }
        return 1n;
      },
      readNameHash: async () => NAME_HASH,
    });

    await expect(adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBe(1n);
    expect(getLatestContextGraphId).toHaveBeenCalledTimes(6);
    expect(getNameHash).toHaveBeenCalledTimes(5);
  });

  it.each([
    ['zero observed ids', 0n, ethers.ZeroHash],
    ['a stale null result', 1n, ethers.ZeroHash],
    ['a stale positive result', 1n, NAME_HASH],
  ])('fails closed before returning %s while a current backend high-water is unknown', async (
    _scenario,
    respondingHighWater,
    slotHash,
  ) => {
    const unavailable = { id: 'unavailable-current-backend' };
    const laggingA = { id: 'lagging-a' };
    const laggingB = { id: 'lagging-b' };
    const { adapter, fence } = providerQuorumFixture({
      providers: [unavailable, laggingA, laggingB],
      readHighWater: async (provider) => {
        if (provider === unavailable) {
          throw Object.assign(new Error('high-water timed out'), { code: 'RPC_TIMEOUT' });
        }
        return respondingHighWater;
      },
      readNameHash: async () => slotHash,
    });

    await expect(adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(
      /incomplete registry high-water coverage during current-slot resolution; 2 of 3/i,
    );
    expect(fence.currentSlotRevision).toBe(0);
  });

  it('keeps the unavailable-provider count attached to the typed high-water snapshot', async () => {
    const responding = { id: 'responding' };
    const { fence } = providerQuorumFixture({
      providers: [responding],
      readNameHash: async () => NAME_HASH,
    });

    await expect(fence.readCurrentNameHash(
      2n,
      providerHighWaterSnapshot([[responding, 2n]], 2),
    )).rejects.toThrow(
      /insufficient covering RPC quorum.*1 of 3 backends responded, need 2/i,
    );
  });

  it('does not collapse two transient high-water failures into an unsafe one-of-one', async () => {
    const unavailableA = { id: 'unavailable-a' };
    const unavailableB = { id: 'unavailable-b' };
    const responding = { id: 'responding' };
    const { adapter, fence } = providerQuorumFixture({
      providers: [unavailableA, unavailableB, responding],
      readHighWater: async (provider) => {
        if (provider !== responding) {
          throw Object.assign(new Error('high-water timed out'), { code: 'RPC_TIMEOUT' });
        }
        return 1n;
      },
      readNameHash: async () => NAME_HASH,
    });

    await expect(adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(
      /insufficient covering RPC quorum.*1 of 3 backends responded, need 2/i,
    );
    expect(fence.currentSlotRevision).toBe(0);
  });

  it.each([
    ['CALL_EXCEPTION', 'execution reverted'],
    ['BAD_DATA', 'could not decode result data'],
  ])('fails closed on non-retryable high-water %s despite two agreeing providers', async (
    code,
    message,
  ) => {
    const invalid = { id: 'invalid' };
    const respondingA = { id: 'responding-a' };
    const respondingB = { id: 'responding-b' };
    const { adapter, fence } = providerQuorumFixture({
      providers: [invalid, respondingA, respondingB],
      readHighWater: async (provider) => {
        if (provider === invalid) {
          throw Object.assign(new Error(message), { code });
        }
        return 1n;
      },
      readNameHash: async () => NAME_HASH,
    });

    await expect(adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(
      /non-retryable registry high-water failure/i,
    );
    expect(fence.currentSlotRevision).toBe(0);
  });

  it('fans out provider high-water and covering-slot reads concurrently', async () => {
    const adapter: any = new EVMChainAdapter(minimalConfig());
    adapter.initialized = true;
    adapter.init = vi.fn(async () => {});
    const first = { id: 'first' };
    const second = { id: 'second' };
    adapter.providers = [first, second];
    adapter.rpcUrls = ['http://first.invalid', 'http://second.invalid'];
    adapter.validatedRpcEndpoint = vi.fn((provider) => new ValidatedRpcEndpoint(provider, 'https://fixture.invalid'));
    adapter.contracts = {
      contextGraphStorage: {
        getAddress: vi.fn(async () => '0x00000000000000000000000000000000000000c6'),
      },
    };
    const highWaterRelease = deferred<void>();
    const slotRelease = deferred<void>();
    let activeHighWaters = 0;
    let activeSlots = 0;
    adapter.rebindContract = vi.fn(() => ({
      getLatestContextGraphId: async () => {
        activeHighWaters += 1;
        await highWaterRelease.promise;
        return 1n;
      },
      getNameHash: async () => {
        activeSlots += 1;
        await slotRelease.promise;
        return ethers.ZeroHash;
      },
    }));
    const { fence } = resolverInternals(adapter);

    const highWaters = fence.loadProviderHighWaters();
    await vi.waitFor(() => expect(activeHighWaters).toBe(2));
    highWaterRelease.resolve(undefined);
    const snapshot = await highWaters;

    const slot = fence.readCurrentNameHash(1n, snapshot);
    await vi.waitFor(() => expect(activeSlots).toBe(2));
    slotRelease.resolve(undefined);
    await expect(slot).resolves.toBeNull();
  });

  it('does not let background admission jitter own the serialized slot-state lane', async () => {
    const { adapter, hashes, readContractWithOptions } = fixture([NAME_HASH, OTHER_HASH]);
    const governor = new RpcRequestGovernor({
      maxRequestsPerSecond: 100,
      foregroundReservePercent: 50,
      burstRequests: 20,
      maxQueueSize: 8,
      startupJitterMs: 250,
    }, {
      clock: {
        now: () => Date.now(),
        random: () => 1,
        setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
        clearTimeout: (timer) => clearTimeout(timer),
      },
    });
    readContractWithOptions.mockImplementation(async (
      _contract: unknown,
      _label: string,
      method: string,
      args: readonly unknown[],
    ) => {
      if (method === 'getLatestContextGraphId') {
        await governor.acquireActiveRequest();
        return 2n;
      }
      return hashes.get(BigInt(args[0] as bigint)) ?? ethers.ZeroHash;
    });

    const background = withRpcRequestContext(
      { requestClass: 'background' },
      () => adapter.resolveContextGraphIdByNameHash(NAME_HASH),
    );
    await vi.waitFor(() => {
      expect(governor.snapshot().backgroundQueued).toBe(1);
    });

    await expect(adapter.resolveContextGraphIdByNameHash(OTHER_HASH)).resolves.toBe(2n);
    await expect(background).resolves.toBe(1n);
  });

  it('scans past the first match and fails closed on an ambiguous duplicate', async () => {
    const { adapter, readContractWithOptions } = fixture([
      NAME_HASH,
      OTHER_HASH,
      null,
      NAME_HASH,
    ]);

    await expect(adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(
      /ambiguous.*2 numeric ids/i,
    );
    expect(callsForMethod(readContractWithOptions, 'getNameHash')).toHaveLength(4);
  });

  it('uses the maximum reachable high-water so a lagging primary cannot hide an appended duplicate', async () => {
    const adapter: any = new EVMChainAdapter(minimalConfig());
    adapter.initialized = true;
    adapter.init = vi.fn(async () => {});
    const lagging = { id: 'lagging' };
    const current = { id: 'current' };
    adapter.providers = [lagging, current];
    adapter.rpcUrls = ['http://lagging.invalid', 'http://current.invalid'];
    adapter.validatedRpcEndpoint = vi.fn((provider) => new ValidatedRpcEndpoint(provider, 'https://fixture.invalid'));
    adapter.contracts = {
      contextGraphStorage: {
        getAddress: vi.fn(async () => '0x00000000000000000000000000000000000000c6'),
      },
    };
    const getLatestContextGraphId = vi.fn(async (provider: unknown) =>
      provider === lagging ? 1n : 2n);
    const getNameHash = vi.fn(async (provider: unknown, id: bigint) => {
      if (id === 1n) return NAME_HASH;
      return provider === current && id === 2n ? NAME_HASH : ethers.ZeroHash;
    });
    adapter.rebindContract = vi.fn((_contract: unknown, provider: unknown) => ({
      getLatestContextGraphId: () => getLatestContextGraphId(provider),
      getNameHash: (id: bigint) => getNameHash(provider, id),
    }));
    const anchorHash = `0x${'11'.repeat(32)}`;
    const { fence } = resolverInternals(adapter);
    vi.spyOn(fence, 'captureAnchor').mockResolvedValue({
      blockNumber: 100,
      blockHash: anchorHash,
    });
    vi.spyOn(fence, 'loadAnchorHash').mockResolvedValue(anchorHash);

    await expect(adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(
      /ambiguous.*2 numeric ids/i,
    );
    expect(getLatestContextGraphId).toHaveBeenCalledTimes(2);
    expect(getNameHash).toHaveBeenCalledWith(current, 2n);
    expect(adapter.validatedRpcEndpoint).toHaveBeenCalledWith(lagging);
    expect(adapter.validatedRpcEndpoint).toHaveBeenCalledWith(current);
  });

  it('never exceeds four concurrent getNameHash reads and still scans the full range', async () => {
    const { adapter, readContractWithOptions } = fixture(Array.from({ length: 13 }, () => null));
    const release = deferred<void>();
    let active = 0;
    let maxActive = 0;
    readContractWithOptions.mockImplementation(async (
      _contract: unknown,
      _label: string,
      method: string,
      _args: readonly unknown[],
      _options: { signal?: AbortSignal },
    ) => {
      if (method === 'getLatestContextGraphId') return 13n;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await release.promise;
      active -= 1;
      return ethers.ZeroHash;
    });

    const resolution = adapter.resolveContextGraphIdByNameHash(NAME_HASH);
    await vi.waitFor(() => {
      expect(active).toBe(CONTEXT_GRAPH_NAME_HASH_ENUMERATION_CONCURRENCY);
    });
    expect(maxActive).toBe(CONTEXT_GRAPH_NAME_HASH_ENUMERATION_CONCURRENCY);
    release.resolve(undefined);

    await expect(resolution).resolves.toBeNull();
    expect(maxActive).toBe(CONTEXT_GRAPH_NAME_HASH_ENUMERATION_CONCURRENCY);
    expect(callsForMethod(readContractWithOptions, 'getNameHash')).toHaveLength(13);
  });

  it.each(['refusal', 'hard'])('bounds cancellation and drains started %s siblings before the next range', async mode => {
    const { adapter, fence } = fixture([NAME_HASH, OTHER_HASH]);
    const failure = mode === 'hard' ? new Error('invalid') :
      Object.assign(new Error('local'), { code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' });
    const aborted = deferred<void>(), release = deferred<void>();
    const read = vi.spyOn(fence, 'readCurrentNameHash')
      .mockRejectedValueOnce(failure)
      .mockImplementationOnce(async () => {
        const signal = activeRpcRequestAbortSignal()!;
        signal.addEventListener('abort', () => aborted.resolve(), { once: true });
        await release.promise;
        return OTHER_HASH;
      });
    const lookup = adapter.resolveContextGraphIdByNameHash(NAME_HASH);
    const first = mode === 'hard' ? expect(lookup).rejects.toBe(failure)
      : expect(lookup).rejects.toThrow('unresolved sibling RPC');
    await aborted.promise;
    const next = adapter.resolveContextGraphIdByNameHash(OTHER_HASH);
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(read).toHaveBeenCalledTimes(2);
    } finally { release.resolve(); }
    await first;
    await expect(next).resolves.toBe(2n);
  });

  it('does not commit a partial index when slot quorum fails and aborts sibling reads', async () => {
    const { adapter, fence, readContractWithOptions } = fixture([null, null, NAME_HASH, null]);
    const failure = Object.assign(
      new Error('all RPC endpoints failed getNameHash(2)'),
      { code: 'RPC_TIMEOUT' },
    );
    const observedSignals: AbortSignal[] = [];
    readContractWithOptions.mockImplementation(async (
      _contract: unknown,
      _label: string,
      method: string,
      args: readonly unknown[],
      _options: { signal?: AbortSignal },
    ) => {
      if (method === 'getLatestContextGraphId') return 4n;
      if (BigInt(args[0] as bigint) === 2n) throw failure;
      observedSignals.push(activeRpcRequestAbortSignal()!);
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
      return BigInt(args[0] as bigint) === 3n ? NAME_HASH : ethers.ZeroHash;
    });

    await expect(adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(
      /insufficient covering RPC quorum.*0 of 1 backends responded, need 1/i,
    );
    expect(fence.currentSlotRevision).toBe(0);
    expect(observedSignals).not.toHaveLength(0);
    expect(observedSignals.every((signal) => signal.aborted)).toBe(true);
  });


});
