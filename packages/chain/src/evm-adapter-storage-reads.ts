// SPDX-License-Identifier: Apache-2.0

/**
 * Low-level on-chain storage read methods.
 *
 * Mixin holder extracted from evm-adapter.ts. `extends EVMChainAdapterBase`
 * for shared state (providers, signers, caches) reached via `this`. Bodies
 * are a 1:1 move — no behaviour change. Mixed into the concrete EVMChainAdapter
 * via applyMixins(); see evm-adapter.ts for the assembly.
 */

import { BATCHABLE_CONTRACT_VIEWS } from './evm-contract-view.js';
import { loadAbi } from './evm-adapter-abi.js';
import { EVMChainAdapterBase } from './evm-adapter-base.js';
import { Contract, ethers, type JsonRpcProvider } from 'ethers';
import type {
  ChainReadOptions,
  KnowledgeAssetUpdateContext,
  KnowledgeAssetVersionSnapshot,
} from './chain-adapter.js';
import {
  decodeKnowledgeAssetMerkleRootCount,
} from './evm-knowledge-asset-update-context.js';
import {
  decodeKnowledgeAssetChainViews, knowledgeAssetChainViewCalls, MAX_KNOWLEDGE_ASSETS_PER_CHAIN_VIEWS_READ,
  type KnowledgeAssetChainViews, type KnowledgeAssetChainViewsReader,
} from './evm-knowledge-asset-chain-views.js';
import { confirmedStateBlockAtHead } from './evm-adapter-constants.js';
import {
  KnowledgeAssetVersionSnapshotTrace,
  type KnowledgeAssetVersionSnapshotReadOptions,
} from './ka-version-snapshot-report.js';
import { isContractViewRetryable } from './rpc-failover-client.js';
import { readFirstProviderWithTransientRetry } from './rpc-provider-fallback.js';
import { readRpcTuple } from './rpc-read-lifecycle.js';
import { SealedEndpointMismatch } from './validated-rpc-endpoint.js';
import { activeRpcRequestAbortSignal, activeRpcRequestContext } from './rpc-request-transport.js';
import { withRpcUsageConsumer } from './rpc-usage.js';

/** One in-place retry per endpoint for transient transport blips before fallback. */
const VERSION_SNAPSHOT_TRANSIENT_RETRY_DELAY_MS = 250;

export { numericChainIdOf } from './configured-chain-id.js';

type StorageIdentity = { kind: 'receipt'; address: string } | { kind: 'live'; address: string; generation: number };

function storageFields(identity: StorageIdentity) {
  return { knowledgeAssetStorageAddress: identity.address, ...(identity.kind === 'receipt'
    ? { receiptPinned: true as const } : { knowledgeAssetStorageGeneration: identity.generation }) };
}

function storageIdentity(snapshot: KnowledgeAssetVersionSnapshot): StorageIdentity | undefined {
  const raw = snapshot.knowledgeAssetStorageAddress;
  if (typeof raw !== 'string' || !ethers.isAddress(raw)) return;
  const address = ethers.getAddress(raw).toLowerCase();
  const generation = snapshot.knowledgeAssetStorageGeneration;
  if (snapshot.receiptPinned === true && generation === undefined) return { kind: 'receipt', address };
  if (snapshot.receiptPinned === undefined && typeof generation === 'number' && Number.isSafeInteger(generation) && generation >= 0) {
    return { kind: 'live', address, generation };
  }
}

function sameStorage(a: StorageIdentity, b: StorageIdentity) {
  return a.address === b.address && (a.kind === 'receipt' ? b.kind === 'receipt' : b.kind === 'live' && a.generation === b.generation);
}

export class StorageReadMethods extends EVMChainAdapterBase implements KnowledgeAssetChainViewsReader {
  /** Select one binding lifetime for both snapshot acquisition and its currency check. */
  private async snapshotStoragePolicy(receiptStorageAddress?: string) {
    if (receiptStorageAddress !== undefined) {
      // A lifecycle can still point at A while its Hub is already advertising B.
      // The receipt proves which history to query, independently of the live cache.
      const address = ethers.getAddress(receiptStorageAddress).toLowerCase();
      return {
        identity: { kind: 'receipt' as const, address },
        current: () => address !== ethers.ZeroAddress,
        at: (provider: JsonRpcProvider) => new Contract(address, loadAbi('DKGKnowledgeAssets'), provider),
      };
    }
    await this.init();
    const kas = this.contracts.knowledgeAssetStorage;
    const address = this.knowledgeAssetStorageBindingAddress(kas);
    if (!kas || !address) return null;
    const generation = this.knowledgeAssetStorageBindingGeneration;
    return {
      identity: { kind: 'live' as const, address, generation },
      current: () => this.knowledgeAssetStorageBindingIsCurrent(kas, address, generation),
      at: (provider: JsonRpcProvider) => this.rebindContract(kas, provider),
    };
  }

  /** Preserve the first usable confirmed header, even if its hash is no longer current. */
  private async snapshotBlock(provider: JsonRpcProvider, signal: AbortSignal,
    step: (name: 'chain-id' | 'head-block' | 'pinned-block') => void = () => {}) {
    step('chain-id');
    try { await this.validatedRpcEndpoint(provider).providerForRequest({ chainId: this.chainId, sealed: false }); }
    catch (error) {
      if (error instanceof SealedEndpointMismatch) return null;
      throw error;
    }
    signal.throwIfAborted();
    step('head-block');
    const head = await withRpcUsageConsumer(
      'getBlock',
      () => provider.getBlock('latest'),
    );
    signal.throwIfAborted();
    if (head === null || !Number.isSafeInteger(head.number) || head.number < 0) return null;
    step('pinned-block');
    const blockNumber = confirmedStateBlockAtHead(
      head.number,
      this.finalityConfirmations,
    );
    if (blockNumber === null) return null;
    const block = blockNumber === head.number
      ? head
      : await withRpcUsageConsumer(
          'getBlock',
          () => provider.getBlock(blockNumber),
        );
    signal.throwIfAborted();
    if (block === null
      || block.number !== blockNumber
      || typeof block.hash !== 'string'
      || !ethers.isHexString(block.hash, 32)) return null;
    return { blockNumber, blockHash: block.hash.toLowerCase() };
  }

  // =====================================================================
  // KC views (V10 DKGKnowledgeAssets + ContextGraphStorage)
  // =====================================================================

  requireKCStorage(): Contract {
    const kas = this.contracts.knowledgeAssetStorage;
    if (!kas) {
      throw new Error(
        'DKGKnowledgeAssets not deployed in this Hub. ' +
        'V10 KC views require a Hub with DKGKnowledgeAssets registered.',
      );
    }
    return kas;
  }

  async getLatestMerkleRoot(kaId: bigint, options: ChainReadOptions = {}): Promise<Uint8Array> {
    await this.init();
    const kas = this.requireKCStorage();
    const rootHex: string = await this.readContractView(
      { contract: kas, ...BATCHABLE_CONTRACT_VIEWS.getLatestMerkleRoot },
      [kaId],
      { signal: options.signal },
    );
    return ethers.getBytes(rootHex);
  }

  async getKnowledgeAssetUpdateContext(
    kaId: bigint,
    options: ChainReadOptions = {},
  ): Promise<KnowledgeAssetUpdateContext> {
    await this.init();
    const kas = this.requireKCStorage();
    return this.readKnowledgeAssetUpdateContext(kas, kaId, options);
  }

  async getMerkleRootCount(kaId: bigint, options: ChainReadOptions = {}): Promise<bigint> {
    await this.init();
    const kas = this.requireKCStorage();
    const context = await this.readContractView(
      { contract: kas, ...BATCHABLE_CONTRACT_VIEWS.getKnowledgeAssetUpdateContext },
      [kaId],
      { signal: options.signal },
    );
    return decodeKnowledgeAssetMerkleRootCount(context, kaId);
  }

  /** See {@link KnowledgeAssetChainViewsReader}. Background work only, like every shared read. */
  async readKnowledgeAssetChainViews(
    kaIds: readonly bigint[],
    options: ChainReadOptions = {},
  ): Promise<ReadonlyMap<bigint, KnowledgeAssetChainViews> | undefined> {
    // A sealed recovery reads the graph of an asset in its own way.
    if (activeRpcRequestContext().recoveryLifecycle !== undefined) return undefined;
    await this.init();
    const contracts = { knowledgeAssets: this.requireKCStorage(), contextGraphs: this.requireContextGraphStorage() };
    const asked = kaIds.slice(0, MAX_KNOWLEDGE_ASSETS_PER_CHAIN_VIEWS_READ);
    const results = await this.backgroundReadBatching.aggregateAtBlock(
      () => knowledgeAssetChainViewCalls(contracts, asked),
      undefined,
      (multicall3, request) => this.readContractWith(multicall3, 'kas.chainViews aggregate3', request,
        { signal: options.signal, policy: 'watchdogPointRead' }),
    );
    return results && decodeKnowledgeAssetChainViews(contracts, asked, results);
  }

  /**
   * Read root, count and attribution from one endpoint at one pinned block.
   * Configured RPCs are ordered fallbacks (GH#3098): a complete primary view
   * returns immediately, without requiring unused backups to answer. Currency
   * is relative to that selected endpoint; caller receipt/version floors remain
   * necessary when an endpoint is behind known evidence.
   */
  async readKnowledgeAssetVersionSnapshot(
    kaId: bigint,
    options: KnowledgeAssetVersionSnapshotReadOptions = {},
  ): Promise<KnowledgeAssetVersionSnapshot | null> {
    if (options.signal?.aborted || activeRpcRequestAbortSignal()?.aborted) return null;
    const bindingPolicy = await this.snapshotStoragePolicy(options.receiptStorageAddress);
    if (options.signal?.aborted || activeRpcRequestAbortSignal()?.aborted) return null;
    // Observation only (see ka-version-snapshot-report.ts): `unavailable` and `noView` return
    // the same `null` and `established` the same view; the trace keeps which endpoint failed.
    const callerSignal = activeRpcRequestAbortSignal();
    const trace = new KnowledgeAssetVersionSnapshotTrace(this.providers, this.rpcUrls, {
      onUnavailable: options.onUnavailable,
      cancelled: () => options.signal?.aborted === true || callerSignal?.aborted === true,
    });
    if (!bindingPolicy) return trace.unavailable('no-storage-contract');
    const readOne = trace.observe(async (provider: JsonRpcProvider, signal: AbortSignal, step) => {
      signal.throwIfAborted();
      if (!bindingPolicy.current()) return null;
      const pinned = await this.snapshotBlock(provider, signal, step);
      if (!pinned) return null;
      const { blockNumber, blockHash } = pinned;
      step('pinned-read');
      const bound = bindingPolicy.at(provider);
      const at = { blockTag: blockNumber };
      const [latestRoot, context, latestAuthor, latestPublisher] = await readRpcTuple([
        () => bound.getLatestMerkleRoot(kaId, at) as Promise<string>,
        () => bound.getKnowledgeAssetUpdateContext(kaId, at),
        () => bound.getLatestMerkleRootAuthor(kaId, at) as Promise<string>,
        () => bound.getLatestMerkleRootPublisher(kaId, at) as Promise<string>,
      ]);
      signal.throwIfAborted();
      if (!latestRoot || !latestAuthor || !latestPublisher) return null;
      step('storage-binding');
      if (!bindingPolicy.current()) return null;
      return {
        knowledgeAssetId: kaId,
        latestRoot,
        rootCount: decodeKnowledgeAssetMerkleRootCount(context, kaId),
        latestAuthor,
        latestPublisher,
        blockNumber,
        blockHash,
        ...storageFields(bindingPolicy.identity),
      };
    });
    const view = await readFirstProviderWithTransientRetry(this.providers, readOne, {
      retryDelayMs: VERSION_SNAPSHOT_TRANSIENT_RETRY_DELAY_MS,
      isRetryable: isContractViewRetryable,
      signal: options.signal,
    });
    if (!view || options.signal?.aborted || activeRpcRequestAbortSignal()?.aborted) return trace.noView();
    return bindingPolicy.current() ? trace.established(view) : trace.unavailable('storage-binding-changed');
  }

  async knowledgeAssetVersionSnapshotIsCurrent(
    kaId: bigint,
    snapshot: KnowledgeAssetVersionSnapshot,
    options: KnowledgeAssetVersionSnapshotReadOptions = {},
  ): Promise<boolean> {
    options.signal?.throwIfAborted();
    activeRpcRequestAbortSignal()?.throwIfAborted();
    const snapshotBlockHash = snapshot.blockHash;
    const binding = storageIdentity(snapshot);
    if (snapshot.knowledgeAssetId !== kaId
      || !Number.isSafeInteger(snapshot.blockNumber)
      || snapshot.blockNumber < 0
      || typeof snapshotBlockHash !== 'string'
      || !ethers.isHexString(snapshotBlockHash, 32)
      || !binding) return false;

    const bindingPolicy = await this.snapshotStoragePolicy(options.receiptStorageAddress);
    options.signal?.throwIfAborted();
    activeRpcRequestAbortSignal()?.throwIfAborted();
    if (!bindingPolicy || !sameStorage(binding, bindingPolicy.identity)) return false;
    const current = bindingPolicy.current;
    if (!current()) return false;

    const readOne = async (provider: JsonRpcProvider, signal: AbortSignal) => {
      signal.throwIfAborted();
      if (!current()) return null;
      return this.snapshotBlock(provider, signal);
    };
    const view = await readFirstProviderWithTransientRetry(this.providers, readOne, {
      retryDelayMs: VERSION_SNAPSHOT_TRANSIENT_RETRY_DELAY_MS,
      isRetryable: isContractViewRetryable,
      signal: options.signal,
    });
    options.signal?.throwIfAborted();
    activeRpcRequestAbortSignal()?.throwIfAborted();
    if (!view) return false;
    // A usable primary header that differs is a negative verdict, not a reason
    // to search the fallbacks for an endpoint matching an older snapshot.
    return view.blockNumber === snapshot.blockNumber
      && view.blockHash === snapshotBlockHash.toLowerCase()
      && current();
  }

  async getMerkleLeafCount(kaId: bigint): Promise<number> {
    await this.init();
    const kas = this.requireKCStorage();
    const count: bigint = BigInt(await this.readContract(
      kas, 'kas.getMerkleLeafCount', 'getMerkleLeafCount', kaId,
    ));
    return Number(count);
  }

  async getCatalogRoot(kaId: bigint): Promise<Uint8Array> {
    await this.init();
    const kas = this.requireKCStorage();
    const rootHex: string = await this.readContract(
      kas, 'kas.getCatalogRoot', 'getCatalogRoot', kaId,
    );
    return ethers.getBytes(rootHex);
  }

  async getCatalogLeafCount(kaId: bigint): Promise<number> {
    await this.init();
    const kas = this.requireKCStorage();
    const count: bigint = BigInt(await this.readContract(
      kas, 'kas.getCatalogLeafCount', 'getCatalogLeafCount', kaId,
    ));
    return Number(count);
  }

  async getLatestMerkleRootPublisher(
    kaId: bigint,
    options: ChainReadOptions = {},
  ): Promise<string> {
    await this.init();
    const kas = this.requireKCStorage();
    const publisher: string = await this.readContractView(
      { contract: kas, ...BATCHABLE_CONTRACT_VIEWS.getLatestMerkleRootPublisher },
      [kaId],
      { signal: options.signal },
    );
    return publisher;
  }

  async getLatestMerkleRootAuthor(kaId: bigint): Promise<string> {
    await this.init();
    const kas = this.requireKCStorage();
    const author: string = await this.readContractView(
      { contract: kas, ...BATCHABLE_CONTRACT_VIEWS.getLatestMerkleRootAuthor },
      [kaId],
    );
    return author;
  }

  async getKnowledgeAssetVersionAuthor(kaId: bigint, version: bigint): Promise<string> {
    await this.init();
    return this.readContract<string>(
      this.requireKCStorage(), 'kas.getMerkleRootAuthorByIndex', 'getMerkleRootAuthorByIndex', kaId, version - 1n,
    );
  }
}
