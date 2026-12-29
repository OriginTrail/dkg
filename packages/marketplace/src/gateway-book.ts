// SPDX-License-Identifier: Apache-2.0

/**
 * The gateway's book of calls (OT-RFC-27), kept by the buyer's ledger
 * (buyer-ledger.ts) alone: every call the gateway sends, from the record
 * written before it goes to its epoch made final, and what each may still cost.
 *   - A call's first record, written before it is sent, is `open`: a call the
 *     node stops waiting for still counts after a restart. What came back
 *     takes its place: `held` with its receipt checked, `refused` with a
 *     receipt that failed a check, or still `open` (refused or unanswered).
 *   - Until the chain shows its nonce used, a call counts against its budget
 *     at what it may still cost: its receipt's value once checked, otherwise
 *     the most its request allows, since its seller may land a receipt for any
 *     request the session key signed.
 *   - A refused or open call keeps its key's reservation of that most value
 *     until the gateway knows whether it landed. The book only marks the calls
 *     that hold one and never touches a key: the calls `release` and `drop`
 *     let go are returned as kept, and the ledger gives back their keys'
 *     reservations.
 *   - It counts the calls each seller refused or never answered in an epoch.
 *   - It keeps which of a budget's calls a read of the chain found landed, and at
 *     which block, so a later read asks only for the others (gateway-settlement.ts).
 */
import type { SettlementAnchor } from '@origintrail-official/dkg-chain';
import type { ReceiptWire, ServiceRequestWire } from './wire.js';

/**
 * A call the buyer keeps, from before it is sent: `held`, its receipt checked, until it lands; `refused`, its
 * receipt failing the check `problem` names; or `open`, with no receipt, as its seller refused it (`problem` is the
 * seller's code), never answered (`unanswered`), or the node stopped while it waited (`sent`).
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

export const isKept = (r: HeldReceipt): r is KeptReceipt => r.state === 'held' && r.receipt !== undefined;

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

/** What a call may still cost: its receipt's value once checked, otherwise the most its request allows. */
export const exposureOf = (r: HeldReceipt): bigint => (isKept(r) ? BigInt(r.receipt.valueWei) : BigInt(r.request.maxValueWei));

export interface BudgetExposure {
  readonly held: bigint;
  readonly reserved: bigint;
}

/** The calls whose nonce was used at a block, as far as reads up to that one found. */
export interface LandedAt {
  readonly anchor: SettlementAnchor;
  readonly calls: ReadonlySet<string>;
  /** The same at a block before it on its chain, for a read of one between the two, or of a chain without the later one. */
  readonly earlier?: LandedAt | undefined;
}

/** The calls a read found landed at its block, beside those kept `before` it on its chain. */
export interface FoundLanded extends Pick<LandedAt, 'anchor' | 'calls'> {
  readonly before: LandedAt | undefined;
}

/** A call on a budget: what it counts at, and whether the node saw it land by then (`released`). */
export interface BudgetCharge {
  readonly call: HeldReceipt;
  readonly value: bigint;
  readonly released: boolean;
}

/** A budget's calls as the book had them at one moment. */
export interface BudgetView {
  readonly charges: readonly BudgetCharge[];
  /** What all of them count at. */
  readonly total: bigint;
  /**
   * What the budget's calls may cost now over `total`: those added since, and those settled since at what they cost.
   * A call of `paid` changes nothing of it by settling: the balance read has it at what it cost.
   */
  since(paid: readonly HeldReceipt[]): bigint;
}

/** Some budgets' calls at one moment, for a read of the chain that begins then. */
export interface BudgetSnapshot {
  /** One for each budget asked for, in that order. */
  readonly views: readonly BudgetView[];
  /** Whether no call of these budgets was added, settled or seen to land since. */
  current(): boolean;
  /** What earlier reads of the same budgets found landed. */
  readonly landed: LandedAt | undefined;
  /** Keep what a read found landed, unless the same is kept for its block or a later one, or the epoch was made final. */
  keepLanded(found: FoundLanded): void;
}

/**
 * Landed calls are kept at three blocks: the latest, one before it, and one at least this many blocks back, once there
 * is one. That is further back than a read goes that could not be at the newest block, and than a fork usually undoes.
 */
const BLOCKS_BACK = 32;

type BudgetRecord = BudgetExposure & {
  readonly total: bigint;
  readonly calls: Map<string, HeldReceipt>;
};
const EMPTY_EXPOSURE: BudgetRecord = Object.freeze({ held: 0n, reserved: 0n, total: 0n, calls: new Map() });

function reservedValueOf(row: HeldReceipt): bigint {
  return isKept(row) ? 0n : BigInt(row.request.maxValueWei);
}

/** The key of a budget, a call's among them: its subscription id, in lower case, and its index. */
export const budgetOf = ({ subscriptionId, budgetIndex }: Pick<HeldReceipt, 'subscriptionId' | 'budgetIndex'>): string =>
  `${subscriptionId.toLowerCase()}:${budgetIndex}`;

export class CallBook {
  /** The calls of each epoch not made final, by call id, in the order sent. */
  private readonly byEpoch = new Map<number, Map<string, HeldReceipt>>();
  /** The calls not seen landed, by call id. */
  private readonly unlanded = new Map<string, HeldReceipt>();
  private readonly budgets = new Map<string, BudgetRecord>();
  /** The refused and open calls whose most value their key still reserves, by call id. */
  private readonly keyHolds = new Map<string, HeldReceipt>();
  /** Epoch and seller => the calls that seller refused or never answered in it. */
  private readonly unsettled = new Map<string, number>();
  /** The budgets of a read => their calls found landed, at the latest block kept. */
  private readonly landedAt = new Map<string, LandedAt>();

  /** What a budget's calls not seen landed may still cost; `budget` is its subscription id and index. */
  heldValue(budget: string): bigint {
    return this.budgetExposure(budget).held;
  }

  budgetExposure(budget: string): BudgetExposure {
    const { held, reserved } = this.account(budget);
    return { held, reserved };
  }

  /** What a budget's calls seen landed cost, by their checked receipts; `budget` is its subscription id and index. */
  landedValue(budget: string): bigint {
    return [...this.account(budget).calls.values()].filter((r) => isKept(r) && !this.unlanded.has(r.callId))
      .reduce((sum, r) => sum + exposureOf(r), 0n);
  }

  private account(budget: string): BudgetRecord {
    return this.budgets.get(budget) ?? EMPTY_EXPOSURE;
  }

  snapshot(epoch: number, budgets: string[]): BudgetSnapshot {
    const captured = budgets.map(key => this.account(key));
    const read = budgets.join();
    const views = captured.map(({ total, calls }, i) => ({
      total,
      since: (paid: readonly HeldReceipt[]) => {
        const now = this.account(budgets[i]!);
        return paid.reduce((sum, call) => sum + exposureOf(call) - exposureOf(now.calls.get(call.callId) ?? call), now.total - total);
      },
      charges: [...calls.values()].filter(call => call.epoch === epoch)
        .map(call => ({ call, value: exposureOf(call), released: !this.unlanded.has(call.callId) })),
    }));
    return {
      views,
      current: () => budgets.every((key, i) => captured[i] === this.account(key)),
      landed: this.landedAt.get(read),
      keepLanded: ({ anchor, calls, before }) => {
        const kept = this.landedAt.get(read);
        if (!this.byEpoch.has(epoch) || (kept && kept.anchor.number >= anchor.number)) return;
        // The one kept last takes the second place once the one there is far enough back to be the third.
        const second = before?.earlier;
        const stays = second && anchor.number - second.anchor.number < BLOCKS_BACK;
        this.landedAt.set(read, {
          anchor,
          calls: new Set([...(before?.calls ?? []), ...calls]),
          earlier: stays ? second : before && { ...before, earlier: second && { ...second, earlier: undefined } },
        });
      },
    };
  }

  /** A new account identity invalidates readers even if the price did not change. */
  private transition(before: HeldReceipt | undefined, after: HeldReceipt, held: boolean): void {
    const previousHold = this.unlanded.get(after.callId);
    if (held) this.unlanded.set(after.callId, after);
    else this.unlanded.delete(after.callId);
    const budget = budgetOf(after);
    const current = this.account(budget);
    // Captured snapshots materialize immutable charge lists before any await.
    const calls = current === EMPTY_EXPOSURE ? new Map<string, HeldReceipt>() : current.calls;
    calls.set(after.callId, after);
    this.budgets.set(budget, {
      calls,
      total: current.total - (before ? exposureOf(before) : 0n) + exposureOf(after),
      held: current.held - (previousHold ? exposureOf(previousHold) : 0n) + (held ? exposureOf(after) : 0n),
      reserved: current.reserved - (previousHold ? reservedValueOf(previousHold) : 0n) + (held ? reservedValueOf(after) : 0n),
    });
  }

  /** The calls of an epoch not made final, in the order sent. */
  callsOf(epoch: number): HeldReceipt[] {
    return [...(this.byEpoch.get(epoch)?.values() ?? [])];
  }

  /** The calls of `epoch` not seen landed. */
  unlandedOf(epoch: number): HeldReceipt[] {
    return [...this.unlanded.values()].filter((r) => r.epoch === epoch);
  }

  /** The refused and open calls of epochs before `epoch` whose key still reserves their most value. */
  keyHeldBefore(epoch: number): HeldReceipt[] {
    return [...this.keyHolds.values()].filter((r) => r.epoch < epoch);
  }

  isKeyHeld(callId: string): boolean {
    return this.keyHolds.has(callId);
  }

  /**
   * A live call's record: the first, written before it is sent, whose key reservation the call already holds; then
   * what came back, in its place. A record that replaces one keeps the key's reservation while its cost is not
   * known, and gives it up once its receipt is checked: the caller settles the key.
   */
  record(r: HeldReceipt): void {
    let calls = this.byEpoch.get(r.epoch);
    if (!calls) this.byEpoch.set(r.epoch, (calls = new Map()));
    const before = calls.get(r.callId);
    calls.set(r.callId, r);
    this.transition(before, r, !before || this.unlanded.has(r.callId));
    if (isKept(r)) this.keyHolds.delete(r.callId);
    else if (!before || this.keyHolds.has(r.callId)) this.keyHolds.set(r.callId, r);
  }

  /** A call seen landed: out of the value its budget's calls may still cost. */
  landed(r: HeldReceipt): void {
    const kept = this.unlanded.get(r.callId);
    if (!kept) return;
    this.transition(kept, kept, false);
  }

  /**
   * A refused or open call's reservation of its key's budget, let go: the call as the book kept it, whose key and
   * most value the caller releases, or `undefined` when it held none.
   */
  release(r: HeldReceipt): HeldReceipt | undefined {
    const kept = this.keyHolds.get(r.callId);
    this.keyHolds.delete(r.callId);
    return kept;
  }

  /** One more call its seller refused or never answered in its epoch: how many so far. */
  unsettledBy(r: HeldReceipt): number {
    const key = `${r.epoch}:${r.seller}`;
    const count = (this.unsettled.get(key) ?? 0) + 1;
    this.unsettled.set(key, count);
    return count;
  }

  /**
   * An epoch made final: its calls leave the book, landed or not, and the budgets of `subscriptionId` with them. The
   * calls whose key reservations it let go are returned as kept, for the caller to release.
   */
  drop(epoch: number, subscriptionId: string): HeldReceipt[] {
    const released: HeldReceipt[] = [];
    for (const r of this.callsOf(epoch)) {
      this.landed(r);
      const kept = this.release(r);
      if (kept) released.push(kept);
    }
    this.byEpoch.delete(epoch);
    for (const kept of [this.budgets, this.landedAt]) {
      for (const key of kept.keys()) if (key.startsWith(subscriptionId)) kept.delete(key);
    }
    for (const key of this.unsettled.keys()) if (key.startsWith(`${epoch}:`)) this.unsettled.delete(key);
    return released;
  }
}
