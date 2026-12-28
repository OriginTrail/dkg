// SPDX-License-Identifier: Apache-2.0
import {
  hashQueryInferenceReceipt, hashServiceRequest,
  type LandedGroup, type MarketplaceChainAdapter, type MarketplaceDomain,
} from '@origintrail-official/dkg-chain';
import type { BuyerLedger } from './buyer-ledger.js';
import type { KeptReceipt } from './gateway-book.js';
import { receiptFromWire, requestFromWire } from './wire.js';

export async function migrateReceipts(
  ledger: BuyerLedger, chain: MarketplaceChainAdapter,
  receipts: readonly KeptReceipt[], current: MarketplaceDomain,
  landed: readonly LandedGroup[] = [], used?: Set<string>,
): Promise<ReadonlyMap<string, string>> {
  const missing = receipts.filter(r => !r.receiptDigest);
  const digests = new Map<string, string>();
  if (!missing.length) return digests;
  const apply = (domain: MarketplaceDomain) => {
    for (const r of missing) {
      if (digests.has(r.callId) || hashServiceRequest(domain, requestFromWire(r.request)) !== r.callId) continue;
      digests.set(r.callId, hashQueryInferenceReceipt(domain, receiptFromWire(r.receipt)));
    }
  };
  apply(current);
  // A nonce alone cannot match a group. Older imported journals can have
  // spent nonces without any corresponding landing history.
  const candidates = missing.filter(r => used?.has(r.callId) && landed.some(g =>
    g.seller.toString() === r.seller && g.budgetIndex === r.budgetIndex));
  const unresolved = () => candidates.some(r => !digests.has(r.callId));
  try {
    if (unresolved() && chain.marketplaceDomainHistory) {
      for await (const domain of chain.marketplaceDomainHistory(landed.map(group => group.blockNumber))) {
        apply(domain);
        if (!unresolved()) break;
      }
    }
  } finally {
    // Keep verified progress even when a provider fails part-way through.
    await ledger.saveReceiptDigests(digests);
  }
  // Keep the journal for a later attempt rather than compacting a false mismatch.
  if (unresolved()) throw new Error('Could not verify the historical signing domain for a used marketplace receipt');
  return digests;
}
