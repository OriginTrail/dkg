// SPDX-License-Identifier: Apache-2.0

import { numericChainIdOf } from './configured-chain-id.js';
import { BUYER_SCAN_PAGE_BLOCKS } from './evm-adapter-constants.js';
import { IncrementalEventScan, type EventScanFile } from './incremental-event-scan.js';

/**
 * A grant as its `BuyerAdded` tells it: the account, the account's grant nonce it consumed (both in decimal, as a
 * file holds them), and the digest of the terms signed.
 */
export interface BuyerGrantAdded {
  readonly accountId: string;
  readonly nonce: string;
  readonly digest: string;
}

function isBuyerGrantAdded(value: unknown): value is BuyerGrantAdded {
  const { accountId, nonce, digest } = (value ?? {}) as Partial<Record<keyof BuyerGrantAdded, unknown>>;
  const isDecimal = (text: unknown) => typeof text === 'string' && /^\d+$/.test(text);
  return isDecimal(accountId) && isDecimal(nonce) && typeof digest === 'string' && /^0x[0-9a-f]{64}$/i.test(digest);
}

const LOCAL_CHAIN_ID = 31_337n;

/**
 * The `BuyerAdded` scan behind the marketplace's `listBuyerAccounts` and `grantDigest`, one per adapter. It is kept
 * per chain, `ServiceSubscriptions` address and buyer, and in `file`, if there is one, between runs of the node.
 */
export function createBuyerGrantScan(chainId: string, file?: EventScanFile): IncrementalEventScan<BuyerGrantAdded> {
  return new IncrementalEventScan<BuyerGrantAdded>({
    pageBlocks: BUYER_SCAN_PAGE_BLOCKS,
    // Every read repeats the last page. A reorg deeper than these 10,000 blocks, which are half an hour on Base and
    // half a day on Gnosis, is not realistic, and would leave a wrong grant in the file until the file is deleted.
    tailBlocks: BUYER_SCAN_PAGE_BLOCKS,
    idOf: ({ accountId, nonce }) => `${accountId}:${nonce}`,
    // A local test chain can start over with the same contracts at the same addresses, and has the same id every time.
    ...(file && numericChainIdOf(chainId) !== LOCAL_CHAIN_ID ? { saved: { file, isItem: isBuyerGrantAdded } } : {}),
  });
}
