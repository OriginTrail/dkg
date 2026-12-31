// SPDX-License-Identifier: Apache-2.0

/**
 * When a share is sent again to a peer that answered "try again", and under which message id.
 *
 * A peer answers "try again", for instance while it applies a list of the same graph. A message id
 * names one answer: both ends keep it and give it again for the same id. Under one id for all tries
 * the peer never saw the later ones, and the share waited until its tracking had ended, about five
 * minutes. So the try after a "try again" has an id of its own.
 *
 * A try without an answer keeps its id: the peer may have taken the share, or the try may still be
 * on its way, and the same id keeps it from being handled twice.
 *
 * Applying a list takes seconds, and the node sends again to every peer that lacks a share about
 * every half minute. So the first two tries after a "try again" come sooner than that.
 */
import { GOSSIP_ENVELOPE_FRESHNESS_MS } from '@origintrail-official/dkg-core';

/**
 * Up to which age a share gets new ids. Peers refuse a share for good once it is older than
 * `GOSSIP_ENVELOPE_FRESHNESS_MS`, and after the last new id a try can take most of a minute.
 */
export const DECLINED_SHARE_NEW_IDS_MS = GOSSIP_ENVELOPE_FRESHNESS_MS - 90_000;

/** How long after its first, and after its second, "try again" a peer is sent the share again at the earliest. */
const SOONER_TRIES_AFTER_MS: readonly number[] = [2_000, 8_000];

/** The peers that declined one share for now, and how often. The caller passes the time and asks who is due. */
export class DeclinedShareTriesV1 {
  readonly #declined = new Map<string, number>();
  readonly #soonerAtMs = new Map<string, number>();

  constructor(private readonly sharedAtMs: number) {}

  /** The peer answered "try again". */
  declined(peerId: string, nowMs: number): void {
    if (nowMs - this.sharedAtMs >= DECLINED_SHARE_NEW_IDS_MS) return;
    const before = this.declinedBy(peerId);
    this.#declined.set(peerId, before + 1);
    const after = SOONER_TRIES_AFTER_MS[before];
    if (after !== undefined) this.#soonerAtMs.set(peerId, nowMs + after);
  }

  /** Those of `missing` whose sooner try is due. Each try is named once. */
  takeDue(missing: readonly string[], nowMs: number): string[] {
    const due = missing.filter((peerId) => nowMs >= (this.#soonerAtMs.get(peerId) ?? Infinity));
    for (const peerId of due) this.#soonerAtMs.delete(peerId);
    return due;
  }

  declinedBy(peerId: string): number {
    return this.#declined.get(peerId) ?? 0;
  }
}

/** The message id of the next try with this peer. A share that isn't tracked any more has the id of its first one. */
export function shareTryMessageIdV1(shareOperationId: string, peerId: string, tries: DeclinedShareTriesV1 | undefined): string {
  const declined = tries?.declinedBy(peerId) ?? 0;
  return `swm-topup-${shareOperationId}-${peerId}${declined === 0 ? '' : `-${declined}`}`;
}
