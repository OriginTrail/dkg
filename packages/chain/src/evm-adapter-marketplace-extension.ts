// SPDX-License-Identifier: Apache-2.0

/**
 * What became of a Knowledge Asset's lifetime extension whose answer was lost
 * (`MarketplaceChain.getKnowledgeAssetExtensionOutcome`, marketplace.ts), on the EVM adapter.
 */

import { ethers } from 'ethers';
import { numericChainIdOf } from './configured-chain-id.js';
import { MarketplaceMethods } from './evm-adapter-marketplace.js';
import type { KnowledgeAssetExtensionOutcome, SentKnowledgeAssetExtension } from './marketplace.js';

export class MarketplaceExtensionMethods extends MarketplaceMethods {
  /**
   * By its receipt while an endpoint has it. Without one, an endpoint that does not know the transaction proves
   * nothing, as another may still hold it; its nonce does. A second payment rests on this answer, so it takes the
   * chain's own `finalized` block and not `chain.finalityConfirmations`, by default the latest block, which can still
   * be replaced. One endpoint gives that block, the wallet's count and the asset's end epoch in it. An endpoint that
   * can't (down, or without that block or its state) says nothing, and no more does the read as a whole: `null`.
   */
  async getKnowledgeAssetExtensionOutcome(sent: SentKnowledgeAssetExtension): Promise<KnowledgeAssetExtensionOutcome> {
    await this.init();
    const { from, nonce } = ethers.Transaction.from(sent.signedTx);
    const receipts = await Promise.all(sent.txHashes.map((hash) => this.getTransactionReceiptWithFailover(hash)));
    const mined = receipts.find((receipt) => receipt?.status === 1);
    if (mined) {
      const epoch = await this.epochPaidIn(mined.blockNumber);
      return { mined: { hash: mined.hash, ...(epoch === undefined ? {} : { epoch }) } };
    }
    const expectedChainId = numericChainIdOf(this.chainId);
    const read = async (provider: ethers.JsonRpcProvider): Promise<number | null> => {
      if (expectedChainId !== undefined && BigInt((await provider.getNetwork()).chainId) !== expectedChainId) return null;
      const block = await provider.getBlock('finalized');
      // The count is the next nonce, so an equal one is still free.
      if (!block || (await provider.getTransactionCount(from!, block.number)) <= nonce) return null;
      return Number(await this.rebindContract(this.contracts.knowledgeAssetStorage!, provider).getEndEpoch(sent.kaId, { blockTag: block.number }));
    };
    const endEpoch = await this.readProviderRetryingNull('marketplace wallet nonce', (provider) => read(provider).catch(() => null)).catch(() => null);
    if (endEpoch === null) return null;
    // Moved, and no endpoint has a receipt any more: it was mined, in an epoch the chain cannot tell now.
    return endEpoch > sent.endEpoch && receipts.every((receipt) => receipt === null) ? { mined: { hash: sent.txHashes.at(-1)!, endEpoch } } : { never: true };
  }
}
