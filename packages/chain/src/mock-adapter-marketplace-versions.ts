// SPDX-License-Identifier: Apache-2.0

/**
 * The marketplace contracts' versions on the mock adapter (`MarketplaceChain.getServiceSubscriptionsVersion` and
 * `getPublishingConvictionVersion`, marketplace.ts): the base class of `MockMarketplaceMethods`
 * (mock-adapter-marketplace.ts). It has a module of its own so that one stays within the line limit on source files.
 */

import { MockMarketplaceOperatorFeeMethods } from './mock-adapter-marketplace-operator-fee.js';

export abstract class MockMarketplaceVersionMethods extends MockMarketplaceOperatorFeeMethods {
  /** The first versions that let an account scheduled in full pay for services from its window's base. */
  async getServiceSubscriptionsVersion(): Promise<string> {
    return '1.4.0';
  }

  async getPublishingConvictionVersion(): Promise<string> {
    return '10.4.0';
  }
}
