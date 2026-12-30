// SPDX-License-Identifier: Apache-2.0

/**
 * What a nonce may cost the buyer (OT-RFC-27). Settlement counts each nonce
 * of a subscription and seller once, so
 *
 *     a nonce costs at most the largest cap signed under it,
 *
 * however many calls were signed under it. All that counts calls whose cost is
 * open reads it here, a nonce at a time: what a budget holds and what a key
 * reserves (gateway-book.ts), what an epoch's end charges a key (gateway.ts)
 * and what an automatic top-up counts (auto-top-up.ts).
 *
 * So the next call takes over the nonce of a call its seller refused
 * (`nonceToTake`), and only what its cap is more than the held one is held on
 * top. Until the chain shows the nonce used, the largest cap stays held, the
 * next call served or not: the seller could still land a receipt for the call
 * it refused. A call that got no answer, or a refusal that may come beside a
 * serving, ends its nonce: no later call uses it.
 *
 * A nonce is counted once by one settlement, which its calls' signing domain
 * names. A call signed for a settlement replaced since may have landed there,
 * so its nonce is not taken over: both calls stay held.
 */
import { SERVICE_CLASS_INFERENCE, hashServiceRequest, type MarketplaceChainAdapter, type MarketplaceDomain } from '@origintrail-official/dkg-chain';
import { requestFromWire, type ServeErrorCode } from './wire.js';
import type { HeldReceipt, KeptReceipt } from './gateway-book.js';

export const isKept = (r: HeldReceipt): r is KeptReceipt => r.state === 'held' && r.receipt !== undefined;

/** What one call may still cost: its receipt's value once checked, otherwise the most its request allows. */
export const exposureOf = (r: HeldReceipt): bigint => BigInt(isKept(r) ? r.receipt.valueWei : r.request.maxValueWei);

/** The nonce a call was signed under. The budget and the key are part of it: calls that differ in them never share a cost. */
export const nonceOf = (r: HeldReceipt): string => `${r.subscriptionId}:${r.budgetIndex}:${r.seller}:${r.keyId}:${r.request.nonce}`;

/** Calls by their nonce, each nonce's in the order given. */
export function byNonce(calls: Iterable<HeldReceipt>): HeldReceipt[][] {
  const nonces = new Map<string, HeldReceipt[]>();
  for (const r of calls) {
    const nonce = nonceOf(r);
    const same = nonces.get(nonce);
    if (same) same.push(r);
    else nonces.set(nonce, [r]);
  }
  return [...nonces.values()];
}

export interface NonceCost {
  /** The call the nonce counts as once the chain shows it used: the one served, otherwise the one that could cost the most. */
  readonly call: HeldReceipt;
  /** The most it may cost while the chain does not show it used. */
  readonly most: bigint;
  /** What its served call's checked receipt says, which its key was charged; `undefined` while none is. */
  readonly charged: bigint | undefined;
}

/** What the calls of one nonce may cost together; there is at least one. */
export function nonceCost(calls: readonly HeldReceipt[]): NonceCost {
  let [call, most] = [calls[0]!, 0n];
  let served: KeptReceipt | undefined;
  for (const r of calls) {
    const cost = exposureOf(r);
    if (cost > most) [call, most] = [r, cost];
    if (isKept(r)) served = r;
  }
  return { call: served ?? call, most, charged: served && exposureOf(served) };
}

/** What a nonce counts at: its most, until the chain shows it used; then its served call's receipt, if there is one. */
export const costOf = (n: NonceCost, landed: boolean): bigint => (landed ? n.charged ?? n.most : n.most);

/**
 * The call ids of `calls` whose nonces the chain shows used. It throws when one can't be read, before it answers for
 * any: what is not known stays held.
 */
export async function usedOf(chain: Pick<MarketplaceChainAdapter, 'nonceWord'>, calls: readonly HeldReceipt[]): Promise<Set<string>> {
  const words = new Map<string, bigint>();
  const used = new Set<string>();
  for (const r of calls) {
    const nonce = BigInt(r.request.nonce);
    const key = `${r.subscriptionId}:${r.seller}:${nonce >> 8n}`;
    if (!words.has(key)) words.set(key, await chain.nonceWord(r.subscriptionId, BigInt(r.seller), nonce >> 8n));
    if ((words.get(key)! >> (nonce & 0xffn)) & 1n) used.add(r.callId);
  }
  return used;
}

/**
 * The buyer's own word, as a kept call's `problem`, for a `BadRequest` that says the call has more tokens than its
 * model takes: the caller's to answer, so it does not count towards shutting its seller out, also once read back.
 */
export const TOO_LONG = 'TooLong';

/**
 * The refusals that say a model's call was not served, and is not being served. A seller (seller.ts) gives them only
 * once the call has its subscription's turn and no stored answer, or to a message it would refuse each time. Every
 * other one ends the nonce, a code added later too: a call sent again, as when its line broke, is checked anew before
 * its turn, and may be refused for the time, the price or the seller's state while its first sending runs or once it
 * was served.
 *
 * One `BadRequest` can still come beside a serving: a call with tools runs, its seller learns from another call that
 * the backend takes none, and the running one is sent again just then. The next call is then refused as `NonceUsed`:
 * one call fails, the largest cap stays held as ever, and the seller is paid for the call it served.
 */
const SURELY_NOT_SERVED: ReadonlySet<string> = new Set<ServeErrorCode | typeof TOO_LONG>(['BadRequest', TOO_LONG, 'UpstreamError', 'UnitsTooFew', 'BudgetExhausted']);

const isRefused = (r: HeldReceipt): boolean => r.state === 'open' && SURELY_NOT_SERVED.has(r.problem ?? '');

export interface TakenNonce {
  nonce: bigint;
  /** What its calls hold already. */
  most: bigint;
  callIds: ReadonlySet<string>;
}

/** The next call, as the choice of its nonce needs it: what it is paid from, its budget's class, and the domain it is signed under. */
export interface NextCall extends Pick<HeldReceipt, 'subscriptionId' | 'budgetIndex' | 'seller' | 'keyId'> {
  serviceClass: number;
  domain: MarketplaceDomain;
}

/**
 * The nonce the next call takes over, the one that holds the most: of `calls`, those not seen landed, one of the same
 * subscription, seller, budget and key whose every call was surely not served, and signed under `next`'s domain. One
 * call that was served, not answered, refused in another way, or answered with a receipt that failed a check ends its
 * nonce. `undefined` when there is none, and the call takes a new one; so does every call of a call service, whose
 * seller answers a served call's repeat by running it again, and may refuse that as it refuses a first run.
 */
export function nonceToTake(calls: readonly HeldReceipt[], next: NextCall): TakenNonce | undefined {
  if (next.serviceClass !== SERVICE_CLASS_INFERENCE) return undefined;
  const own = calls.filter((r) => r.subscriptionId === next.subscriptionId && r.budgetIndex === next.budgetIndex
    && r.seller === next.seller && r.keyId === next.keyId);
  if (!own.some(isRefused)) return undefined;
  let taken: TakenNonce | undefined;
  for (const same of byNonce(own)) {
    const { most } = nonceCost(same);
    if ((taken && most <= taken.most) || !same.every(isRefused)) continue;
    // One call tells the domain of all: each after the first was signed under this nonce because this same check held.
    if (hashServiceRequest(next.domain, requestFromWire(same[0]!.request)) !== same[0]!.callId) continue;
    taken = { nonce: BigInt(same[0]!.request.nonce), most, callIds: new Set(same.map((r) => r.callId)) };
  }
  return taken;
}

/** What a call with the cap `cap` holds on top of what is held, under the nonce it takes over or a new one. */
export const addedBy = (cap: bigint, taken: TakenNonce | undefined): bigint => {
  const held = taken?.most ?? 0n;
  return cap > held ? cap - held : 0n;
};
