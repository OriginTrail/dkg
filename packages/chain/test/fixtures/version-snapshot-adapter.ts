// SPDX-License-Identifier: Apache-2.0
import { EVMChainAdapter } from '../../src/evm-adapter.js';

const DEPLOYER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

function minimalConfig(finalityConfirmations = 1) {
  return {
    rpcUrl: 'http://127.0.0.1:59998',
    privateKey: DEPLOYER_PK,
    hubAddress: '0x0000000000000000000000000000000000000001',
    chainId: 'evm:31337',
    staticNetwork: false,
    finalityConfirmations,
  } as never;
}

export type Script = {
  /** The endpoint's current head height, or null when it cannot serve one. */
  blockNumber: number | null;
  /** When true, this endpoint fails chain-id validation (a wrong-chain RPC). */
  wrongChain?: boolean;
  /** When true, this endpoint never settles — the stalled-RPC case cancellation exists for. */
  stall?: boolean;
  /** Fail the first N head reads with `code` before serving `blockNumber` (transient-blip cases). */
  headFailures?: { count: number; code: string };
  /** Fail a numeric block-pinned contract call without making chain/head reads fail. */
  pinnedFailures?: { call: string; count: number; code: string };
  /** Override the canonical hash at the scripted head; null models a missing hash. */
  blockHash?: string | null;
  latestRoot: string | null;
  rootCount: bigint;
  author?: string | null;
  publisher?: string | null;
};

export const AUTHOR = `0x${'11'.repeat(20)}`;
export const PUBLISHER = `0x${'22'.repeat(20)}`;
export const KAS_ADDRESS = `0x${'33'.repeat(20)}`;

export function hashForBlock(blockNumber: number): string {
  return `0x${blockNumber.toString(16).padStart(64, '0')}`;
}

export function adapterOver(
  scripts: Script[],
  opts: { storageDeployed?: boolean; finalityConfirmations?: number } = {},
) {
  const reads: Array<{ provider: number; call: string; blockTag: unknown }> = [];
  const attempts: Array<{ provider: number; call: string; blockTag?: unknown }> = [];
  const providers = scripts.map((script, index) => ({
    __index: index,
    __script: script,
    async getNetwork() {
      attempts.push({ provider: index, call: 'getNetwork' });
      return { chainId: script.wrongChain ? 999n : 31337n };
    },
    async getBlock(tag: 'latest' | number) {
      attempts.push({ provider: index, call: 'getBlock', blockTag: tag });
      if (script.stall) return new Promise(() => {}) as never;
      if (tag === 'latest' && script.headFailures && script.headFailures.count > 0) {
        script.headFailures.count -= 1;
        throw Object.assign(new Error('scripted head-read failure'), { code: script.headFailures.code });
      }
      const headBlockNumber = script.blockNumber;
      if (headBlockNumber === null) throw Object.assign(new Error('no head view'), { code: 'NETWORK_ERROR' });
      const number = tag === 'latest' ? headBlockNumber : tag;
      return {
        number,
        hash: tag === 'latest' && script.blockHash !== undefined
          ? script.blockHash
          : hashForBlock(number),
      };
    },
  }));

  const validated: number[] = [];
  const adapter = new EVMChainAdapter(minimalConfig(opts.finalityConfirmations));
  type Provider = (typeof providers)[number];
  // Only the stubbed implementation needs access to private adapter internals.
  const a = adapter as unknown as {
    validatedRpcEndpoint(provider: Provider): unknown;
    initialized: boolean;
    init(): Promise<void>;
    providers: Provider[];
    contracts: { knowledgeAssetStorage?: { target: string } };
    rebindContract(contract: unknown, provider: Provider): object;
  };
  const endpointFor = a.validatedRpcEndpoint.bind(a);
  a.validatedRpcEndpoint = (provider: (typeof providers)[number]) => {
    // Observe the actual endpoint boundary. Dynamic-network mode still relies
    // on the snapshot's explicit fresh network comparison for chain identity.
    validated.push(provider.__index);
    return endpointFor(provider);
  };
  a.initialized = true;
  a.init = async () => {};
  const storage = { target: KAS_ADDRESS };
  a.contracts = { knowledgeAssetStorage: opts.storageDeployed === false ? undefined : storage };
  a.providers = providers;
  a.rebindContract = (_c: unknown, provider: (typeof providers)[number]) => {
    const record = (call: string, overrides: { blockTag?: unknown }) => {
      const read = { provider: provider.__index, call, blockTag: overrides?.blockTag };
      reads.push(read);
      attempts.push(read);
      const failure = provider.__script.pinnedFailures;
      if (failure?.call === call && failure.count > 0) {
        failure.count -= 1;
        throw Object.assign(new Error('RPC27 Unknown state for numeric block-pinned eth_call'), {
          code: failure.code,
        });
      }
    };
    return {
      async getLatestMerkleRoot(_kaId: bigint, o: { blockTag?: unknown }) {
        record('getLatestMerkleRoot', o);
        return provider.__script.latestRoot;
      },
      async getKnowledgeAssetUpdateContext(_kaId: bigint, o: { blockTag?: unknown }) {
        record('getKnowledgeAssetUpdateContext', o);
        return { merkleRootsCount: provider.__script.rootCount };
      },
      async getLatestMerkleRootAuthor(_kaId: bigint, o: { blockTag?: unknown }) {
        record('getLatestMerkleRootAuthor', o);
        return provider.__script.author === undefined ? AUTHOR : provider.__script.author;
      },
      async getLatestMerkleRootPublisher(_kaId: bigint, o: { blockTag?: unknown }) {
        record('getLatestMerkleRootPublisher', o);
        return provider.__script.publisher === undefined ? PUBLISHER : provider.__script.publisher;
      },
    };
  };
  return { adapter, reads, attempts, validated, providers, storage };
}
