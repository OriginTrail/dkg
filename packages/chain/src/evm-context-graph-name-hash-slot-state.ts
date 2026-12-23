// SPDX-License-Identifier: Apache-2.0

/**
 * The index of current Context Graph names one lookup leaves to the next, and
 * the scope and chain anchor it was read under. Pure data: the fences that
 * decide whether an index may still be used live in
 * evm-context-graph-name-hash-fence.ts.
 */

import { ethers } from 'ethers';

export interface ContextGraphNameHashSlotScope {
  readonly storageAddress: string;
  readonly providers: readonly object[];
  readonly rpcUrls: readonly string[];
}

export interface ContextGraphNameHashSlot {
  readonly id: bigint;
  readonly nameHash: string | null;
  /**
   * The read itself proves that the graph was there. A shared request reads the
   * registry counter as well; a single read proves it only with a name.
   */
  readonly exists: boolean;
}

export interface ContextGraphNameHashSlotAnchor {
  readonly blockNumber: number;
  readonly blockHash: string;
}

export interface ContextGraphNameHashSlotState {
  readonly scope: ContextGraphNameHashSlotScope;
  readonly highWater: bigint;
  readonly anchor: ContextGraphNameHashSlotAnchor;
  readonly idsByHash: ReadonlyMap<string, readonly bigint[]>;
}

export function sameContextGraphNameHashSlotScope(
  a: ContextGraphNameHashSlotScope,
  b: ContextGraphNameHashSlotScope,
): boolean {
  return a.storageAddress === b.storageAddress
    && a.providers.length === b.providers.length
    && a.providers.every((provider, index) => provider === b.providers[index])
    && a.rpcUrls.length === b.rpcUrls.length
    && a.rpcUrls.every((url, index) => url === b.rpcUrls[index]);
}

export function copyContextGraphNameHashSlotScope(
  scope: ContextGraphNameHashSlotScope,
): ContextGraphNameHashSlotScope {
  return {
    storageAddress: scope.storageAddress,
    providers: [...scope.providers],
    rpcUrls: [...scope.rpcUrls],
  };
}

export function cloneContextGraphNameHashIdsByHash(
  source: ReadonlyMap<string, readonly bigint[]> | undefined,
): Map<string, bigint[]> {
  return new Map(
    [...(source ?? [])].map(([nameHash, ids]) => [nameHash, [...ids]]),
  );
}

export function appendContextGraphNameHashSlots(
  idsByHash: Map<string, bigint[]>,
  slots: readonly ContextGraphNameHashSlot[],
  firstId: bigint,
  lastId: bigint,
): void {
  const expectedCount = lastId < firstId ? 0 : Number(lastId - firstId + 1n);
  if (slots.length !== expectedCount) {
    throw new Error(
      `resolveContextGraphIdByNameHash: current-slot refresh returned `
      + `${slots.length} rows for ${expectedCount} ids`,
    );
  }
  const seen = new Set<bigint>();
  for (const slot of slots) {
    if (slot.id < firstId || slot.id > lastId || seen.has(slot.id)) {
      throw new Error(
        `resolveContextGraphIdByNameHash: invalid current-slot refresh id `
        + `${slot.id.toString()} for range [${firstId.toString()}, ${lastId.toString()}]`,
      );
    }
    seen.add(slot.id);
    if (slot.nameHash === null || slot.nameHash === ethers.ZeroHash) continue;
    const normalized = slot.nameHash.toLowerCase();
    const ids = idsByHash.get(normalized) ?? [];
    ids.push(slot.id);
    idsByHash.set(normalized, ids);
  }
}

/**
 * `previous` plus the unbroken run of `slots` that follows it, or `undefined`
 * when the next id is not among them. The run ends at the first id not proven to
 * exist: the registry counter may have gone back since it was read, and an id
 * kept as nameless would hide the graph that gets it later.
 */
export function extendContextGraphNameHashSlotState(
  scope: ContextGraphNameHashSlotScope,
  previous: ContextGraphNameHashSlotState | undefined,
  anchor: ContextGraphNameHashSlotAnchor,
  slots: readonly ContextGraphNameHashSlot[],
): ContextGraphNameHashSlotState | undefined {
  const firstId = (previous?.highWater ?? 0n) + 1n;
  const byId = new Map(slots.map((slot) => [slot.id, slot]));
  const run: ContextGraphNameHashSlot[] = [];
  for (let slot = byId.get(firstId); slot?.exists; slot = byId.get(slot.id + 1n)) run.push(slot);
  if (run.length === 0) return undefined;
  const highWater = firstId + BigInt(run.length) - 1n;
  const idsByHash = cloneContextGraphNameHashIdsByHash(previous?.idsByHash);
  appendContextGraphNameHashSlots(idsByHash, run, firstId, highWater);
  return { scope: copyContextGraphNameHashSlotScope(scope), highWater, anchor, idsByHash };
}
