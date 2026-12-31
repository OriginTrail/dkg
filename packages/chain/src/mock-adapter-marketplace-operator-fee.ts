// SPDX-License-Identifier: Apache-2.0

/**
 * A node's operator fee on the mock adapter (`MarketplaceChain.getOperatorFee`, marketplace.ts): the base class of
 * `MockMarketplaceMethods` (mock-adapter-marketplace.ts). It has a module of its own so that one stays within the
 * line limit on source files.
 */

import type { OperatorFee } from './marketplace.js';
import { MockMarketplaceExtensionMethods } from './mock-adapter-marketplace-extension.js';

export abstract class MockMarketplaceOperatorFeeMethods extends MockMarketplaceExtensionMethods {
  /** Every node's operator fee, every epoch: 10%. */
  async getOperatorFee(_identityId: bigint, _epoch: number): Promise<OperatorFee> {
    return { fee: 1_000n, max: 10_000n };
  }
}
