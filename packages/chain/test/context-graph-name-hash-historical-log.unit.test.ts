import { EvmLogRangeUnavailableError, historyUnavailable } from '../src/evm-log-range.js';
import { ethers } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import {
  CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS,
} from '../src/evm-context-graph-name-hash-fence.js';
import { CG_REGISTRY_MAX_SCAN_PAGES } from '../src/evm-adapter-base.js';
import { withRpcRequestContext } from '../src/rpc-request-transport.js';
import {
  callsForMethod,
  deferred,
  fixture,
  historicalFixture,
  unnamedCreations,
  NAME_HASH,
  OTHER_HASH,
} from './context-graph-name-hash-reverse-resolution.fixtures.js';

describe('historical Context Graph name-hash reverse resolution', () => {
  it('switches above the fast cap before issuing any getNameHash read', async () => {
    const {
      adapter,
      fence,
      readContractWithOptions,
      setLatestId,
    } = fixture([]);
    setLatestId(CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS + 1n);
    const historical = vi.spyOn(
      fence as unknown as {
        resolveHistoricalMany: (
          nameHashes: readonly string[],
          historicalNameHashFilter: string | null,
        ) => Promise<ReadonlyMap<string, bigint | null>>;
      },
      'resolveHistoricalMany',
    ).mockResolvedValue(new Map([[NAME_HASH, 77n]]));

    await expect(adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBe(77n);
    expect(callsForMethod(readContractWithOptions, 'getLatestContextGraphId')).toHaveLength(1);
    expect(callsForMethod(readContractWithOptions, 'getNameHash')).toHaveLength(0);
    expect(historical).toHaveBeenCalledWith([NAME_HASH], NAME_HASH, undefined, expect.objectContaining({ requests: 65 }), 0n);
  });

  it('falls back to exact-topic deploy-anchored pages and verifies the live slot', async () => {
    const {
      adapter,
      filter,
      filterFactory,
      queryEventLogsPage,
      getNameHash,
    } = historicalFixture([[], [42n], []]);

    await expect(adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBe(42n);

    expect(filterFactory).toHaveBeenCalledWith(null, null, NAME_HASH);
    expect(queryEventLogsPage.mock.calls.map((call) => [call[1], call[2], call[3]])).toEqual([
      [filter, 100, 101],
      [filter, 102, 103],
      [filter, 104, 105],
    ]);
    expect(getNameHash).toHaveBeenCalledWith(42n);
  });

  it('keeps the historical scan live when one same-head RPC cannot load the anchor block', async () => {
    const scenario = historicalFixture([[42n]]);
    const failingProvider = {
      getBlock: vi.fn(async () => { throw new Error('head block unavailable'); }),
    };
    scenario.resolveContractDeployBlock.mockResolvedValue({
      fromBlock: 100,
      head: 101,
      scanProviders: [
        { provider: failingProvider, backendHead: 101 },
        { provider: scenario.provider, backendHead: 101 },
      ],
    });

    await expect(scenario.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBe(42n);
    expect(failingProvider.getBlock).toHaveBeenCalledWith(101);
    expect(scenario.provider.getBlock).toHaveBeenCalledWith(101);
  });

  it('preserves local queue-full while anchoring without probing a backup', async () => {
    const scenario = historicalFixture([[42n]]);
    const queueFull = Object.assign(new Error('local capacity exhausted'), {
      code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL',
    });
    const firstProvider = {
      getBlock: vi.fn(async () => { throw queueFull; }),
    };
    scenario.resolveContractDeployBlock.mockResolvedValue({
      fromBlock: 100,
      head: 101,
      scanProviders: [
        { provider: firstProvider, backendHead: 101 },
        { provider: scenario.provider, backendHead: 101 },
      ],
    });

    await expect(scenario.adapter.resolveContextGraphIdByNameHash(NAME_HASH))
      .rejects.toBe(queueFull);
    expect(scenario.provider.getBlock).not.toHaveBeenCalled();
    expect(scenario.queryEventLogsPage).not.toHaveBeenCalled();
  });

  it('fails closed when same-height RPCs disagree on the historical anchor hash', async () => {
    const scenario = historicalFixture([[42n]]);
    const forkedProvider = {
      getBlock: vi.fn(async (blockNumber: number) => ({
        number: blockNumber,
        hash: `0x${'44'.repeat(32)}`,
      })),
    };
    scenario.resolveContractDeployBlock.mockResolvedValue({
      fromBlock: 100,
      head: 101,
      scanProviders: [
        { provider: scenario.provider, backendHead: 101 },
        { provider: forkedProvider, backendHead: 101 },
      ],
    });

    await expect(scenario.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(
      /RPC backends disagree on canonical block hash at historical head 101/i,
    );
    expect(scenario.queryEventLogsPage).not.toHaveBeenCalled();
  });

  it('fails closed when same-head RPCs disagree on the pinned historical high-water', async () => {
    const scenario = historicalFixture([[42n]]);
    const pinnedHighWater = CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS + 1n;
    const peerProvider = {
      getBlock: vi.fn(async (blockNumber: number) => ({
        number: blockNumber,
        hash: `0x${'33'.repeat(32)}`,
      })),
    };
    const primaryRead = vi.fn(async () => pinnedHighWater);
    const peerRead = vi.fn(async (options?: { blockTag?: number }) =>
      options?.blockTag === 101 ? pinnedHighWater + 1n : pinnedHighWater);
    scenario.adapter.providers = [scenario.provider, peerProvider];
    scenario.resolveContractDeployBlock.mockResolvedValue({
      fromBlock: 100,
      head: 101,
      scanProviders: [
        { provider: scenario.provider, backendHead: 101 },
        { provider: peerProvider, backendHead: 101 },
      ],
    });
    scenario.adapter.rebindContract.mockImplementation(
      (_contract: unknown, provider: unknown) => ({
        getLatestContextGraphId: provider === peerProvider ? peerRead : primaryRead,
        getNameHash: scenario.getNameHash,
      }),
    );

    await expect(scenario.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(
      'resolveContextGraphIdByNameHash: RPC backends disagree on registry ' +
      'high-water at historical head 101',
    );
    expect(primaryRead).toHaveBeenCalledWith({ blockTag: 101 });
    expect(peerRead).toHaveBeenCalledWith({ blockTag: 101 });
    expect(scenario.queryEventLogsPage).not.toHaveBeenCalled();
    expect(scenario.getNameHash).not.toHaveBeenCalled();
  });

  it('fails closed when one same-head RPC cannot read the pinned historical high-water', async () => {
    const scenario = historicalFixture([[42n]]);
    const pinnedHighWater = CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS + 1n;
    const peerFailure = new Error('pinned counter unavailable');
    const peerProvider = {
      getBlock: vi.fn(async (blockNumber: number) => ({
        number: blockNumber,
        hash: `0x${'33'.repeat(32)}`,
      })),
    };
    const primaryRead = vi.fn(async () => pinnedHighWater);
    const peerRead = vi.fn(async (options?: { blockTag?: number }) => {
      if (options?.blockTag === 101) throw peerFailure;
      return pinnedHighWater;
    });
    scenario.adapter.providers = [scenario.provider, peerProvider];
    scenario.resolveContractDeployBlock.mockResolvedValue({
      fromBlock: 100,
      head: 101,
      scanProviders: [
        { provider: scenario.provider, backendHead: 101 },
        { provider: peerProvider, backendHead: 101 },
      ],
    });
    scenario.adapter.rebindContract.mockImplementation(
      (_contract: unknown, provider: unknown) => ({
        getLatestContextGraphId: provider === peerProvider ? peerRead : primaryRead,
        getNameHash: scenario.getNameHash,
      }),
    );

    let failure: unknown;
    try {
      await scenario.adapter.resolveContextGraphIdByNameHash(NAME_HASH);
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe(
      'resolveContextGraphIdByNameHash: 1 of 2 RPC backends failed to read ' +
      'registry high-water at historical head 101',
    );
    expect((failure as Error & { cause?: unknown }).cause).toBe(peerFailure);
    expect(primaryRead).toHaveBeenCalledWith({ blockTag: 101 });
    expect(peerRead).toHaveBeenCalledWith({ blockTag: 101 });
    expect(scenario.queryEventLogsPage).not.toHaveBeenCalled();
    expect(scenario.getNameHash).not.toHaveBeenCalled();
  });

  it('keeps the historical fallback fail-closed on duplicate numeric slots', async () => {
    const { adapter, getNameHash } = historicalFixture([[42n, 43n]]);

    await expect(adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toMatchObject({
      code: 'CONTEXT_GRAPH_NAME_HASH_AMBIGUOUS', message: expect.stringMatching(/ambiguous.*2 numeric ids/i),
    });
    expect(getNameHash).not.toHaveBeenCalled();
  });

  it('rejects the historical fallback before logs when its page budget is exceeded', async () => {
    const { adapter, resolveContractDeployBlock, queryEventLogsPage } = historicalFixture();
    resolveContractDeployBlock.mockResolvedValue({
      fromBlock: 100,
      head: 100 + (CG_REGISTRY_MAX_SCAN_PAGES * 2),
      scanProviders: [{
        provider: {},
        backendHead: 100 + (CG_REGISTRY_MAX_SCAN_PAGES * 2),
      }],
    });

    // In the foreground 65 names are read one by one instead.
    await expect(withRpcRequestContext({ requestClass: 'background' }, () => (
      adapter.resolveContextGraphIdByNameHash(NAME_HASH)
    ))).rejects.toThrow(
      new RegExp(`budget ${CG_REGISTRY_MAX_SCAN_PAGES} pages`),
    );
    expect(queryEventLogsPage).not.toHaveBeenCalled();
  });

  it('fails closed when the historical candidate no longer matches its live slot', async () => {
    const { adapter, getNameHash } = historicalFixture([[42n]]);
    getNameHash.mockResolvedValue(OTHER_HASH);

    await expect(adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(
      /currently commits.*expected/i,
    );
  });

  it('fails closed when historical slot verification has only one known high-water backend', async () => {
    const scenario = historicalFixture([[42n]]);
    const current = { id: 'current' };
    const unavailableA = { id: 'unavailable-a' };
    const unavailableB = { id: 'unavailable-b' };
    const retryableFailure = () => Object.assign(
      new Error('current high-water timed out'),
      { code: 'RPC_TIMEOUT' },
    );
    scenario.adapter.providers = [current, unavailableA, unavailableB];
    scenario.adapter.rpcUrls = [
      'http://current.invalid',
      'http://unavailable-a.invalid',
      'http://unavailable-b.invalid',
    ];
    // All three answer at first; the other two go down during the scan.
    let currentReads = 0;
    scenario.adapter.rebindContract.mockImplementation(
      (_contract: unknown, provider: unknown) => ({
        getLatestContextGraphId: async (options?: { blockTag?: number }) => {
          if (options?.blockTag !== undefined) {
            return CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS + 1n;
          }
          currentReads += 1;
          if (currentReads > 3 && provider !== current) throw retryableFailure();
          return CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS + 1n;
        },
        getNameHash: scenario.getNameHash,
      }),
    );

    await expect(scenario.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(
      /insufficient covering RPC quorum.*1 of 3 backends responded, need 2/i,
    );
    expect(scenario.getNameHash).toHaveBeenCalledTimes(1);
    expect(scenario.getNameHash).toHaveBeenCalledWith(42n);
  });

  it('discards and retries a historical result when the adapter binding rotates mid-scan', async () => {
    const fixture = historicalFixture([[42n]]);
    fixture.queryEventLogsPage.mockImplementationOnce(async () => {
      fixture.adapter.invalidatePublishPreflightCache();
      return {
        logs: [{ topics: [], data: '42' }],
        provider: fixture.provider,
      };
    });

    await expect(fixture.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBe(42n);
    expect(fixture.queryEventLogsPage).toHaveBeenCalledTimes(2);
    expect(fixture.getNameHash).toHaveBeenCalledTimes(1);
    expect(fixture.getNameHash).toHaveBeenCalledWith(42n);
  });

  it('discards a historical result when its canonical head changes mid-scan', async () => {
    const fixture = historicalFixture([[42n]]);
    fixture.queryEventLogsPage.mockImplementationOnce(async () => {
      fixture.setHeadHash(`0x${'44'.repeat(32)}`);
      return {
        logs: [{ topics: [], data: '42' }],
        provider: fixture.provider,
      };
    });

    await expect(fixture.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toMatchObject({
      code: 'CONTEXT_GRAPH_NAME_HASH_OVERTAKEN',
      message: expect.stringMatching(/canonical chain anchor changed during historical scan/i),
    });
    expect(fixture.getNameHash).not.toHaveBeenCalled();
  });

  it('discards a historical result when a new CG advances the registry after the scanned head', async () => {
    const scenario = historicalFixture([[42n]]);
    scenario.queryEventLogsPage.mockImplementationOnce(async () => {
      scenario.setLatestId(CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS + 2n);
      return {
        logs: [{ topics: [], data: '42' }],
        provider: scenario.provider,
      };
    });

    await expect(scenario.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toMatchObject({
      code: 'CONTEXT_GRAPH_NAME_HASH_OVERTAKEN',
      message: expect.stringContaining(`registry high-water changed from ${
        CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS + 1n
      } to ${CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS + 2n} during historical scan`),
    });
    expect(scenario.getNameHash).toHaveBeenCalledWith(42n);
  });

  it('does not negative-cache a historical miss when the registry advances during the scan', async () => {
    const scenario = historicalFixture([[]]);
    scenario.queryEventLogsPage.mockImplementationOnce(async () => {
      scenario.setLatestId(CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS + 2n);
      return { logs: [], provider: scenario.provider };
    });

    await expect(scenario.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(
      `registry high-water changed from ${
        CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS + 1n
      } to ${CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS + 2n} during historical scan`,
    );

    scenario.setLatestId(CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS + 1n);
    await expect(scenario.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBeNull();
    expect(scenario.queryEventLogsPage).toHaveBeenCalledTimes(2);
  });


});

describe('a registry above the fast cap without Multicall3', () => {
  const name = (id: bigint) => ethers.zeroPadValue(ethers.toBeHex(id), 32);
  const lookUp = (adapter: any, ids: readonly bigint[], signal?: AbortSignal) =>
    adapter.resolveContextGraphIdsByNameHashes(ids.map(name), { signal });

  /** `graphs` graphs with a name each, on a chain whose creation logs take `pages` pages. */
  function longRegistry(graphs: bigint, pages: number) {
    const scenario = historicalFixture(Array.from({ length: pages }, () => []), graphs);
    let latestId = graphs;
    const provider = scenario.adapter.providers[0];
    let atAnchor = graphs;
    const slotReads: bigint[] = [];
    scenario.adapter.rebindContract = vi.fn(() => ({
      getLatestContextGraphId: async (options?: { blockTag?: number }) => options === undefined ? latestId : atAnchor,
      getNameHash: async (id: bigint) => {
        slotReads.push(id);
        return name(id);
      },
    }));
    return {
      ...scenario,
      provider,
      slotReads,
      /** One more graph, in a block after the anchor of a lookup that is running. */
      register: () => { latestId += 1n; },
      mine: () => { atAnchor = latestId; },
    };
  }

  const refused = new EvmLogRangeUnavailableError('no configured RPC could serve the log range', { kind: 'depth' }, {
    cause: new EvmLogRangeUnavailableError('historical logs unavailable', { kind: 'depth' }),
  });

  function withProviders(first: 'depth' | 'span', second: 'depth' | 'span' | 'success' | 'probe') {
    const scenario = longRegistry(100n, 2);
    const { adapter, resolveContractDeployBlock } = scenario;
    // Keep the adapter's actual failover, range splitting and error wrapping.
    delete adapter.queryEventLogsPage;
    const calls: number[] = [];
    const probe = vi.fn(async () => { throw new Error('probe failed'); });
    const endpoints = [first, second].map((answer, index) => ({
      ...scenario.provider,
      ...(answer === 'probe' ? { getBlockNumber: probe } : {}),
      queryFilter: async (_filter: unknown, from: number) => {
        calls.push(index);
        if (answer === 'success') return from === 100 ? unnamedCreations(100n, []) : [];
        throw new Error(answer === 'span' ? 'block range too large' : 'historical logs are not available on this node');
      },
    }));
    adapter.validatedRpcEndpoint = (provider: unknown) => ({ providerForRequest: async () => provider });
    adapter.contracts.contextGraphStorage.connect = (provider: unknown) => provider;
    const scanProviders = endpoints.map((provider, i) => ({ provider, backendHead: i === 1 && second === 'probe' ? 99 : 103 }));
    resolveContractDeployBlock.mockResolvedValue({ fromBlock: 100, head: 103, scanProviders });
    // The registry fence filters providers behind its anchor before page
    // reads. Other consumers pass all providers directly to the page reader.
    const page = () => adapter.queryEventLogsPage(
      adapter.contracts.contextGraphStorage, {}, 100, 103, scanProviders, new Map(), 'test page',
    );
    return { ...scenario, calls, probe, page };
  }

  it.each([['span', 'depth'], ['depth', 'span']] as const)('does not read slots after mixed %s and %s errors', async (first, second) => {
    const { adapter, calls, slotReads } = withProviders(first, second);
    await expect(lookUp(adapter, [100n])).rejects.toThrow(/no configured RPC could serve/);
    expect(new Set(calls)).toEqual(new Set([0, 1]));
    expect(slotReads).toEqual([]);
  });

  it('uses slots only after both endpoints refuse history', async () => {
    const { adapter, calls, slotReads } = withProviders('depth', 'depth');
    await expect(lookUp(adapter, [100n])).resolves.toEqual(new Map([[name(100n), 100n]]));
    expect(calls).toEqual([0, 1]);
    expect(new Set(slotReads).size).toBe(100);
  });

  it('retains the depth refusal when the behind endpoint fails its probe', async () => {
    const { page, calls, probe } = withProviders('depth', 'probe');
    const error = await page().then(() => undefined, (failure: unknown) => failure);
    expect(historyUnavailable(error)).toBe(true);
    expect(error instanceof Error && historyUnavailable(error.cause)).toBe(true);
    expect(calls).toEqual([0]);
    expect(probe).toHaveBeenCalledOnce();
  });

  it('stops on lost slot quorum after the anchored log page refuses history', async () => {
    const { adapter, queryEventLogsPage, slotReads } = longRegistry(100n, 2);
    const primary = adapter.providers[0];
    const other = { ...primary };
    adapter.providers = [primary, other];
    adapter.rpcUrls.push('http://127.0.0.1:59997');
    const connected = adapter.rebindContract();
    const missing = vi.fn(async () => {
      throw Object.assign(new Error('slot timed out'), { code: 'RPC_TIMEOUT' });
    });
    adapter.rebindContract = vi.fn((_contract: unknown, provider: unknown) =>
      provider === other ? { ...connected, getNameHash: missing } : connected);
    queryEventLogsPage.mockRejectedValueOnce(refused);
    await expect(lookUp(adapter, [100n])).rejects.toThrow(/insufficient covering RPC quorum.*1 of 2/i);
    expect(queryEventLogsPage).toHaveBeenCalledOnce();
    expect(missing).toHaveBeenCalled();
    expect(slotReads.length).toBeGreaterThan(0);
    expect(slotReads.length).toBeLessThan(100);
    expect(missing.mock.calls.length).toBeLessThan(100);
  });

  it('uses a successful backup instead of reading slots', async () => {
    const { adapter, calls, slotReads } = withProviders('depth', 'success');
    await expect(lookUp(adapter, [101n])).resolves.toEqual(new Map([[name(101n), null]]));
    expect(calls).toContain(0);
    expect(calls).toContain(1);
    expect(slotReads).toEqual([]);
  });

  it('uses current slots if the shorter log scan runs out of history', async () => {
    const { adapter, queryEventLogsPage, slotReads } = longRegistry(100n, 2);
    queryEventLogsPage.mockRejectedValueOnce(refused);
    await expect(lookUp(adapter, [100n, 101n])).resolves.toEqual(new Map([[name(100n), 100n], [name(101n), null]]));
    expect(new Set(slotReads).size).toBe(100);
    expect(queryEventLogsPage).toHaveBeenCalledOnce();
  });

  it('discards a partial page when the next page refuses history and reads all slots', async () => {
    const { adapter, queryEventLogsPage, slotReads, parseLog } = longRegistry(100n, 3);
    // The partial scan binds graph 1 to an obsolete name, absent from all current slots.
    parseLog.mockReturnValueOnce({
      name: 'ContextGraphCreated', args: { contextGraphId: 1n, nameHash: name(101n) },
    });
    const readPage = queryEventLogsPage.getMockImplementation()!;
    queryEventLogsPage.mockImplementationOnce(async (...args: unknown[]) => ({
      ...await readPage(...args), logs: [{ topics: [], data: '1' }],
    })).mockRejectedValueOnce(refused);
    await expect(lookUp(adapter, [1n, 100n, 101n])).resolves.toEqual(
      new Map([[name(1n), 1n], [name(100n), 100n], [name(101n), null]]),
    );
    expect(parseLog).toHaveBeenCalledOnce();
    expect(queryEventLogsPage).toHaveBeenCalledTimes(2);
    expect(new Set(slotReads).size).toBe(100);
  });

  it('does not convert a background scan to foreground-sized work', async () => {
    const { adapter, queryEventLogsPage, slotReads } = longRegistry(100n, 2);
    queryEventLogsPage.mockRejectedValueOnce(refused);
    await expect(withRpcRequestContext({ requestClass: 'background' }, () => lookUp(adapter, [100n]))).rejects.toBe(refused);
    expect(slotReads).toEqual([]);
  });

  it('does not switch to slots for a wrapped log page span refusal', async () => {
    const { adapter, queryEventLogsPage, slotReads } = longRegistry(100n, 2);
    const span = new Error('log page too wide', {
      cause: new EvmLogRangeUnavailableError('reduce page size', { kind: 'span', maxBlocks: 1 }),
    });
    queryEventLogsPage.mockRejectedValueOnce(span);
    await expect(lookUp(adapter, [100n])).rejects.toBe(span);
    expect(slotReads).toEqual([]);
  });

  it('checks the canonical anchor before switching to slots after a depth refusal', async () => {
    const { adapter, queryEventLogsPage, slotReads, setHeadHash } = longRegistry(100n, 2);
    queryEventLogsPage.mockImplementationOnce(async () => {
      setHeadHash(`0x${'44'.repeat(32)}`);
      throw refused;
    });
    await expect(lookUp(adapter, [101n])).rejects.toMatchObject({
      code: 'CONTEXT_GRAPH_NAME_HASH_OVERTAKEN',
      message: expect.stringMatching(/canonical chain anchor changed during historical scan/i),
    });
    expect(slotReads).toEqual([]);
  });

  it('rechecks the registry before switching to slots after a depth refusal', async () => {
    const { adapter, queryEventLogsPage, slotReads, register } = longRegistry(100n, 2);
    queryEventLogsPage.mockImplementationOnce(async () => {
      register();
      throw refused;
    });
    await expect(lookUp(adapter, [101n])).rejects.toThrow('registry high-water changed from 100 to 101');
    expect(slotReads).toEqual([]);
  });

  it('does not fall back on invalid data or after cancellation', async () => {
    const { adapter, queryEventLogsPage, slotReads } = longRegistry(100n, 2);
    const invalid = new Error('invalid ContextGraphCreated log');
    queryEventLogsPage.mockRejectedValueOnce(invalid);
    await expect(lookUp(adapter, [100n])).rejects.toBe(invalid);
    const controller = new AbortController();
    queryEventLogsPage.mockImplementationOnce(async () => { controller.abort(); throw refused; });
    await expect(lookUp(adapter, [100n], controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(slotReads).toEqual([]);
  });

  it('reads the names one by one where that takes fewer requests than the log pages', async () => {
    const { adapter, queryEventLogsPage, slotReads, register, mine } = longRegistry(100n, 101);

    await expect(lookUp(adapter, [100n, 101n])).resolves.toEqual(new Map([[name(100n), 100n], [name(101n), null]]));
    expect(new Set(slotReads).size).toBe(100);

    // The next lookup reads the new graph only, and checks what it found.
    register();
    mine();
    slotReads.length = 0;
    await expect(lookUp(adapter, [101n])).resolves.toEqual(new Map([[name(101n), 101n]]));
    expect(slotReads).toEqual([101n, 101n]);
    expect(queryEventLogsPage).not.toHaveBeenCalled();
  });

  it('reads the names one by one also where the log scan is over its page budget', async () => {
    const { adapter, queryEventLogsPage } = longRegistry(100n, CG_REGISTRY_MAX_SCAN_PAGES + 1);

    await expect(withRpcRequestContext({ requestClass: 'background' }, () => lookUp(adapter, [100n])))
      .rejects.toThrow(`budget ${CG_REGISTRY_MAX_SCAN_PAGES} pages`);
    await expect(lookUp(adapter, [100n, 101n])).resolves.toEqual(new Map([[name(100n), 100n], [name(101n), null]]));
    expect(queryEventLogsPage).not.toHaveBeenCalled();
  });

  it('counts a request for every endpoint, and scans the logs where they are shorter', async () => {
    const { adapter, provider, queryEventLogsPage, slotReads } = longRegistry(100n, 101);
    adapter.providers = [provider, { ...provider }];
    adapter.rpcUrls = ['http://rpc-a.invalid', 'http://rpc-b.invalid'];

    await expect(lookUp(adapter, [101n])).resolves.toEqual(new Map([[name(101n), null]]));
    expect(queryEventLogsPage).toHaveBeenCalledTimes(101);
    expect(slotReads).toEqual([]);
  });

  it('keeps the log scan in the background, also while another lookup reads the names', async () => {
    const { adapter, queryEventLogsPage, slotReads } = longRegistry(100n, 101);
    const held = deferred<void>();
    const connect = adapter.rebindContract();
    adapter.rebindContract = vi.fn(() => ({
      ...connect,
      getNameHash: async (id: bigint) => { await held.promise; return connect.getNameHash(id); },
    }));
    const foreground = lookUp(adapter, [100n]);

    await expect(withRpcRequestContext({ requestClass: 'background' }, () => lookUp(adapter, [101n])))
      .resolves.toEqual(new Map([[name(101n), null]]));
    expect(queryEventLogsPage).toHaveBeenCalledTimes(101);
    expect(slotReads).toEqual([]);

    held.resolve();
    await expect(foreground).resolves.toEqual(new Map([[name(100n), 100n]]));
  });

  it('keeps the names only when the registry had all graphs at the anchor block', async () => {
    const { adapter, slotReads } = longRegistry(100n, 101);
    const connect = adapter.rebindContract();
    adapter.rebindContract = vi.fn(() => ({
      ...connect,
      getLatestContextGraphId: async (options?: { blockTag?: number }) => options === undefined ? 100n : 99n,
    }));

    await expect(lookUp(adapter, [101n])).resolves.toEqual(new Map([[name(101n), null]]));
    await expect(lookUp(adapter, [101n])).resolves.toEqual(new Map([[name(101n), null]]));
    expect(slotReads).toHaveLength(200);
  });

  it('checks the registry once more after a single name was verified', async () => {
    const { adapter, slotReads, register } = longRegistry(100n, 101);
    const connect = adapter.rebindContract();
    adapter.rebindContract = vi.fn(() => ({
      ...connect,
      getNameHash: async (id: bigint) => { if (slotReads.length === 100) register(); return connect.getNameHash(id); },
    }));

    await expect(adapter.resolveContextGraphIdByNameHash(name(100n))).rejects.toThrow('registry advanced from 100 to 101');
    expect(slotReads).toHaveLength(101);
  });

  it('answers nothing when a graph is registered while it reads the names', async () => {
    const { adapter, slotReads, register } = longRegistry(100n, 101);
    const connect = adapter.rebindContract();
    adapter.rebindContract = vi.fn(() => ({
      ...connect,
      getNameHash: async (id: bigint) => { if (id === 50n) register(); return connect.getNameHash(id); },
    }));

    await expect(lookUp(adapter, [101n])).rejects.toThrow('registry advanced from 100 to 101');
    expect(slotReads).toHaveLength(100);
  });
});
