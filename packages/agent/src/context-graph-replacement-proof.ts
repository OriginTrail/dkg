// SPDX-License-Identifier: Apache-2.0
import { ContextGraphLiveAuthorityUnsupportedError, type ChainAdapter } from '@origintrail-official/dkg-chain';
import type { ContextGraphStorageDiscoveryRecord } from './context-graph-storage-discovery.js';

/** A shorter fork needs the exact page row at its canonical hash, matching
 * authority and finality. An incapable RPC must not strand subsequent slots. */
export async function proveContextGraphReplacement(
  chain: ChainAdapter, record: ContextGraphStorageDiscoveryRecord, blockHash: string, signal?: AbortSignal,
): Promise<'replace' | 'defer' | 'retry-on-refresh'> {
  signal?.throwIfAborted();
  if (!chain.getContextGraphAuthoritySnapshot || !chain.isReceiptBlockFinalAndCanonical
    || !chain.readCanonicalContextGraphStorageEntry) return 'retry-on-refresh';
  try {
    const id = BigInt(record.contextGraphId);
    const proof = await chain.getContextGraphAuthoritySnapshot(id, { signal });
    signal?.throwIfAborted();
    const pinned = await chain.readCanonicalContextGraphStorageEntry(id, blockHash, signal);
    signal?.throwIfAborted();
    if (!pinned || pinned.contextGraphId !== record.contextGraphId || pinned.createdAt !== record.createdAt
      || pinned.owner !== record.owner || pinned.active !== record.active || pinned.publishAuthority !== record.publishAuthority
      || pinned.nameHash !== record.nameHash || pinned.accessPolicy !== record.accessPolicy
      || pinned.publishPolicy !== record.publishPolicy) return 'defer';
    const name = record.nameHash ?? '0x' + '0'.repeat(64);
    // The authority change height can precede the page anchor.
    if (!proof || proof.contextGraphId !== record.contextGraphId || proof.nameHash.toLowerCase() !== name.toLowerCase()
      || proof.accessPolicy !== record.accessPolicy) return 'defer';
    const final = await chain.isReceiptBlockFinalAndCanonical({ blockNumber: record.observedAtBlock, blockHash }, { signal });
    signal?.throwIfAborted();
    return final ? 'replace' : 'defer';
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof ContextGraphLiveAuthorityUnsupportedError) return 'retry-on-refresh';
    throw error;
  }
}

/** An RPC which lags the saved height cannot establish a different hash.
 * Reuse the previous-height read for every slot of one enumeration page. */
export async function compareSavedAnchor(
  chain: ChainAdapter, saved: ContextGraphStorageDiscoveryRecord, height: number, hash: string,
  hashes: Map<number, Promise<string | null>>, signal?: AbortSignal,
): Promise<'same' | 'replaced' | 'unknown'> {
  if (!saved.observedAtHash || saved.observedAtBlock === height) return 'same';
  // A range-only adapter may still advance undisputed ordinary facts.
  // A formerly proven fork must never lose its proof requirement.
  if (!chain.readContextGraphBlockHash) return saved.forkFenced ? 'unknown' : 'same';
  const blockNumber = saved.observedAtBlock;
  let read = hashes.get(blockNumber);
  if (!read) {
    read = chain.readContextGraphBlockHash(blockNumber, signal, { height, hash }).catch(() => null);
    hashes.set(blockNumber, read);
  }
  const blockHash = (await read)?.toLowerCase();
  signal?.throwIfAborted();
  if (!blockHash || !/^0x[0-9a-f]{64}$/.test(blockHash)) return 'unknown';
  if (blockHash === saved.observedAtHash) return 'same';
  const final = await chain.isReceiptBlockFinalAndCanonical?.({ blockNumber, blockHash }, { signal });
  signal?.throwIfAborted();
  return final ? 'replaced' : 'unknown';
}
