// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import type { ChainAdapter } from './chain-adapter.js';
import { confirmedStateBlockAtHead } from './evm-adapter-constants.js';

/**
 * How far the caller already knows the chain to be. A version view read later
 * may come from an endpoint that lags behind, so it has to reach that far too.
 */
export type KnowledgeAssetVersionBlockFloor =
  /** The newest block the caller saw. A view trails it by the adapter's confirmations. */
  | { readonly kind: 'observed-head'; readonly blockNumber: number }
  /** The block of an earlier version view. Its confirmations are taken off already. */
  | { readonly kind: 'finalized-observation'; readonly blockNumber: number };

export interface KnowledgeAssetVersionCurrencyRequest {
  readonly kaId: bigint;
  /** Number of roots written up to and including the version asked about. */
  readonly assertionVersion: bigint;
  readonly merkleRoot: Uint8Array;
  /** The publisher the caller read beside this root. */
  readonly publisherAddress: string;
  /** Absent when the caller knows nothing of the chain's height. */
  readonly blockFloor?: KnowledgeAssetVersionBlockFloor;
  readonly signal?: AbortSignal;
}

/** `unknown` is no evidence in either direction. */
export type KnowledgeAssetVersionCurrency = 'current' | 'not-current' | 'unknown';

/**
 * Whether the chain is at exactly this version of a KA with exactly this root.
 *
 * Only one view of both at one block can tell. With content A, then B, then A
 * again, a version count from an endpoint that lags behind makes the first
 * version look current beside a fresh root, and so does a whole view that is
 * older than what the caller has seen. An adapter without that view, a view
 * below the floor, a floor that cannot be placed, and a view with another
 * publisher for that root than the caller read all answer `unknown`.
 */
export async function resolveKnowledgeAssetVersionCurrency(
  chain: Pick<ChainAdapter, 'readKnowledgeAssetVersionSnapshot' | 'getFinalityConfirmations'> | undefined,
  request: KnowledgeAssetVersionCurrencyRequest,
): Promise<KnowledgeAssetVersionCurrency> {
  const { kaId, assertionVersion, merkleRoot, publisherAddress, blockFloor, signal } = request;
  const oldestBlock = chain && oldestUsableBlock(chain, blockFloor);
  if (!chain?.readKnowledgeAssetVersionSnapshot || oldestBlock === undefined) return 'unknown';
  let view: Awaited<ReturnType<typeof chain.readKnowledgeAssetVersionSnapshot>> = null;
  try {
    view = await chain.readKnowledgeAssetVersionSnapshot(kaId, { signal });
  } catch {
    // A view that cannot be read is no view.
  }
  signal?.throwIfAborted();
  if (!view || !(view.blockNumber >= oldestBlock)) return 'unknown';
  if (
    view.rootCount !== assertionVersion
    || view.latestRoot.toLowerCase() !== ethers.hexlify(merkleRoot)
  ) return 'not-current';
  // An update may keep the root and change the publisher. The caller may not
  // know the block of its read, so nothing tells which of the two is older.
  return view.latestPublisher.toLowerCase() === publisherAddress.toLowerCase() ? 'current' : 'unknown';
}

/** The oldest block a view may be pinned at, or `undefined` when that is not known. */
function oldestUsableBlock(
  chain: Pick<ChainAdapter, 'getFinalityConfirmations'>,
  floor: KnowledgeAssetVersionBlockFloor | undefined,
): number | undefined {
  if (floor?.kind !== 'observed-head') return floor?.blockNumber;
  const confirmations = chain.getFinalityConfirmations?.();
  if (confirmations === undefined) return undefined;
  return confirmedStateBlockAtHead(floor.blockNumber, confirmations) ?? undefined;
}
