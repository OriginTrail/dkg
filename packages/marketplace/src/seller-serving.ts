// SPDX-License-Identifier: Apache-2.0

/**
 * The calls a seller serves at once (OT-RFC-27).
 * - **How many.** As many of one subscription's calls as its quote says run at
 *   once for a service (`parallelCallsFor`). More wait for a place, first come
 *   first served, and one whose turn comes too late for its buyer is refused
 *   (seller.ts).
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
import { DEFAULT_PARALLEL_CALLS, Places, shareOf, type PlaceAsk } from './places.js';

/** What of a service says how many of its calls run at once. */
interface ServedService {
  capacity: number | null;
  connector?: { kind: string };
}

/** What a call to serve asks of its budget. */
export interface ServingCall extends PlaceAsk {
  service: ServedService;
  requestDigest: string;
  subscriptionId: string;
  budgetIndex: number;
  /** The most it may cost. */
  maxValueWei: bigint;
}

export class ServingCalls {
  private readonly places = new Places<ServingCall>(({ service }) => this.parallelCallsFor(service));

  /** @param set the setting `marketplace.seller.parallelCalls`, when the operator made it */
  constructor(
    private readonly chain: Pick<MarketplaceChainAdapter, 'budgetLeft'>,
    private readonly ledger: SellerLedger,
    private readonly set?: number,
  ) {}

  /**
   * How many calls of one subscription run at once for a service: as many as set, but not all that the service says it
   * takes at once, when that is more than one. One on llama.cpp runs one, as its server may have a single slot, unless
   * the operator both set how many run and stated how many the service takes. The second alone is not enough: the node
   * UI fills in a number.
   */
  parallelCallsFor({ capacity, connector }: ServedService): number {
    if (connector?.kind === 'llamacpp' && (this.set === undefined || capacity === null)) return 1;
    const most = this.set ?? DEFAULT_PARALLEL_CALLS;
    return capacity === null ? most : Math.min(most, shareOf(capacity));
  }

  /**
   * Run `serve` once the call has one of its budget's places, telling it whether the budget covers the most the call
   * may cost. The call then holds that much until `serve` ends, or until the ledger counts its receipt instead.
   */
  run<R>(call: ServingCall, serve: (covered: boolean) => Promise<R>): Promise<R> {
    return this.places.run(`${call.subscriptionId}:${call.budgetIndex}`, call, async () => {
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
