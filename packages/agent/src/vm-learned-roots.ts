// SPDX-License-Identifier: Apache-2.0
import { rememberBounded } from './bounded-map.js';

const keyOf = (localCgId: string, ual: string): string => `${localCgId}\0${ual.toLowerCase()}`;

/**
 * The latest root of an asset, as this node read it from the chain while the asset was still open in the walk.
 *
 * The walk settles an asset from its confirmed copy without a chain read. The root that a read of the same asset
 * gave before that tells whether the copy still is the latest version. Each root is taken once: the asset is
 * settled then, and the walk does not come back to it.
 */
export class VmLearnedRoots {
  readonly #roots = new Map<string, string>();

  constructor(private readonly maxEntries: number) {}

  get size(): number { return this.#roots.size; }

  /** `latestRoot` is 0x-prefixed hex. A later read replaces an earlier one. */
  note(localCgId: string, ual: string, latestRoot: string): void {
    rememberBounded(this.#roots, keyOf(localCgId, ual), latestRoot.toLowerCase(), this.maxEntries);
  }

  /** The root that was read last, and forget it. */
  take(localCgId: string, ual: string): string | undefined {
    const key = keyOf(localCgId, ual);
    const root = this.#roots.get(key);
    this.#roots.delete(key);
    return root;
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
