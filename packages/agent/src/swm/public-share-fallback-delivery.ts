// SPDX-License-Identifier: Apache-2.0
import type { FanOutPeerRecord } from './substrate-fanout.js';

/** One public share's recipient roles and retained-delivery transitions. */
export class PublicShareFallbackDelivery {
  readonly #holders: ReadonlySet<string>;
  readonly #recipients: readonly string[];
  readonly #outcomes = new Map<string, FanOutPeerRecord['outcome']>();

  constructor(private readonly input: {
    readonly publicShare: boolean;
    readonly holders: ReadonlySet<string>;
    readonly recipients: readonly string[];
    readonly enumeratedCount: number;
    readonly holderWanted: boolean;
    readonly ownerRouted: boolean;
    readonly retain: (obligation: {
      reachedNobody: boolean; holderWanted: boolean; ownerRouted: boolean;
      refusedByEveryCore?: boolean; unconfirmedByEveryCore?: boolean;
    }) => void;
  }) {
    this.#holders = new Set(input.holders);
    this.#recipients = [...input.recipients];
  }

  recordOutcome(record: FanOutPeerRecord): void {
    if (this.#holders.has(record.peerId)) this.#outcomes.set(record.peerId, record.outcome);
  }

  afterFanout(): void {
    if (!this.input.publicShare || this.input.enumeratedCount !== 0 || this.#recipients.length === 0) return;
    // Only holder Cores were reachable, and none confirmed application. An
    // outbox/ACK retry may still succeed, but neither preserves a fresh signed
    // envelope for the full retention window. Owed sends never enqueue again.
    if (!this.#recipients.every(peer => this.#holders.has(peer)
      && this.#outcomes.has(peer) && this.#outcomes.get(peer) !== 'delivered')) return;
    const refusedByEveryCore = this.#recipients.every(peer => this.#outcomes.get(peer) === 'rejected');
    this.input.retain({ reachedNobody: true, holderWanted: true, ownerRouted: this.input.ownerRouted,
      refusedByEveryCore, unconfirmedByEveryCore: !refusedByEveryCore });
  }

  afterGossip(): void {
    if (!this.input.publicShare) return;
    this.input.retain({ reachedNobody: this.#recipients.length === 0 && this.input.enumeratedCount === 0,
      holderWanted: this.input.holderWanted, ownerRouted: this.input.ownerRouted });
  }
}
