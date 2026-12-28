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
 *   began before, or its endpoint is behind. Until then it counts it, and a
 *   balance may have it already. Where the budget would not cover a call if the
 *   balance lacked those that had landed lately when its read began, or did
 *   since, or would if it had those of a batch under way, it is read again at
 *   one block, with which receipts it has there, and the others count. The
 *   first balance still counts then, and so does one from a look that failed:
 *   the block read last may be an earlier one, which lacks what other sellers
 *   took since.
 */
import { readAtSettlement, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import type { SellerLedger } from './ledger.js';
import { leftAndLanded, nonceCounts } from './nonce-words.js';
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
    // Taken before the balance is asked for: by the time it is there, they may have landed long ago.
    const landed = this.ledger.landedLately(subscriptionId, budgetIndex);
    const left = await this.chain.budgetLeft(subscriptionId, budgetIndex);
    const held = this.ledger.hold(call, left, landed);
    if (held === 'held' || held === 'short') return held === 'held';
    const receipts = this.ledger.receiptsOf(subscriptionId, budgetIndex, landed)
      .map(({ call: r, state }) => ({ ...r, callId: r.requestDigest, seller: r.request.seller, state }));
    // Each balance that a look was told, and which receipts it has, where the nonces came. It counts whatever becomes of
    // that look, also where its block is replaced, as at a buyer (`Known`): the next look is at an older block.
    const told: { left: bigint; has?: ReadonlySet<string> }[] = [];
    const has = await readAtSettlement(this.chain, async ({ reader, evidence }) => {
      const { left, landed: used } = await leftAndLanded(
        reader, subscriptionId, [budgetIndex], receipts.filter((r) => nonceCounts(evidence, r.state === 'landed')),
      );
      if (left.status === 'fulfilled') told.push({ left: left.value[0]!, ...(used.status === 'fulfilled' && { has: used.value }) });
      // Neither tells without the other what is left. The nonces' failure goes first: no other look is made where a contract
      // refused them.
      if (used.status === 'rejected') throw used.reason;
      if (left.status === 'rejected') throw left.reason;
      return used.value;
    }).catch((error: unknown) => {
      // Too little is left by all that is known then: a buyer goes on to another seller, and does not leave this one out.
      if (held === 'landing') return undefined;
      throw error;
    });
    if (has === undefined) return false;
    // The first balance still counts, as that block may be an earlier one. It is taken to have the receipts recorded as
    // landed when it came, and any that the block has: if that is the later one instead, its own balance tells what is left.
    const first = { left, has: new Set([...has, ...receipts.filter((r) => r.state === 'landed').map((r) => r.callId)]) };
    // One told without its nonces may have any receipt that was sent by now. No block has one that was not.
    const mayHave = () => new Set([...has, ...this.ledger.receiptsOf(subscriptionId, budgetIndex, landed)
      .filter((r) => r.state !== 'served').map((r) => r.call.requestDigest)]);
    return this.ledger.holdBy(call, [first, ...told.map((balance) => ({ left: balance.left, has: balance.has ?? mayHave() }))], landed);
  }
}
