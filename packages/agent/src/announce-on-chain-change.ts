// SPDX-License-Identifier: Apache-2.0
import type { OnChainPublishResult } from '@origintrail-official/dkg-chain';
import type { GossipSubManager } from '@origintrail-official/dkg-core';

/**
 * How long after an early look found the receipt other nodes hear of the
 * transaction. Their endpoints can show it that much later than ours, and nodes
 * up to 10.2.7 look at an announced update only once.
 */
export const ANNOUNCEMENT_HOLD_MS = 1_000;

type Gossip = Pick<GossipSubManager, 'publish'>;

export interface OnChainChangeAnnouncement {
  readonly topic: string;
  readonly encode: () => Uint8Array;
  /** The asset's UAL. Its announcements go out in the order in which they were made. */
  readonly asset: string;
  readonly onChain: Pick<OnChainPublishResult, 'receiptFoundEarlyAtMs'> | undefined;
  readonly sent?: () => void;
  readonly failed: (error: unknown) => void;
}

/** The announcements of one gossip session that wait until other nodes can check them. */
class HeldAnnouncements {
  /** Per asset, the last one that is not out yet; it follows the ones before it. */
  readonly #lastOf = new Map<string, Promise<unknown>>();
  readonly #wake = new Set<() => void>();
  #closed = false;

  /** Whether `send` has to wait. Then it runs later by itself, whatever becomes of the caller. */
  hold(asset: string, holdMs: number, send: () => Promise<unknown>): boolean {
    const earlier = this.#lastOf.get(asset);
    const waits = holdMs > 0 && !this.#closed;
    if (!waits && !earlier) return false;
    const done = Promise.all([waits ? this.#pause(holdMs) : undefined, earlier]).then(send).finally(() => {
      if (this.#lastOf.get(asset) === done) this.#lastOf.delete(asset);
    });
    this.#lastOf.set(asset, done);
    return true;
  }

  /** From now on nothing is held. Undefined when nothing was; otherwise resolves when all of it is out. */
  close(): Promise<void> | undefined {
    this.#closed = true;
    for (const wake of this.#wake) wake();
    return this.#lastOf.size > 0 ? this.#allOut() : undefined;
  }

  async #allOut(): Promise<void> {
    while (this.#lastOf.size > 0) await Promise.all(this.#lastOf.values());
  }

  #pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const end = (): void => {
        clearTimeout(timer);
        this.#wake.delete(end);
        resolve();
      };
      const timer = setTimeout(end, ms);
      this.#wake.add(end);
    });
  }
}

/** Every start of the node has a gossip manager of its own, and so a new, open entry here. */
const heldBySession = new WeakMap<object, HeldAnnouncements>();

function heldAnnouncementsOf(gossip: Gossip): HeldAnnouncements {
  let held = heldBySession.get(gossip);
  if (!held) heldBySession.set(gossip, held = new HeldAnnouncements());
  return held;
}

/**
 * Tells other nodes about a publish or an update that the chain confirmed. When
 * an early look found the receipt, it does so {@link ANNOUNCEMENT_HOLD_MS} after
 * that, and the caller does not wait for it; otherwise at once. Never rejects.
 * Resolves with what the send answers, `[]` when it failed, or undefined for an
 * announcement that goes out later.
 */
export async function announceOnChainChange(
  host: { readonly gossip: Gossip }, announcement: OnChainChangeAnnouncement,
): Promise<string[] | undefined> {
  const { topic, encode, asset, onChain, sent, failed } = announcement;
  try {
    const { gossip } = host;
    const message = encode();
    const send = async (): Promise<string[] | undefined> => {
      try {
        const recipients = await gossip.publish(topic, message);
        sent?.();
        return recipients;
      } catch (error) {
        failed(error);
        return [];
      }
    };
    const foundAtMs = onChain?.receiptFoundEarlyAtMs;
    const holdMs = foundAtMs === undefined ? 0
      // Never longer than that, also when the clock is set back meanwhile.
      : Math.min(ANNOUNCEMENT_HOLD_MS, foundAtMs + ANNOUNCEMENT_HOLD_MS - Date.now());
    return heldAnnouncementsOf(gossip).hold(asset.toLowerCase(), holdMs, send) ? undefined : await send();
  } catch (error) {
    failed(error);
    return [];
  }
}

/**
 * For the node's stop: sends what is held at once, and from now on without
 * holding. Resolves when it is out; undefined when nothing was held.
 */
export function sendHeldAnnouncements(gossip: Gossip | undefined): Promise<void> | undefined {
  return gossip && heldAnnouncementsOf(gossip).close();
}
