// SPDX-License-Identifier: Apache-2.0
import { rememberBounded } from './bounded-map.js';

const keyOf = (localCgId: string, ual: string): string => `${localCgId}\0${ual.toLowerCase()}`;

/**
 * What the chain has named as the root of an asset before the walk settled it here: read by this node while the asset
 * was open, or in the event of an update.
 *
 * The walk settles an asset from its confirmed copy without a chain read. These roots tell whether the copy still is
 * the latest version. What was read is taken once: the asset is settled then, and the walk does not come back to it.
 */
export class VmLearnedRoots {
  readonly #read = new Map<string, string>();
  readonly #updates = new Map<bigint, string>();

  constructor(private readonly maxEntries: number) {}

  /** This node read `latestRoot` (0x-prefixed hex) for the open asset. A later read replaces an earlier one. */
  note(localCgId: string, ual: string, latestRoot: string): void {
    rememberBounded(this.#read, keyOf(localCgId, ual), latestRoot.toLowerCase(), this.maxEntries);
  }

  /** The event of an update named `merkleRoot`. It names no graph, so it stays for each one that settles the asset. */
  noteUpdate(kaId: bigint, merkleRoot: string): void {
    rememberBounded(this.#updates, kaId, merkleRoot.toLowerCase(), this.maxEntries);
  }

  /** The distinct roots known for the asset. What was read for this graph is forgotten. */
  take(localCgId: string, ual: string, kaId: bigint): string[] {
    const key = keyOf(localCgId, ual);
    const roots = [this.#read.get(key), this.#updates.get(kaId)].filter(root => root !== undefined);
    this.#read.delete(key);
    return [...new Set(roots)];
  }
}

/** Enough for the open assets of many graphs. One that was dropped waits for the event of its update. */
const MAX_LEARNED_ROOTS = 4_096;
const learnedRoots = new WeakMap<object, VmLearnedRoots>();

export function vmLearnedRootsOf(host: object): VmLearnedRoots {
  let roots = learnedRoots.get(host);
  if (roots === undefined) learnedRoots.set(host, roots = new VmLearnedRoots(MAX_LEARNED_ROOTS));
  return roots;
}

/** `host` stops. */
export function forgetVmLearnedRoots(host: object): void {
  learnedRoots.delete(host);
}
