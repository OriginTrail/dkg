// SPDX-License-Identifier: Apache-2.0

/**
 * The calls a seller serves at once (OT-RFC-27).
 * - **How many.** As many of one subscription's calls as its quote says run at
 *   once for a service (`parallelCallsFor`). More wait for a place, first come
 *   first served.
 * - **Paid for.** A call is served only while its budget covers the most it may
 *   cost: what the chain says is left, less this seller's receipts that have
 *   not landed, less the most the other calls being served may cost. The check
 *   and the call's own hold are one step, so two calls never count on the same
 *   money. The hold goes once the ledger counts the call's receipt instead, or
 *   the call gave nothing to sign.
 * - **A landing meanwhile.** Receipts recorded as landed while the chain is read
 *   leave the ledger's count, and the balance read may not have them. It is
 *   read again.
 */
import type { MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import type { SellerLedger } from './ledger.js';
import { DEFAULT_PARALLEL_CALLS, Places, shareOf } from './places.js';

/** What a call to serve asks of its budget. */
export interface ServingCall {
  requestDigest: string;
  subscriptionId: string;
  budgetIndex: number;
  /** The most it may cost. */
  maxValueWei: bigint;
}

export class ServingCalls {
  private readonly places = new Places();

  /** @param most the setting `marketplace.seller.parallelCalls` */
  constructor(
    private readonly chain: Pick<MarketplaceChainAdapter, 'budgetLeft'>,
    private readonly ledger: SellerLedger,
    private readonly most: number = DEFAULT_PARALLEL_CALLS,
  ) {}

  /**
   * How many calls of one subscription run at once for a service. One that states how many calls it takes at once
   * keeps a place for its other buyers. One on llama.cpp that states none runs one: its server may have a single slot.
   */
  parallelCallsFor(service: { capacity: number | null; connector?: { kind: string } }): number {
    const capacity = service.capacity ?? (service.connector?.kind === 'llamacpp' ? 1 : null);
    return capacity === null ? this.most : Math.min(this.most, shareOf(capacity));
  }

  /**
   * Run `serve` once the call has one of its budget's `places`, telling it whether the budget covers the most the call
   * may cost. The call then holds that much until `serve` ends, or until the ledger counts its receipt instead.
   */
  run<R>(call: ServingCall, places: number, serve: (covered: boolean) => Promise<R>): Promise<R> {
    return this.places.run(`${call.subscriptionId}:${call.budgetIndex}`, { places }, async () => {
      try {
        return await serve(await this.hold(call));
      } finally {
        this.ledger.letGo(call.requestDigest);
      }
    });
  }

  /** Hold the most the call may cost of its budget: `true`, or `false`, holding nothing, when too little is left. */
  private async hold({ requestDigest, subscriptionId, budgetIndex, maxValueWei }: ServingCall): Promise<boolean> {
    for (;;) {
      const { landings } = this.ledger;
      const left = await this.chain.budgetLeft(subscriptionId, budgetIndex);
      if (this.ledger.landings !== landings) continue;
      if (left - this.ledger.owed(subscriptionId, budgetIndex) < maxValueWei) return false;
      this.ledger.hold(requestDigest, subscriptionId, budgetIndex, maxValueWei);
      return true;
    }
  }
}
