// SPDX-License-Identifier: Apache-2.0
import type { JsonRpcProvider } from 'ethers';
import type { ContextGraphAuthorityIndex } from './context-graph-authority-index.js';
import { contextGraphAuthorityIndexScope } from './context-graph-authority-index-projection.js';
import type { ContextGraphNameHashAnchoredHistoricalScan } from './evm-context-graph-name-hash-fence.js';
import { activeRpcRequestAbortSignal } from './rpc-request-transport.js';

export interface NameHistorySource {
  index: ContextGraphAuthorityIndex;
  deploymentId: string;
}

interface NamePrefix {
  head: number;
  headHash: string;
  id: bigint | null;
}

/**
 * A complete projection for this exact deployment can replace the old pages,
 * never the live slot and suffix checks. A missing name proves absence
 * only through this anchor. The suffix must still establish the current answer.
 * statesByNameHashes also rejects duplicate commitments inside the prefix.
 */
export async function retainedNamePrefix(
  source: NameHistorySource | undefined, storageAddress: string, name: string,
  readHash: (block: number) => Promise<string | null>,
): Promise<NamePrefix | undefined> {
  if (!source) return;
  const signal = activeRpcRequestAbortSignal();
  const result = await source.index.peekProjection<NamePrefix>({
    scope: contextGraphAuthorityIndexScope(source.deploymentId, storageAddress),
    signal,
    project: ({ view, finalized }) => {
      const state = view.statesByNameHashes([name]).get(name);
      return {
        complete: true,
        value: {
          id: state === undefined ? null : BigInt(state.contextGraphId),
          head: finalized.number, headHash: finalized.hash.toLowerCase(),
        },
      };
    },
    validateAnchor: async ({ finalized }) => {
      const hash = await readHash(finalized.number);
      // Unavailable evidence is a miss for this caller. Only a different
      // canonical hash proves a fork and invalidates the shared projection.
      return hash == null ? undefined : hash.toLowerCase() === finalized.hash.toLowerCase();
    },
  });
  signal?.throwIfAborted();
  return result.hit ? result.value : undefined;
}

export async function collectNameHistory(
  normalizedNameHashes: readonly string[], nameHashFilter: string | null,
  anchoredScan: ContextGraphNameHashAnchoredHistoricalScan, scannedRegistryHighWater: bigint,
  fromBlock: number, pageSize: number, usedProviders: Set<JsonRpcProvider>,
  assertScanCurrent: () => Promise<void>, prefix?: NamePrefix,
): Promise<ReadonlyMap<string, bigint | null>> {
  const { head } = anchoredScan.headAnchor;
  const idsByHash = new Map(normalizedNameHashes.map((name) => [name, new Set<bigint>()]));
  if (prefix && prefix.id !== null) {
    if (prefix.id <= 0n || prefix.id > scannedRegistryHighWater) {
      throw new Error('resolveContextGraphIdByNameHash: indexed id outside current registry');
    }
    idsByHash.get(normalizedNameHashes[0]!)!.add(prefix.id);
  }
  let preferred: JsonRpcProvider | undefined;
  // Bulk reads one complete creation inventory. The page count is determined
  // by registry history, not by the number of hypothetical KA-path owners.
  // Single-name callers retain their existing exact-topic scan.
  for (let lo = fromBlock; lo <= head; lo += pageSize) {
    activeRpcRequestAbortSignal()?.throwIfAborted();
    const hi = Math.min(lo + pageSize - 1, head);
    const page = await anchoredScan.readContextGraphCreatedPage(nameHashFilter, lo, hi, preferred);
    activeRpcRequestAbortSignal()?.throwIfAborted();
    preferred = page.provider;
    usedProviders.add(page.provider);
    for (const { id, nameHash } of page.bindings) {
      if (id <= 0n || id > scannedRegistryHighWater || (nameHashFilter !== null && nameHash !== nameHashFilter)) {
        throw new Error(
          `resolveContextGraphIdByNameHash: invalid Context Graph id or name binding ${id.toString()} for ${nameHash}`,
        );
      }
      idsByHash.get(nameHash)?.add(id);
    }
  }

  await assertScanCurrent();
  const bindings = new Map<string, bigint | null>();
  for (const [nameHash, ids] of idsByHash) {
    if (ids.size > 1) {
      throw new Error(
        `resolveContextGraphIdByNameHash: ambiguous ${nameHash}; ` +
        `ContextGraphCreated committed it to ${ids.size} numeric ids`,
      );
    }
    bindings.set(nameHash, ids.values().next().value ?? null);
  }
  return bindings;
}
