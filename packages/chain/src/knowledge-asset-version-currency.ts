// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import type { ChainAdapter } from './chain-adapter.js';

export interface KnowledgeAssetVersionCurrencyRequest {
  readonly kaId: bigint;
  /** Number of roots written up to and including the version asked about. */
  readonly assertionVersion: bigint;
  readonly merkleRoot: Uint8Array;
  /** The publisher the caller read beside this root. */
  readonly publisherAddress: string;
  /** The oldest finalized block a view may show; absent when the caller cannot tell. */
  readonly minFinalizedBlock?: number;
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
 * below the caller's block, a caller without one, and a view with another
 * publisher for that root than the caller read all answer `unknown`.
 *
 * An update may keep both root and publisher, and land after the caller's block
 * but before its read. Then nothing the caller read differs from the older view.
 * So a view that agrees is checked against the version count at the chain's
 * head, which can only refuse. A higher count is a newer version. A lower one
 * comes from an endpoint that lags behind or from a reorg, and answers `unknown`.
 */
export async function resolveKnowledgeAssetVersionCurrency(
  chain: Pick<ChainAdapter, 'readKnowledgeAssetVersionSnapshot' | 'getMerkleRootCount'> | undefined,
  request: KnowledgeAssetVersionCurrencyRequest,
): Promise<KnowledgeAssetVersionCurrency> {
  const { kaId, assertionVersion, merkleRoot, publisherAddress, minFinalizedBlock, signal } = request;
  if (!chain?.readKnowledgeAssetVersionSnapshot || minFinalizedBlock === undefined) return 'unknown';
  let view: Awaited<ReturnType<typeof chain.readKnowledgeAssetVersionSnapshot>> = null;
  try {
    view = await chain.readKnowledgeAssetVersionSnapshot(kaId, { signal });
  } catch {
    // A view that cannot be read is no view.
  }
  signal?.throwIfAborted();
  if (!view || !(view.blockNumber >= minFinalizedBlock)) return 'unknown';
  if (
    view.rootCount !== assertionVersion
    || view.latestRoot.toLowerCase() !== ethers.hexlify(merkleRoot)
  ) return 'not-current';
  // An update may keep the root and change the publisher. The caller may not
  // know the block of its read, so nothing tells which of the two is older.
  if (view.latestPublisher.toLowerCase() !== publisherAddress.toLowerCase()) return 'unknown';
  let headCount: bigint | undefined;
  try {
    headCount = await chain.getMerkleRootCount?.(kaId, { signal });
  } catch {
    // A count that cannot be read excludes no newer version.
  }
  signal?.throwIfAborted();
  if (headCount === undefined || headCount < assertionVersion) return 'unknown';
  return headCount === assertionVersion ? 'current' : 'not-current';
}
