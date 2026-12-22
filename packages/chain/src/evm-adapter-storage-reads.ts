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
import { numericChainIdOf } from './configured-chain-id.js';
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

export class StorageReadMethods extends EVMChainAdapterBase {
  /** Select one binding lifetime for both snapshot acquisition and its currency check. */
  private async snapshotStoragePolicy() {
    if (activeRpcRequestContext().expectedChainId !== undefined) {
      const at = (provider: JsonRpcProvider, height: number) => this.sealedStorageAt(provider, height);
      return {
        available: true, generation: this.knowledgeAssetStorageBindingGeneration, expectedChainId: undefined,
        current: () => true, at,
        addressOf: (contract: Contract) => this.knowledgeAssetStorageBindingAddress(contract),
        addressAt: async (provider: JsonRpcProvider, height: number) =>
          this.knowledgeAssetStorageBindingAddress(await at(provider, height)),
      };
    }
    await this.init();
    const kas = this.contracts.knowledgeAssetStorage;
    const address = this.knowledgeAssetStorageBindingAddress(kas);
    const generation = this.knowledgeAssetStorageBindingGeneration;
    return {
      available: address !== undefined, generation, expectedChainId: numericChainIdOf(this.chainId),
      current: (expected = address, revision = generation) => address === expected && revision === generation
        && this.knowledgeAssetStorageBindingIsCurrent(kas, address, generation),
      at: (provider: JsonRpcProvider) => this.rebindContract(kas as Contract, provider),
      addressAt: () => address, addressOf: () => address,
    };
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
    const bindingPolicy = await this.snapshotStoragePolicy();
    if (options.signal?.aborted || activeRpcRequestAbortSignal()?.aborted) return null;
    // Observation only (see ka-version-snapshot-report.ts): `unavailable` and `noView` return
    // the same `null` and `established` the same view; the trace keeps which endpoint failed.
    const callerSignal = activeRpcRequestAbortSignal();
    const trace = new KnowledgeAssetVersionSnapshotTrace(this.providers, this.rpcUrls, {
      onUnavailable: options.onUnavailable,
      cancelled: () => options.signal?.aborted === true || callerSignal?.aborted === true,
    });
    if (!bindingPolicy.available) return trace.unavailable('no-storage-contract');
    const readOne = trace.observe(async (provider: JsonRpcProvider, signal: AbortSignal, step) => {
      signal.throwIfAborted();
      if (!bindingPolicy.current()) return null;
      step('chain-id');
      // r15 (3814317260) / r17 (3814893080) — every endpoint must prove it is THIS chain before its
      // view is eligible; a configured wrong-chain RPC must not supply a durable version decision.
      //
      // The endpoint's cached static validation is NOT sufficient here: it returns
      // immediately when no static chain id is configured, which is exactly the supported
      // `staticNetwork: false` mode — so relying on it alone made this check a no-op in the mode
      // most deployments use. The identity is therefore compared explicitly, against the chain id
      // this adapter was configured with, on every endpoint.
      try { await this.validatedRpcEndpoint(provider).providerForRequest(); }
      catch (error) {
        if (error instanceof SealedEndpointMismatch) return null;
        throw error;
      }
      signal.throwIfAborted();
      const expectedChainId = bindingPolicy.expectedChainId;
      if (expectedChainId !== undefined) {
        const network = await provider.getNetwork();
        if (BigInt(network.chainId) !== expectedChainId) return null;
      }
      signal.throwIfAborted();
      step('head-block');
      // Use the same operator-selected confirmation depth as the receipt proof. The receipt block
      // itself is confirmation 1, so finalityConfirmations=1 pins this coherent version view to
      // the current head. Larger values pin head-depth+1. Using the RPC-specific `finalized` tag
      // here made one-block receipt finality ineffective because named-KA recovery still waited
      // many minutes for the endpoint's consensus finality marker to advance.
      // Share confirmation arithmetic with the finality resolver while keeping
      // this endpoint's exact numbered block/hash as the snapshot anchor.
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
      step('pinned-read');
      const bound = await bindingPolicy.at(provider, blockNumber);
      const storageAddress = bindingPolicy.addressOf(bound);
      if (!storageAddress) return null;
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
        blockHash: block.hash.toLowerCase(),
        knowledgeAssetStorageAddress: storageAddress,
        knowledgeAssetStorageGeneration: bindingPolicy.generation,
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
    options: ChainReadOptions = {},
  ): Promise<boolean> {
    options.signal?.throwIfAborted();
    activeRpcRequestAbortSignal()?.throwIfAborted();
    const snapshotBlockHash = snapshot.blockHash;
    const snapshotStorageAddress = snapshot.knowledgeAssetStorageAddress;
    const snapshotStorageGeneration = snapshot.knowledgeAssetStorageGeneration;
    if (snapshot.knowledgeAssetId !== kaId
      || !Number.isSafeInteger(snapshot.blockNumber)
      || snapshot.blockNumber < 0
      || typeof snapshotBlockHash !== 'string'
      || !ethers.isHexString(snapshotBlockHash, 32)
      || typeof snapshotStorageAddress !== 'string'
      || !ethers.isAddress(snapshotStorageAddress)
      || !Number.isSafeInteger(snapshotStorageGeneration)
      || snapshotStorageGeneration! < 0) return false;

    const bindingPolicy = await this.snapshotStoragePolicy();
    options.signal?.throwIfAborted();
    activeRpcRequestAbortSignal()?.throwIfAborted();
    const expectedAddress = ethers.getAddress(snapshotStorageAddress).toLowerCase();
    const current = () => bindingPolicy.current(expectedAddress, snapshotStorageGeneration);
    if (!current()) return false;

    const readOne = async (provider: JsonRpcProvider, signal: AbortSignal) => {
      signal.throwIfAborted();
      if (!current()) return null;
      try { await this.validatedRpcEndpoint(provider).providerForRequest(); }
      catch (error) {
        if (error instanceof SealedEndpointMismatch) return null;
        throw error;
      }
      signal.throwIfAborted();
      const expectedChainId = bindingPolicy.expectedChainId;
      if (expectedChainId !== undefined) {
        const network = await provider.getNetwork();
        if (BigInt(network.chainId) !== expectedChainId) return null;
      }
      signal.throwIfAborted();
      const head = await withRpcUsageConsumer(
        'getBlock',
        () => provider.getBlock('latest'),
      );
      signal.throwIfAborted();
      if (head === null || !Number.isSafeInteger(head.number) || head.number < 0) return null;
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
      const binding = await bindingPolicy.addressAt(provider, blockNumber);
      return { blockNumber, blockHash: block.hash.toLowerCase(), binding };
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
      && view.binding === expectedAddress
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
}
