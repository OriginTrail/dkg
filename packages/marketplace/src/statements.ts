// SPDX-License-Identifier: Apache-2.0

/**
 * The buyer's statements (`GET /api/marketplace/statements`): one per epoch the
 * node funded, newest first, built from the chain and the node's receipts.
 *   - **Which epochs.** The chain cannot list a buyer's subscriptions, so the
 *     index is the fundings the buyer records (`fundings.json`, by subscription
 *     id, each matched to its epoch), with the running epoch. An epoch to come
 *     has no statement until it starts.
 *   - **What was paid.** The subscription on chain: its value, its cost with
 *     every top-up, and its source with the discount it was funded at.
 *   - **What came of it.** The reconciliation, per budget and seller: what
 *     landed and counted, with the batches, and what the node still holds. An
 *     epoch the gateway made final keeps its reconciliation, so its statement
 *     reads no chain logs, and an ended epoch with no calls has none to read.
 *   - **Calls** are the epoch's receipts, held or landed: what an ended epoch
 *     keeps counts receipts, not the calls its sellers refused.
 *   - **Final** once the epoch has ended. What it held then never lands, so a
 *     final statement holds nothing, and the value no receipt counted stayed in
 *     the pool unused.
 * A statement whose epoch the gateway made final never changes, so it is kept
 * in memory once built. Amounts are decimal strings of wei with `…Trac`
 * siblings.
 */
import { subscriptionIdOf, type Subscription } from '@origintrail-official/dkg-chain';
import type { BuyerLedger } from './buyer-ledger.js';
import type { Buyer } from './buyer.js';
import type { ReconciledRow } from './reconcile.js';
import { amount, sourceView, type SourceView } from './views.js';

/** How many funded epochs the statements go back, newest first. */
export const STATEMENTS_LIMIT = 100;

/** One service and seller of a statement: its calls and what they counted, with the batches that landed them. */
export interface StatementLine {
  serviceId: string;
  seller: number;
  calls: number;
  counted: string;
  countedTrac: string;
  txs: string[];
}

/** One funded epoch: what the plan paid into the pool and from where, what landed and counted, held, and stayed unused. */
export interface Statement {
  epoch: number;
  /** The epoch has ended: nothing more lands. The running epoch's statement is so far. */
  final: boolean;
  source: SourceView;
  /** What was paid: the cost, with every top-up. */
  paid: string;
  paidTrac: string;
  /** The budgets' value. */
  value: string;
  valueTrac: string;
  counted: string;
  countedTrac: string;
  /** Receipts the node holds that have not landed: the running epoch only. */
  held: string;
  heldTrac: string;
  /** Value no receipt counted, which stayed in the pool: final statements only. */
  unused: string;
  unusedTrac: string;
  calls: number;
  lines: StatementLine[];
}

/** `GET /statements`. */
export interface StatementsAnswer {
  statements: Statement[];
}

/** What the statements read of the gateway: an epoch's reconciliation, and what the ledger keeps of an epoch. */
export interface StatementSources {
  reconciliation(epoch: number): Promise<{ rows: ReconciledRow[] }>;
  keys: { ledger: Pick<BuyerLedger, 'final' | 'callsOf'> };
}

/** The statements of epochs made final, by buyer: they never change. */
const settledStatements = new WeakMap<Buyer, Map<number, Statement>>();

/** An epoch's statement, from its subscription and its reconciliation. */
async function statementOf(buyer: Buyer, s: Subscription, final: boolean, rows: readonly ReconciledRow[]): Promise<Statement> {
  const lines: StatementLine[] = rows.map((r) => ({
    serviceId: r.serviceId,
    seller: r.seller,
    calls: r.held.count + r.landed.count,
    ...amount('counted', BigInt(r.landed.counted)),
    txs: [...r.landed.txs],
  }));
  const counted = rows.reduce((sum, r) => sum + BigInt(r.landed.counted), 0n);
  const held = final ? 0n : rows.reduce((sum, r) => sum + BigInt(r.held.value), 0n);
  const unused = final && s.value > counted ? s.value - counted : 0n;
  return {
    epoch: s.epoch,
    final,
    source: await sourceView(buyer.chain, s.accountId === 0n ? { kind: 'wallet' } : { kind: 'account', accountId: s.accountId }, s.discountBps),
    ...amount('paid', s.cost),
    ...amount('value', s.value),
    ...amount('counted', counted),
    ...amount('held', held),
    ...amount('unused', unused),
    calls: lines.reduce((sum, l) => sum + l.calls, 0),
    lines,
  };
}

/** The statements of the epochs the node funded, newest first, at most `STATEMENTS_LIMIT`. */
export async function statementsView(buyer: Buyer, gateway: StatementSources): Promise<StatementsAnswer> {
  const { epoch: running } = await buyer.chain.getEpochTimes();
  const funded = new Set((await buyer.store.fundedSubscriptions()).map((id) => id.toLowerCase()));
  // Each recorded funding's epoch, by its subscription id, and the running epoch, newest first.
  const epochs: number[] = [];
  let unmatched = funded.size;
  for (let epoch = running; epoch >= 1 && epochs.length < STATEMENTS_LIMIT && (epoch === running || unmatched > 0); epoch--) {
    const recorded = funded.has(subscriptionIdOf(buyer.buyerWallet, epoch));
    if (recorded) unmatched--;
    if (recorded || epoch === running) epochs.push(epoch);
  }
  let settled = settledStatements.get(buyer);
  if (!settled) settledStatements.set(buyer, (settled = new Map()));
  const ledger = gateway.keys.ledger;
  const statements: Statement[] = [];
  for (const epoch of epochs) {
    const kept = settled.get(epoch);
    if (kept) {
      statements.push(kept);
      continue;
    }
    const subscription = await buyer.chain.getSubscription(subscriptionIdOf(buyer.buyerWallet, epoch));
    if (!subscription) continue;
    // Made final: its reconciliation is kept. Ended long enough with no calls: nothing of it can land.
    let rows = ledger.final(epoch);
    const done = rows !== undefined || (epoch < running - 1 && ledger.callsOf(epoch).length === 0);
    rows ??= done ? [] : (await gateway.reconciliation(epoch)).rows;
    const statement = await statementOf(buyer, subscription, epoch < running, rows);
    if (done) settled.set(epoch, statement);
    statements.push(statement);
  }
  return { statements };
}
