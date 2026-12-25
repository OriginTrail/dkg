// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import { EVMChainAdapter, type EVMAdapterConfig } from '../src/evm-adapter.js';
import { MockChainAdapter } from '../src/mock-adapter.js';
import type { ContractViewDescriptor } from '../src/evm-contract-view.js';

const TEST_PRIVATE_KEY =
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

function minimalConfig(): EVMAdapterConfig {
  return {
    rpcUrl: 'http://127.0.0.1:59998',
    privateKey: TEST_PRIVATE_KEY,
    hubAddress: '0x0000000000000000000000000000000000000001',
    chainId: 'evm:31337',
    staticNetwork: false,
  };
}

function adapterWithUpdateContext(response: unknown): {
  adapter: EVMChainAdapter;
  calls: unknown[][];
  storage: object;
} {
  const adapter = new EVMChainAdapter(minimalConfig());
  const mutable = adapter as unknown as {
    init: () => Promise<void>;
    contracts: { knowledgeAssetStorage: object };
    readContractView: (...args: unknown[]) => Promise<unknown>;
  };
  const storage = {};
  const calls: unknown[][] = [];
  mutable.init = async () => undefined;
  mutable.contracts.knowledgeAssetStorage = storage;
  mutable.readContractView = async (...args: unknown[]) => {
    calls.push(args);
    return response;
  };
  return { adapter, calls, storage };
}

describe('EVMChainAdapter KA scalar update context', () => {
  it('returns the typed descriptor through one abortable canonical RPC read', async () => {
    const response = Object.assign(
      [3n, 41n, 12_345n, 500n, 99n, false, 77n],
      {
        // Ethers exposes named aliases, but the ABI positions remain the
        // source of truth and aliases cannot override them.
        merkleRootsCount: 999n,
        byteSize: false,
        endEpoch: 999n,
      },
    );
    const { adapter, calls, storage } = adapterWithUpdateContext(response);
    const controller = new AbortController();

    await expect(adapter.getKnowledgeAssetUpdateContext(42n, {
      signal: controller.signal,
    })).resolves.toEqual({
      merkleRootsCount: 3n,
      minted: 41n,
      byteSize: 12_345n,
      endEpoch: 500n,
      tokenAmount: 99n,
      isImmutable: false,
      merkleLeafCount: 77,
    });

    expect(calls).toEqual([[
      { contract: storage, label: 'kas.getKnowledgeAssetUpdateContext',
        method: 'getKnowledgeAssetUpdateContext', batchable: true },
      [42n],
      { signal: controller.signal },
    ]]);
  });

  it('decodes positional tuples without downcasting bytes or dropping known zeros', async () => {
    const aboveSafeIntegerBytes = BigInt(Number.MAX_SAFE_INTEGER) + 123n;
    const { adapter } = adapterWithUpdateContext([
      9n, 0n, aboveSafeIntegerBytes, 0n, 0n, false, 0n,
    ]);

    await expect(adapter.getKnowledgeAssetUpdateContext(7n)).resolves.toEqual({
      merkleRootsCount: 9n,
      minted: 0n,
      byteSize: aboveSafeIntegerBytes,
      endEpoch: 0n,
      tokenAmount: 0n,
      isImmutable: false,
      merkleLeafCount: 0,
    });
  });

  it('preserves getMerkleRootCount as a single cancellable scalar read', async () => {
    const { adapter, calls } = adapterWithUpdateContext([11n]);
    const controller = new AbortController();

    await expect(adapter.getMerkleRootCount(8n, {
      signal: controller.signal,
    })).resolves.toBe(11n);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.[2]).toEqual({ signal: controller.signal });
  });

  it.each([0n, 99n])('sizes marginal growth from current token amount %s', async (currentTokenAmount) => {
    const response = Object.assign(
      [3n, 41n, 100n, 10n, currentTokenAmount, false, 77n],
      {
        merkleRootsCount: 999n,
        byteSize: false,
        endEpoch: 999n,
      },
    );
    const { adapter, storage } = adapterWithUpdateContext(response);
    const chronos = {};
    const askStorage = {};
    const calls: string[] = [];
    const mutable = adapter as unknown as {
      contracts: {
        knowledgeAssetStorage: object;
        chronos: object;
        askStorage: object;
      };
      readContractView: (
        view: ContractViewDescriptor,
        args: readonly unknown[],
        options?: unknown,
      ) => Promise<unknown>;
    };
    mutable.contracts.knowledgeAssetStorage = storage;
    mutable.contracts.chronos = chronos;
    mutable.contracts.askStorage = askStorage;
    mutable.readContractView = async ({ label }) => {
      calls.push(label);
      if (label === 'kas.getKnowledgeAssetUpdateContext') return response;
      if (label === 'chronos.getCurrentEpoch') return 5n;
      if (label === 'askStorage.getStakeWeightedAverageAsk') return 1_024n;
      throw new Error(`Unexpected contract read: ${label}`);
    };

    await expect(adapter.computeUpdateNewTokenAmount({
      kaId: 42n,
      newByteSize: 101n,
      currentTokenAmount,
    })).resolves.toBe(currentTokenAmount + 5n);
    expect(calls).toEqual([
      'kas.getKnowledgeAssetUpdateContext',
      'chronos.getCurrentEpoch',
      'askStorage.getStakeWeightedAverageAsk',
    ]);
  });

  // KnowledgeAssetsLifecycle._validateTokenAmount: the growth costs
  // floor(ask * bytes * epochs / 1024), and an extra payment of zero is refused.
  // Here a byte costs a quarter of the smallest unit (ask 128, two epochs left).
  it.each([
    { grownBy: 1n, extra: 1n },
    { grownBy: 3n, extra: 1n },
    { grownBy: 4n, extra: 1n },
    { grownBy: 7n, extra: 1n },
    { grownBy: 8n, extra: 2n },
  ])('quotes the least extra payment the contract takes for growth by $grownBy bytes', async ({ grownBy, extra }) => {
    const { adapter } = adapterWithUpdateContext(undefined);
    const mutable = adapter as unknown as {
      contracts: { chronos: object; askStorage: object };
      readContractView: (view: ContractViewDescriptor) => Promise<unknown>;
    };
    mutable.contracts.chronos = {};
    mutable.contracts.askStorage = {};
    mutable.readContractView = async ({ label }) => {
      if (label === 'kas.getKnowledgeAssetUpdateContext') return [3n, 1n, 100n, 7n, 99n, false, 77n];
      if (label === 'chronos.getCurrentEpoch') return 5n;
      if (label === 'askStorage.getStakeWeightedAverageAsk') return 128n;
      throw new Error(`Unexpected contract read: ${label}`);
    };

    await expect(adapter.computeUpdateNewTokenAmount({
      kaId: 42n, newByteSize: 100n + grownBy, currentTokenAmount: 99n,
    })).resolves.toBe(99n + extra);
  });

  it.each([0n, 99n])('carries token amount %s without a Chronos read for metadata-only updates', async (currentTokenAmount) => {
    const response = [3n, 41n, 100n, 10n, currentTokenAmount, false, 77n];
    const { adapter, storage } = adapterWithUpdateContext(response);
    const calls: string[] = [];
    const mutable = adapter as unknown as {
      contracts: {
        knowledgeAssetStorage: object;
        chronos: object;
      };
      readContractView: (
        view: ContractViewDescriptor,
      ) => Promise<unknown>;
    };
    mutable.contracts.knowledgeAssetStorage = storage;
    mutable.contracts.chronos = {};
    mutable.readContractView = async ({ label }) => {
      calls.push(label);
      if (label === 'kas.getKnowledgeAssetUpdateContext') return response;
      throw new Error(`Unexpected contract read: ${label}`);
    };

    await expect(adapter.computeUpdateNewTokenAmount({
      kaId: 42n,
      newByteSize: 100n,
      currentTokenAmount,
    })).resolves.toBe(currentTokenAmount);
    expect(calls).toEqual(['kas.getKnowledgeAssetUpdateContext']);
  });

  it.each([-1n, 1n << 256n])('rejects an out-of-range cumulative update amount %s', async (currentTokenAmount) => {
    const { adapter } = adapterWithUpdateContext([1n, 1n, 100n, 10n, 0n, false, 1n]);
    await expect(adapter.computeUpdateNewTokenAmount({ kaId: 1n, newByteSize: 100n, currentTokenAmount }))
      .rejects.toThrow('tokenAmount must fit in uint256');
  });

  it('rejects boolean values in uint tuple positions', async () => {
    const { adapter } = adapterWithUpdateContext([
      1n, 1n, false, 10n, 1n, false, 1n,
    ]);

    await expect(adapter.getKnowledgeAssetUpdateContext(405n))
      .rejects.toThrow('Invalid byteSize in update context for KA 405');
  });

  it('fails closed when a required sizing field is absent', async () => {
    const { adapter } = adapterWithUpdateContext([
      1n, 1n, 100n, 10n, 1n, false,
    ]);

    await expect(adapter.getKnowledgeAssetUpdateContext(404n))
      .rejects.toThrow('Missing merkleLeafCount in update context for KA 404');
  });

  it('fails closed with a field-specific error for an invalid numeric scalar', async () => {
    const { adapter } = adapterWithUpdateContext([
      1n, 1n, { malformed: true }, 10n, 1n, false, 8n,
    ]);

    await expect(adapter.getKnowledgeAssetUpdateContext(405n))
      .rejects.toThrow('Invalid byteSize in update context for KA 405');
  });
});

describe('MockChainAdapter KA scalar update context', () => {
  it('initializes the legacy V8 scalar context without changing its defaults', async () => {
    const adapter = new MockChainAdapter();
    await adapter.createKnowledgeAsset({
      merkleRoot: new Uint8Array(32).fill(0x11),
      knowledgeAssetsCount: 4,
      signatures: [],
    });

    await expect(adapter.getKnowledgeAssetUpdateContext(1n)).resolves.toEqual({
      merkleRootsCount: 1n,
      minted: 4n,
      byteSize: 0n,
      endEpoch: 2n,
      tokenAmount: 0n,
      isImmutable: false,
      merkleLeafCount: 0,
    });
  });

  it('the coherent snapshot reports the block the CURRENT version was written at [r21]', async () => {
    // 🔴 3816664744 — the snapshot returned a constant block 1 alongside an up-to-date root and
    // count, so a recovered materialization carried an ordering block from a different point in
    // mock-chain history than the state it described. Create in one block, update in a later one:
    // the snapshot must move with the version, not stay pinned to the creation.
    const adapter = new MockChainAdapter();
    await adapter.createKnowledgeAsset({
      merkleRoot: new Uint8Array(32).fill(0x11),
      knowledgeAssetsCount: 1,
      signatures: [],
    });
    const created = await adapter.readKnowledgeAssetVersionSnapshot(1n);

    // The mock advances blocks explicitly, so this is what "updated in a LATER block" means here.
    adapter.advanceBlock();
    await adapter.updateKnowledgeAsset({
      kaId: 1n,
      newMerkleRoot: new Uint8Array(32).fill(0x22),
      signatures: [],
    } as never);
    const updated = await adapter.readKnowledgeAssetVersionSnapshot(1n);

    // The root moved, and so did the block that orders it.
    expect(updated?.latestRoot).not.toBe(created?.latestRoot);
    expect(updated!.blockNumber).toBeGreaterThan(created!.blockNumber);
  });

  it('initializes fixture registration through the grouped scalar context', async () => {
    const adapter = new MockChainAdapter();
    adapter.__registerKC({
      kaId: 55n,
      contextGraphId: 7n,
      merkleRootHex: `0x${'22'.repeat(32)}`,
      chunks: [
        { chunkId: 0n, chunk: `0x${'33'.repeat(32)}` },
        { chunkId: 1n, chunk: `0x${'44'.repeat(32)}` },
      ],
      merkleLeafCount: 9,
      byteSize: 8_192n,
      startEpoch: 3n,
      endEpoch: 8n,
      tokenAmount: 123n,
    });

    await expect(adapter.getKnowledgeAssetUpdateContext(55n)).resolves.toEqual({
      merkleRootsCount: 1n,
      minted: 1n,
      byteSize: 8_192n,
      endEpoch: 8n,
      tokenAmount: 123n,
      isImmutable: false,
      merkleLeafCount: 9,
    });
  });

  it('restates the current version, bytes and leaves after growth and shrink updates', async () => {
    const adapter = new MockChainAdapter();
    await adapter.ensureProfile();
    const signature = { r: new Uint8Array(32), vs: new Uint8Array(32) };
    const result = await adapter.createKnowledgeAssets({
      publishOperationId: 'update-context-test',
      contextGraphId: 5n,
      merkleRoot: new Uint8Array(32).fill(0xab),
      knowledgeAssetsAmount: 3,
      byteSize: 12_345n,
      epochs: 2,
      tokenAmount: 99n,
      isImmutable: false,
      merkleLeafCount: 77,
      publisherNodeIdentityId: 1n,
      author: {
        address: adapter.signerAddress,
        signature,
        schemeVersion: 1,
      },
      ackSignatures: [{ identityId: 1n, ...signature }],
    });

    const update = async (byteSize: bigint, merkleLeafCount: number, tokenAmount: bigint) => {
      await adapter.updateKnowledgeCollectionV10({
        kaId: result.batchId,
        newMerkleRoot: new Uint8Array(32).fill(merkleLeafCount),
        newByteSize: byteSize,
        newMerkleLeafCount: merkleLeafCount,
        newTokenAmount: tokenAmount,
        authorAddress: adapter.signerAddress,
        authorR: new Uint8Array(32),
        authorVS: new Uint8Array(32),
      });
    };
    await update(20_000n, 100, 101n);
    await update(4_096n, 25, 102n);

    await expect(adapter.getKnowledgeAssetUpdateContext(result.batchId)).resolves.toEqual({
      merkleRootsCount: 3n,
      minted: 1n,
      byteSize: 4_096n,
      endEpoch: 3n,
      tokenAmount: 102n,
      isImmutable: false,
      merkleLeafCount: 25,
    });
  });
});
