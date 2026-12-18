// SPDX-License-Identifier: Apache-2.0
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import type { ContextGraphStorageDiscoveryRecord } from './context-graph-storage-discovery.js';

function unsupported(error: unknown): boolean {
  const seen = new Set<unknown>();
  for (let cause = error; cause && typeof cause === 'object' && !seen.has(cause);) {
    seen.add(cause);
    const e = cause as { code?: unknown; cause?: unknown; error?: unknown; info?: { error?: unknown }; message?: unknown };
    if (e.code === 'UNSUPPORTED_OPERATION' || e.code === 'CONTEXT_GRAPH_LIVE_AUTHORITY_UNSUPPORTED'
      || e.code === -32601 || e.code === -32602) return true;
    if (typeof e.message === 'string' && /(?:EIP-?1898|block.?hash|canonical (?:read|call)).*(?:unsupported|not supported)|(?:unsupported|does not support).*(?:EIP-?1898|block.?hash|canonical (?:read|call))/i.test(e.message)) return true;
    cause = e.info?.error ?? e.error ?? e.cause;
  }
  return false;
}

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
    if (unsupported(error)) return 'retry-on-refresh';
    throw error;
  }
}
