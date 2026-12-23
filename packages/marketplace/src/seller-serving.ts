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
 *   and the call's own hold are one step of the ledger's, so two calls never
 *   count on the same money. The hold goes once the ledger counts the call's
 *   receipt instead, or the call gave nothing to sign.
 * - **A landing just before.** The ledger stops counting a receipt once it is
 *   recorded as landed, and a balance read then may still lack it: the read
 *   began before, or its endpoint is behind. Where the budget would not cover a
 *   call if the balance lacked those that landed lately, it is read again at one
 *   block, with which receipts it has there, and the others count.
 */
import { readAtSettlement, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import { usedCalls } from './gateway-settlement.js';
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
    private readonly chain: MarketplaceChainAdapter,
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
        this.ledger.letGo(call);
      }
    });
  }

  /** Hold the most the call may cost of its budget: `true`, or `false`, holding nothing, when too little is left. */
  private async hold(call: ServingCall): Promise<boolean> {
    const { subscriptionId, budgetIndex } = call;
    const held = this.ledger.hold(call, await this.chain.budgetLeft(subscriptionId, budgetIndex));
    if (held !== 'unsure') return held === 'held';
    const receipts = this.ledger.receiptsOf(subscriptionId, budgetIndex)
      .map(({ call: r, state }) => ({ ...r, callId: r.requestDigest, seller: r.request.seller, landed: state === 'landed' }));
    const { left, used } = await readAtSettlement(this.chain, async ({ reader, evidence }) => ({
      left: await reader.budgetLeft(subscriptionId, budgetIndex),
      // Those whose nonces are used at the balance's block. As at a buyer (gateway-settlement.ts), a read by the block's
      // number shows that only of receipts recorded as landed, and a live read of none. A seller cannot tell from what
      // the budget used, as a buyer can, whether they are in it: receipts of other sellers are too.
      used: evidence === 'live' ? new Set<string>() : await usedCalls(reader, receipts.filter((r) => evidence === 'anchored' || r.landed)),
    }));
    return this.ledger.hold(call, left, used) === 'held';
  }
}
