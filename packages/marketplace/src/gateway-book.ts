// SPDX-License-Identifier: Apache-2.0

/**
 * The gateway's book of calls (OT-RFC-27), kept by the buyer's ledger
 * (buyer-ledger.ts) alone: every call the gateway sends, from the record
 * written before it goes to its epoch made final, and what each may still cost.
 *   - A call's first record, written before it is sent, is `open`: a call the
 *     node stops waiting for still counts after a restart. What came back
 *     takes its place: `held` with its receipt checked, `refused` with a
 *     receipt that failed a check, or still `open` (refused or unanswered).
 *   - Until the chain shows it used, a nonce counts against its budget at the
 *     most it may still cost (nonce-costs.ts), whatever came back for its
 *     calls, since its seller may land a receipt for any request the session
 *     key signed. A nonce with one call counts at that call's receipt once
 *     checked, otherwise at the most its request allows.
 *   - Its key reserves the same, less what a served call was charged, until
 *     the gateway knows whether it landed. The book never touches a key: what
 *     changes a reservation returns by how much, and the ledger settles it.
 *   - It counts the calls each seller refused or never answered in an epoch,
 *     but for those too long for their model.
 */
import { TOO_LONG, costOf, exposureOf, isKept, nonceCost, nonceOf, type NonceCost } from './nonce-costs.js';
import type { ReceiptWire, ServiceRequestWire } from './wire.js';

/**
 * A call the buyer keeps, from before it is sent: `held`, its receipt checked, until it lands; `refused`, its
 * receipt failing the check `problem` names; or `open`, with no receipt, as its seller refused it (`problem` is the
 * seller's code, or `TOO_LONG`), never answered (`unanswered`), or the node stopped while it waited (`sent`).
 */
export interface HeldReceipt {
  /** Digest at acceptance, absent on receipts recorded before domain rotation support. */
  receiptDigest?: string;
  callId: string;
  /** The subscription's epoch. */
  epoch: number;
  subscriptionId: string;
  budgetIndex: number;
  seller: string;
  keyId: string;
  request: ServiceRequestWire;
  signature: string;
  /** The seller's receipt: as decoded once checked, as its seller sent it when refused, none on an open call. */
  receipt?: ReceiptWire;
  receiptSignature?: string;
  state: 'held' | 'refused' | 'open';
  problem?: string;
}

export type OpenReceipt = HeldReceipt & { state: 'open' };
export type UnresolvedReceipt = HeldReceipt & { state: 'open' | 'refused' };

export type KeptReceipt = HeldReceipt & { state: 'held'; receipt: ReceiptWire };

export type CallOutcome = 'answered' | 'sent' | 'unanswered' | 'seller_refused' | 'bad_receipt';

export function callOutcome(row: HeldReceipt): CallOutcome {
  if (isKept(row)) return 'answered';
  if (row.state === 'refused') return 'bad_receipt';
  if (row.problem === 'unanswered') return 'unanswered';
  if (row.problem === 'sent' || row.problem === undefined) return 'sent';
  return 'seller_refused';
}

/** Calls on a budget stop at this share of its value: the gateway's soft ceiling. */
export const SOFT_CEILING_PERCENT = 95n;

export interface BudgetExposure {
  readonly held: bigint;
  readonly reserved: bigint;
}

const EMPTY_EXPOSURE: BudgetExposure = Object.freeze({ held: 0n, reserved: 0n });

/** The key of a call's budget: its subscription id and index. */
export const budgetOf = (r: HeldReceipt): string => `${r.subscriptionId}:${r.budgetIndex}`;

/**
 * A nonce the gateway sent calls under: its calls, what they may cost together, whether the chain showed it used, and
 * whether its key still reserves for it. Thousands of refused calls may share one, so the cost is kept, not read from
 * all of them again with each.
 */
interface Nonce {
  readonly calls: Map<string, HeldReceipt>;
  cost: NonceCost | undefined;
  landed: boolean;
  holdsKey: boolean;
}

/** What a nonce counts at: against its budget while not seen landed and after, and what its key reserves for it. */
interface NonceCounts extends BudgetExposure {
  readonly landed: bigint;
  readonly key: bigint;
}

function countsOf(n: Nonce): NonceCounts {
  const { cost } = n;
  if (!cost) return { held: 0n, reserved: 0n, landed: 0n, key: 0n };
  const charged = cost.charged ?? 0n;
  return {
    held: n.landed ? 0n : cost.most,
    reserved: n.landed ? 0n : cost.most - charged,
    landed: n.landed ? charged : 0n,
    key: n.holdsKey ? costOf(cost, n.landed) - charged : 0n,
  };
}

/** What a nonce's calls may cost together now that `r` is among them: a `first` record only adds to what they did. */
function costWith(n: Nonce, r: HeldReceipt, first: boolean): NonceCost {
  if (!n.cost || !first || isKept(r)) return nonceCost([...n.calls.values()]);
  const most = exposureOf(r);
  return most > n.cost.most ? { ...n.cost, most, call: n.cost.charged === undefined ? r : n.cost.call } : n.cost;
}

export class CallBook {
  /** The calls of each epoch not made final, by call id, in the order sent. */
  private readonly byEpoch = new Map<number, Map<string, HeldReceipt>>();
  /** The nonces of those calls (`nonceOf`). */
  private readonly nonces = new Map<string, Nonce>();
  /** The calls whose nonces are not seen landed, by call id. */
  private readonly unlanded = new Map<string, HeldReceipt>();
  /** The nonces their key still reserves for. */
  private readonly keyHolds = new Set<Nonce>();
  /** subscription id and budget index => what its nonces not seen landed may still cost. */
  private readonly held = new Map<string, BudgetExposure>();
  /** subscription id and budget index => what its nonces seen landed cost, by their checked receipts. */
  private readonly landedValues = new Map<string, bigint>();
  /** Epoch and seller => the calls that seller refused or never answered in it. */
  private readonly unsettled = new Map<string, number>();

  /** What a budget's calls not seen landed may still cost; `budget` is its subscription id and index. */
  heldValue(budget: string): bigint {
    return this.budgetExposure(budget).held;
  }

  budgetExposure(budget: string): BudgetExposure {
    return this.held.get(budget) ?? EMPTY_EXPOSURE;
  }

  /** The calls of an epoch not made final, in the order sent. */
  callsOf(epoch: number): HeldReceipt[] {
    return [...(this.byEpoch.get(epoch)?.values() ?? [])];
  }

  /** The calls of `epoch` whose nonces are not seen landed. */
  unlandedOf(epoch: number): HeldReceipt[] {
    return [...this.unlanded.values()].filter((r) => r.epoch === epoch);
  }

  /** What a budget's calls seen landed cost, by their checked receipts; `budget` is its subscription id and index. */
  landedValue(budget: string): bigint {
    return this.landedValues.get(budget) ?? 0n;
  }

  /** The nonces of epochs before `epoch` a key still reserves for, each by the call it counts as. */
  keyHeldBefore(epoch: number): HeldReceipt[] {
    return [...this.keyHolds].flatMap((n) => n.cost?.call ?? []).filter((r) => r.epoch < epoch);
  }

  /** What the key `keyId` still reserves for the nonces of epochs before `epoch`. */
  keyReservedBefore(keyId: string, epoch: number): bigint {
    let value = 0n;
    for (const n of this.keyHolds) {
      const [first] = n.calls.values();
      if (first!.keyId === keyId && first!.epoch < epoch) value += countsOf(n).key;
    }
    return value;
  }

  /** Change a nonce, and what it counts at with it: by how much its key's reservation for it changed. */
  private change(n: Nonce, budget: string, how: () => void): bigint {
    const before = countsOf(n);
    how();
    const after = countsOf(n);
    const { held, reserved } = this.budgetExposure(budget);
    this.held.set(budget, { held: held - before.held + after.held, reserved: reserved - before.reserved + after.reserved });
    this.landedValues.set(budget, this.landedValue(budget) - before.landed + after.landed);
    if (after.key > 0n) this.keyHolds.add(n);
    else this.keyHolds.delete(n);
    return after.key - before.key;
  }

  /** A call as the book keeps it, by its id, with its nonce; `undefined` for a call it does not keep. */
  private kept(r: HeldReceipt): { call: HeldReceipt; nonce: Nonce } | undefined {
    const call = this.byEpoch.get(r.epoch)?.get(r.callId);
    return call && { call, nonce: this.nonces.get(nonceOf(call))! };
  }

  /**
   * A live call's record: the first, written before it is sent, from which its key reserves for it; then what came
   * back, in its place. Its nonce keeps the key's reservation while its cost is not known; a checked receipt is
   * charged to the key instead. Answers by how much the key's reservation changes, which the caller settles.
   */
  record(r: HeldReceipt): bigint {
    let calls = this.byEpoch.get(r.epoch);
    if (!calls) this.byEpoch.set(r.epoch, (calls = new Map()));
    const first = !calls.has(r.callId);
    calls.set(r.callId, r);
    const known = this.nonces.get(nonceOf(r));
    const n: Nonce = known ?? { calls: new Map(), cost: undefined, landed: false, holdsKey: false };
    if (!known) this.nonces.set(nonceOf(r), n);
    if (!n.landed) this.unlanded.set(r.callId, r);
    return this.change(n, budgetOf(r), () => {
      n.calls.set(r.callId, r);
      n.cost = costWith(n, r, first);
      if (first) n.holdsKey = true;
    });
  }

  /**
   * A call whose nonce is seen landed: out of the value its budget's calls may still cost, with every other call under
   * that nonce, none of which can cost anything any more. Answers whose key's reservation changes, and by how much: the
   * key of the call as kept, whatever `r` names.
   */
  landed(r: HeldReceipt): [keyId: string, change: bigint] {
    const kept = this.kept(r);
    if (!kept || kept.nonce.landed) return [r.keyId, 0n];
    for (const callId of kept.nonce.calls.keys()) this.unlanded.delete(callId);
    return [kept.call.keyId, this.change(kept.nonce, budgetOf(kept.call), () => { kept.nonce.landed = true; })];
  }

  /** What a call's nonce still reserves of its key's budget, let go: whose reservation changes, and by how much, as `landed`. */
  release(r: HeldReceipt): [keyId: string, change: bigint] {
    const kept = this.kept(r);
    return kept ? [kept.call.keyId, this.change(kept.nonce, budgetOf(kept.call), () => { kept.nonce.holdsKey = false; })] : [r.keyId, 0n];
  }

  /** One more call its seller refused or never answered in its epoch, unless it was too long for its model: how many so far. */
  unsettledBy(r: HeldReceipt): number {
    const key = `${r.epoch}:${r.seller}`;
    const count = (this.unsettled.get(key) ?? 0) + (r.problem === TOO_LONG ? 0 : 1);
    this.unsettled.set(key, count);
    return count;
  }

  /** An epoch made final: its calls leave the book, landed or not, and the budgets of `subscriptionId` with them. */
  drop(epoch: number, subscriptionId: string): void {
    for (const r of this.callsOf(epoch)) {
      this.unlanded.delete(r.callId);
      const n = this.nonces.get(nonceOf(r));
      if (!n) continue;
      this.change(n, budgetOf(r), () => { n.cost = undefined; });
      this.nonces.delete(nonceOf(r));
    }
    this.byEpoch.delete(epoch);
    for (const key of this.held.keys()) if (key.startsWith(subscriptionId)) this.held.delete(key);
    for (const key of this.landedValues.keys()) if (key.startsWith(subscriptionId)) this.landedValues.delete(key);
    for (const key of this.unsettled.keys()) if (key.startsWith(`${epoch}:`)) this.unsettled.delete(key);
  }
}
