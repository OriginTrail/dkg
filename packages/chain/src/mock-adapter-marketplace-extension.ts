// SPDX-License-Identifier: Apache-2.0

/**
 * What became of a Knowledge Asset's extension on the mock adapter (`MarketplaceChain.getKnowledgeAssetExtensionOutcome`,
 * marketplace.ts): a base class of `MockMarketplaceMethods` (mock-adapter-marketplace.ts), in a module of its own so
 * that one stays within the line limit on source files.
 */

import type { KnowledgeAssetExtensionOptions, KnowledgeAssetExtensionOutcome, SentKnowledgeAssetExtension } from './marketplace.js';

export abstract class MockMarketplaceExtensionMethods {
  /** The extensions mined, by hash, and the epoch of each. */
  private readonly minedExtensions = new Map<string, number>();

  /** An extension signed: its sender's hook, then it is mined in `epoch`. */
  protected async recordExtension(
    kaId: bigint, endEpoch: bigint, { tokenAmount, hash, epoch }: { tokenAmount: bigint; hash: string; epoch: number }, opts?: KnowledgeAssetExtensionOptions,
  ): Promise<void> {
    await opts?.onBroadcast?.({
      kaId: String(kaId), endEpoch: Number(endEpoch), tokenAmount: String(tokenAmount), signedTx: `mock extension ${hash}`, txHashes: [hash],
    });
    this.minedExtensions.set(hash, epoch);
  }

  /** The mock mines an extension as it is sent: one it does not know can still be mined. */
  async getKnowledgeAssetExtensionOutcome(sent: SentKnowledgeAssetExtension): Promise<KnowledgeAssetExtensionOutcome> {
    const hash = sent.txHashes.find((h) => this.minedExtensions.has(h));
    return hash === undefined ? null : { mined: { hash, epoch: this.minedExtensions.get(hash)! } };
  }
}
