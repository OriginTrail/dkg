// SPDX-License-Identifier: Apache-2.0

/**
 * When the on-demand phonebook may be fetched for the owner of a private graph
 * whose shared memory this node cannot pull until it knows the owner's peer.
 *
 * A member that has just been approved waits for the shares made before it
 * joined, and the owner's profile can reach the Cores moments after the first
 * fetch, or be on another Core than the one asked. The ordinary pauses of the
 * fetcher (10 or 30 minutes) would be the member's wait. So the first looks for
 * an owner follow each other after {@link PULL_OWNER_RETRY_MS}, the next one
 * after the ordinary pause, and later ones after the hours that apply to every
 * wallet a complete Core phonebook does not contain. A Core that answered only
 * in part is overloaded: then the ordinary pause holds.
 */

/** Pause between the first fetches for an owner that is still unknown. */
export const PULL_OWNER_RETRY_MS = 2 * 60_000;
/** Fetches for one owner that keep that short pause, the first one included. */
export const PULL_OWNER_EARLY_FETCHES = 3;

export class PullOwnerPacing {
  readonly #retryMs: number;
  readonly #maxOwners: number;
  /** Owner wallet -> fetches that did not bring a peer of it. */
  readonly #misses = new Map<string, number>();
  #nextAt = 0;
  #lastPeer: string | undefined;

  constructor(maxOwners: number, retryMs: number = PULL_OWNER_RETRY_MS) {
    this.#maxOwners = maxOwners;
    this.#retryMs = retryMs;
  }

  /** Whether a fetch for one of these owners may start inside the ordinary pause. */
  mayFetchEarly(owners: Iterable<string>, now: number): boolean {
    if (now < this.#nextAt) return false;
    for (const owner of owners) if ((this.#misses.get(owner) ?? 0) < PULL_OWNER_EARLY_FETCHES) return true;
    return false;
  }

  /** Whether a complete phonebook without the owner stops it from asking for hours. */
  isExhausted(owner: string): boolean {
    return (this.#misses.get(owner) ?? 0) > PULL_OWNER_EARLY_FETCHES;
  }

  /** The Cores before the others, as given, but the one that answered last at the end of its group. */
  order<T extends { readonly peerId: string; readonly core: boolean }>(candidates: readonly T[]): T[] {
    const rank = (peer: T) => (peer.core ? 0 : 2) + (peer.peerId === this.#lastPeer ? 1 : 0);
    return [...candidates].sort((left, right) => rank(left) - rank(right));
  }

  /** A fetch that reached a peer has ended. `ordinaryNextAt` is the end of the ordinary pause. */
  noteFetch(fetch: {
    readonly now: number;
    readonly missedOwners: Iterable<string>;
    readonly lastPeer: string | undefined;
    readonly overloaded: boolean;
    readonly ordinaryNextAt: number;
  }): void {
    this.#lastPeer = fetch.lastPeer;
    this.#nextAt = fetch.overloaded ? fetch.ordinaryNextAt : fetch.now + this.#retryMs;
    for (const owner of fetch.missedOwners) {
      const misses = (this.#misses.get(owner) ?? 0) + 1;
      this.#misses.delete(owner);
      this.#misses.set(owner, misses);
      if (this.#misses.size > this.#maxOwners) this.#misses.delete(this.#misses.keys().next().value as string);
    }
  }
}
