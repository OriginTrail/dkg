// SPDX-License-Identifier: Apache-2.0

/**
 * The gateway's reading of its journals as releases before the buyer ledger
 * have it (gateway.ts at testnet-canary 12406cc941): `load`, with the members
 * it reads into and the helpers it calls, copied as they were. The rest of the
 * gateway (serving, its job) is left out, and `unsettled` notes the sellers it
 * would take out of routing instead of telling a router.
 */
import { join } from 'node:path';
import { Journal } from '../../../src/journal.js';
import type { ReconciledRow } from '../../../src/reconcile.js';
import { CallBook, type HeldReceipt } from './gateway-book.js';
import type { AccessKeys } from './keys.js';

/** The calls one seller may refuse or leave unanswered in an epoch before it is out of routing for the rest of it. */
export const MAX_UNSETTLED_PER_SELLER = 8;

/** An epoch made final: its reconciliation, kept once its receipts are dropped. */
interface FinalEpoch {
  type: 'final';
  epoch: number;
  rows: ReconciledRow[];
}

type NonceEntry = { epoch: number; subscriptionId: string; seller: string; nonce: string };

const isFinal = (e: HeldReceipt | FinalEpoch): e is FinalEpoch => (e as FinalEpoch).type === 'final';

export class LegacyGatewayJournals {
  private readonly receipts: Journal<HeldReceipt | FinalEpoch>;
  private readonly nonceLog: Journal<NonceEntry>;
  readonly nonces = new Map<string, bigint>();
  /** The calls sent and not made final, and what each may still cost. */
  readonly book: CallBook;
  /** The epochs with calls or nonce counters not made final. */
  readonly epochs = new Set<number>();
  readonly finals = new Map<number, ReconciledRow[]>();
  /** The sellers `unsettled` would take out of routing, each with its epoch. */
  readonly failed: Array<{ seller: bigint; epoch: number }> = [];

  constructor(dir: string, keys: AccessKeys) {
    this.receipts = new Journal(join(dir, 'buyer-receipts.jsonl'));
    this.nonceLog = new Journal(join(dir, 'buyer-nonces.jsonl'));
    this.book = new CallBook(keys);
  }

  /** What this node's calls on a budget not seen landed may still cost. */
  heldValue(subscriptionId: string, budgetIndex: number): bigint {
    return this.book.heldValue(`${subscriptionId.toLowerCase()}:${budgetIndex}`);
  }

  /** Read the calls kept, the epochs made final and the nonce counters. Call once before serving. */
  async load(): Promise<void> {
    for (const n of await this.nonceLog.read()) {
      this.noteNonce(n.subscriptionId, n.seller, BigInt(n.nonce));
      this.epochs.add(n.epoch);
    }
    // A call's last record is what the node knows of it.
    const calls = new Map<string, HeldReceipt>();
    for (const e of await this.receipts.read()) {
      if (isFinal(e)) this.finals.set(e.epoch, e.rows);
      else calls.set(e.callId, e);
    }
    for (const r of [...calls.values()].sort((a, b) => a.epoch - b.epoch)) {
      this.book.restore(r);
      this.epochs.add(r.epoch);
      if (r.state === 'open') this.unsettled(r);
    }
  }

  private noteNonce(subscriptionId: string, seller: string, nonce: bigint): void {
    const key = `${subscriptionId}:${seller}`;
    if (nonce > (this.nonces.get(key) ?? -1n)) this.nonces.set(key, nonce);
  }

  private unsettled(r: HeldReceipt): void {
    if (this.book.unsettledBy(r) >= MAX_UNSETTLED_PER_SELLER) this.failed.push({ seller: BigInt(r.seller), epoch: r.epoch });
  }
}
