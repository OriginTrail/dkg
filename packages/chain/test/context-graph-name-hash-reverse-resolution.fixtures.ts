import { ethers, type JsonRpcProvider } from 'ethers';
import { expect, vi } from 'vitest';
import { EVMChainAdapter, type EVMAdapterConfig } from '../src/evm-adapter.js';
import {
  CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS,
} from '../src/evm-context-graph-name-hash-fence.js';
import type {
  ContextGraphNameHashProviderHighWaters,
  EvmContextGraphNameHashFence,
} from '../src/evm-context-graph-name-hash-fence.js';

const PRIVATE_KEY =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
export const NAME_HASH = `0x${'ab'.repeat(32)}`;
export const OTHER_HASH = `0x${'cd'.repeat(32)}`;

export function minimalConfig(): EVMAdapterConfig {
  return {
    rpcUrl: 'http://127.0.0.1:59998',
    privateKey: PRIVATE_KEY,
    hubAddress: '0x0000000000000000000000000000000000000001',
    chainId: 'evm:31337',
    staticNetwork: false,
    cgRegistryScanPageSize: 2,
  };
}

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export function resolverInternals(adapter: any) {
  const resolver = adapter.getContextGraphNameHashResolver();
  return {
    resolver,
    fence: resolver.source as EvmContextGraphNameHashFence,
  };
}

export function providerHighWaterSnapshot(
  entries: ReadonlyArray<readonly [object, bigint]>,
  unavailableProviderCount = 0,
): ContextGraphNameHashProviderHighWaters {
  const providerHighWaters = new Map(
    entries as ReadonlyArray<readonly [JsonRpcProvider, bigint]>,
  );
  return {
    latestId: [...providerHighWaters.values()].reduce(
      (maximum, value) => value > maximum ? value : maximum,
      0n,
    ),
    providerHighWaters,
    unavailableProviderCount,
  };
}

export function providerQuorumFixture(options: {
  readonly providers: readonly object[];
  readonly readHighWater?: (provider: object) => bigint | Promise<bigint>;
  readonly readNameHash?: (
    provider: object,
    contextGraphId: bigint,
  ) => string | Promise<string>;
}) {
  const adapter: any = new EVMChainAdapter(minimalConfig());
  adapter.initialized = true;
  adapter.init = vi.fn(async () => {});
  for (const provider of options.providers) Object.assign(provider, { getBlockNumber: async () => 100 });
  adapter.providers = [...options.providers];
  adapter.rpcUrls = options.providers.map(
    (_provider, index) => `http://provider-${index}.invalid`,
  );
  const storage = {
    getAddress: vi.fn(async () => '0x00000000000000000000000000000000000000c6'),
  };
  adapter.contracts = { contextGraphStorage: storage };
  const getLatestContextGraphId = vi.fn(async (provider: object) => {
    if (options.readHighWater === undefined) {
      throw new Error('Unexpected getLatestContextGraphId read');
    }
    return options.readHighWater(provider);
  });
  const getNameHash = vi.fn(async (provider: object, contextGraphId: bigint) => {
    if (options.readNameHash === undefined) {
      throw new Error('Unexpected getNameHash read');
    }
    return options.readNameHash(provider, contextGraphId);
  });
  // Reads with a block belong to the check of an empty name and are not counted.
  adapter.rebindContract = vi.fn((_contract: unknown, provider: object) => ({
    getLatestContextGraphId: async (at?: { blockTag: number }) =>
      at === undefined ? getLatestContextGraphId(provider) : options.readHighWater?.(provider) ?? ethers.MaxUint256,
    getNameHash: async (contextGraphId: bigint, at?: { blockTag: number }) =>
      at === undefined ? getNameHash(provider, contextGraphId) : options.readNameHash!(provider, contextGraphId),
  }));
  const { fence } = resolverInternals(adapter);
  const anchorHash = `0x${'11'.repeat(32)}`;
  vi.spyOn(fence, 'captureAnchor').mockResolvedValue({
    blockNumber: 100,
    blockHash: anchorHash,
  });
  vi.spyOn(fence, 'loadAnchorHash').mockResolvedValue(anchorHash);
  return {
    adapter,
    fence,
    getLatestContextGraphId,
    getNameHash,
  };
}

export function fixture(
  initialHashes: ReadonlyArray<string | null> = [NAME_HASH],
  configOverrides: Partial<EVMAdapterConfig> = {},
  pageReader: 'mock' | 'real' = 'mock',
) {
  const adapter: any = new EVMChainAdapter({ ...minimalConfig(), ...configOverrides });
  adapter.initialized = true;
  adapter.init = vi.fn(async () => {});
  let storageAddress = '0x00000000000000000000000000000000000000c6';
  const contextGraphStorage = {
    getAddress: vi.fn(async () => storageAddress),
  };
  adapter.contracts = { contextGraphStorage };
  const currentProvider = {
    getBlock: vi.fn(async (blockNumber: number | string) => ({
      number: typeof blockNumber === 'number' ? blockNumber : 100,
      hash: `0x${'11'.repeat(32)}`,
    })),
    getBlockNumber: vi.fn(async () => 100),
  };
  adapter.providers = [currentProvider];
  adapter.rpcUrls = ['http://127.0.0.1:59998'];
  let anchorHash = `0x${'11'.repeat(32)}`;
  adapter.readTipProvider = vi.fn(async () => ({ number: 100, hash: anchorHash }));
  adapter.readProviderRetryingNull = vi.fn(async () => anchorHash);

  let latestId = BigInt(initialHashes.length);
  const hashes = new Map<bigint, string | null>(
    initialHashes.map((hash, index) => [BigInt(index + 1), hash]),
  );
  const readContractWithOptions = vi.fn(async (
    _contract: unknown,
    _label: string,
    method: string,
    args: readonly unknown[],
    _options: { signal?: AbortSignal },
  ) => {
    if (method === 'getLatestContextGraphId') return latestId;
    if (method === 'getNameHash') {
      return hashes.get(BigInt(args[0] as bigint)) ?? ethers.ZeroHash;
    }
    throw new Error(`Unexpected contract read ${method}`);
  });
  adapter.readContractWithOptions = readContractWithOptions;
  // Reads with a block belong to the check of an empty name and are not counted.
  adapter.rebindContract = vi.fn(() => ({
    getLatestContextGraphId: async (at?: { blockTag: number }) => at !== undefined ? latestId : readContractWithOptions(
      contextGraphStorage,
      'cgStorage.getLatestContextGraphId',
      'getLatestContextGraphId',
      [],
      {},
    ),
    getNameHash: async (contextGraphId: bigint, at?: { blockTag: number }) => at !== undefined
      ? hashes.get(contextGraphId) ?? ethers.ZeroHash
      : readContractWithOptions(
        contextGraphStorage,
        'cgStorage.getNameHash',
        'getNameHash',
        [contextGraphId],
        {},
      ),
  }));
  const resolveContractDeployBlock = vi.fn(async () => {
    throw new Error('historical deploy lookup must not run on the fast path');
  });
  const queryEventLogsPage = vi.fn(async () => {
    throw new Error('historical log query must not run on the fast path');
  });
  adapter.resolveContractDeployBlock = resolveContractDeployBlock;
  if (pageReader === 'mock') adapter.queryEventLogsPage = queryEventLogsPage;
  const { resolver, fence } = resolverInternals(adapter);

  return {
    adapter,
    resolver,
    fence,
    hashes,
    readContractWithOptions,
    resolveContractDeployBlock,
    queryEventLogsPage,
    setLatestId(value: bigint) {
      latestId = value;
    },
    setStorageAddress(value: string) {
      storageAddress = value;
    },
    setAnchorHash(value: string) {
      anchorHash = value;
    },
  };
}

const UNNAMED = 'a graph without a name';

/** The creation events of graphs 1 to `highWater` without a name, except those in `named`. */
export function unnamedCreations(highWater: bigint, named: readonly bigint[]) {
  return Array.from({ length: Number(highWater) }, (_, index) => BigInt(index + 1))
    .filter((id) => !named.includes(id))
    .map((id) => ({ topics: [UNNAMED], data: id.toString() }));
}

export function historicalFixture(
  pages: ReadonlyArray<ReadonlyArray<bigint>> = [[42n]],
  scannedRegistryHighWater = CONTEXT_GRAPH_NAME_HASH_FAST_ENUMERATION_MAX_IDS + 1n,
  pageReader: 'mock' | 'real' = 'mock',
) {
  const base = fixture([], {}, pageReader);
  base.setLatestId(scannedRegistryHighWater);
  let headHash = `0x${'33'.repeat(32)}`;
  const provider = {
    getBlock: vi.fn(async (blockNumber: number) => ({ number: blockNumber, hash: headHash })),
  };
  const filter = { exactNameHash: NAME_HASH };
  const filterFactory = vi.fn(() => filter);
  const parseLog = vi.fn(({ data }: { data: string }) => ({
    name: 'ContextGraphCreated',
    args: { contextGraphId: BigInt(data), nameHash: NAME_HASH },
  }));
  const storage = {
    getAddress: vi.fn(async () => '0x00000000000000000000000000000000000000c6'),
    filters: { ContextGraphCreated: filterFactory },
    interface: { parseLog: (log: { topics: readonly string[]; data: string }) => log.topics[0] === UNNAMED
      ? { name: 'ContextGraphCreated', args: { contextGraphId: BigInt(log.data), nameHash: ethers.ZeroHash } }
      : parseLog(log) },
  };
  base.adapter.contracts = { contextGraphStorage: storage };
  const getNameHash = vi.fn(async () => NAME_HASH);
  base.adapter.rebindContract = vi.fn(() => ({
    getLatestContextGraphId: vi.fn(async (options?: { blockTag?: number }) => {
      if (options !== undefined) {
        expect(options.blockTag).toBeDefined();
        return scannedRegistryHighWater;
      }
      return base.readContractWithOptions(
        storage,
        'cgStorage.getLatestContextGraphId',
        'getLatestContextGraphId',
        [],
        {},
      );
    }),
    getNameHash,
  }));
  base.resolveContractDeployBlock.mockResolvedValue({
    fromBlock: 100,
    head: 100 + pages.length * 2 - 1,
    scanProviders: [{ provider, backendHead: 100 + pages.length * 2 - 1 }],
  });
  if (pageReader === 'mock') base.queryEventLogsPage.mockImplementation(async (...args: unknown[]) => {
    const lo = Number(args[2]);
    const pageIndex = Math.floor((lo - 100) / 2);
    // Without a name in the filter, the first page also has every other graph.
    const all = pageIndex === 0 && (filterFactory.mock.lastCall as unknown[] | undefined)?.[2] === null;
    return {
      logs: [
        ...(pages[pageIndex] ?? []).map((id) => ({ topics: [] as string[], data: id.toString() })),
        ...(all ? unnamedCreations(scannedRegistryHighWater, pages.flat()) : []),
      ],
      provider,
    };
  });
  return {
    ...base,
    filter,
    filterFactory,
    provider,
    parseLog,
    getNameHash,
    setHeadHash(value: string) { headHash = value; },
  };
}

export function callsForMethod(
  readContractWithOptions: ReturnType<typeof vi.fn>,
  method: string,
): unknown[][] {
  return readContractWithOptions.mock.calls.filter((call) => call[2] === method);
}
