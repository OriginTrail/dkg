// SPDX-License-Identifier: Apache-2.0

/**
 * The seller's ledger (OT-RFC-27): every call it served, and what became of
 * its receipt. States: `served`, then `sent` in a batch, then `landed`,
 * `refused` (with the fault the chain named) or `missed` (the epoch ended
 * before it landed). A batch that reverts puts its receipts back to `served`.
 *
 * One journal, each change appended before it is acted on: a call before its
 * answer goes back, a batch before it is broadcast, with its wallet, nonce and
 * signed transaction, and each speed-up's hash before that is broadcast. So
 * after a crash every `sent` batch can be resolved from the chain, or sent
 * again as it was signed, and nothing is lost or sent twice.
 *
 * An ended epoch is pruned once none of its batches is still `sent`: its calls
 * give way to a summary, and its batches that landed are kept, which is what
 * Operate shows. Writes and pruning take turns.
 *
 * A journal that cannot be read is moved aside, and the ledger starts empty in
 * a new one; entries that lack the shape of their type are left out, after a
 * copy of the journal as it was. Each is logged.
 */
import { join } from 'node:path';
import { isAddress } from 'ethers';
import { Journal, KeyedLock, setAside } from './journal.js';
import { receiptFromWire, requestFromWire, serveResultFromWire, serveUsageFromWire, type ReceiptWire, type ServeResult, type ServeUsage, type ServiceRequestWire } from './wire.js';

/**
 * What the ledger keeps of a call to a call service: its kind, the digest of its inputs, and its output's size, not
 * the output, which can be large. A repeat of the call is answered from the seller's memory, or by its backend again.
 */
export interface CallRecord {
  kind: string;
  /** keccak256 of the call's inputs as RFC 8785 JSON (calls.ts). */
  inputsDigest: string;
  outputBytes: number;
  /**
   * An operation's call: the operation, by its graph and IRI. Its service id changes with what it runs, so a repeat
   * finds the operation by this once it is sold under another id, after a restart too.
   */
  operation?: { contextGraphId: string; operationIri: string };
}

/** One served call, as the ledger keeps it: a model's, with its result, or a call service's, with its `call`. */
export interface ServedCall {
  requestDigest: string;
  /** Wallet named by the checked subscription, absent in older journals. */
  buyer?: string;
  subscriptionId: string;
  budgetIndex: number;
  /** The subscription's epoch. */
  epoch: number;
  /** The request as served: `seller` is this node's identity. */
  request: ServiceRequestWire;
  signature: string;
  receipt: ReceiptWire;
  receiptSignature: string;
  /** A model's call: text, or tool calls with text or none, what the receipt commits to. */
  result?: ServeResult;
  /** A call service's call. */
  call?: CallRecord;
  /** How its units split; absent from calls served before it was kept. */
  usage?: ServeUsage;
  /** The peer that sent the call, as its connection authenticated it: the only one its answer goes to again. */
  peerId?: string;
}

export type ReceiptState = 'served' | 'sent' | 'landed' | 'refused' | 'missed';

/** A batch, from its send: its hashes (the first, then each speed-up's), wallet, nonce and calls; once landed, its transaction. */
export interface BatchRecord {
  batchId: string;
  epoch: number;
  /** Chain seconds when it was sent. */
  at: number;
  hashes: string[];
  wallet: string;
  nonce: number | null;
  /** Its first transaction as signed, which can be sent again; none in records from before it was kept, nor once pruned. */
  signedTx?: string;
  /** Its calls' request digests; none once its epoch is pruned. */
  digests: string[];
  items: number;
  state: 'sent' | 'landed' | 'reverted';
  txHash?: string;
  blockNumber?: number;
  gasUsed?: string;
  /** What each unit of its gas cost, in wei, where its receipt said: its execution gas is gasUsed × gasPrice. */
  gasPrice?: string;
  value?: string;
  counted?: string;
}

/** What an epoch's calls came to (the node API's `SellerStatus.ledger`). */
export interface EpochSummary {
  epoch: number;
  counts: Record<ReceiptState, number>;
  /** The value of receipts served or sent, not landed yet. */
  heldValue: string;
  landedValue: string;
  counted: string;
}

/** The transaction that landed a batch. */
export interface LandedTx {
  hash: string;
  blockNumber: number;
  gasUsed: bigint;
  gasPrice?: bigint;
}

type Entry =
  | ({ type: 'served' } & ServedCall)
  | { type: 'sent'; batchId: string; epoch: number; at: number; hash: string; wallet: string; nonce: number | null; digests: string[]; signedTx?: string }
  | { type: 'speedup'; batchId: string; hash: string }
  | {
    type: 'landed'; batchId: string | null; tx: { hash: string; blockNumber: number; gasUsed: string; gasPrice?: string } | null; digests: string[]; counted: Record<string, string>;
    /** When it was recorded, by this host's clock, in ms: none in entries of earlier releases. */
    recordedAt?: number;
  }
  | { type: 'reverted'; batchId: string }
  | { type: 'refused'; digest: string; fault: string }
  | { type: 'missed'; digests: string[] }
  | { type: 'summary'; summary: EpochSummary; batches: BatchRecord[] };

export interface SellerReceiptActivitySnapshot {
  readonly epoch: number;
  readonly pruned: boolean;
  readonly receipts: readonly SellerReceiptActivity[];
}

export interface SellerReceiptActivity {
  readonly requestDigest: string;
  readonly completedAt: number;
  readonly serviceId: string;
  readonly subscriptionId: string;
  readonly budgetIndex: number;
  readonly buyer?: string;
  readonly units: string;
  readonly valueWei: string;
  readonly state: ReceiptState;
  readonly tx?: string;
  readonly counted?: bigint;
  readonly fault?: string;
}

const ACTIVITY_LIMIT = 200;

interface CallState {
  call: ServedCall;
  state: ReceiptState;
  fault?: string;
  counted?: bigint;
  tx?: string;
}

const isOpen = (state: ReceiptState) => state === 'served' || state === 'sent';

const budgetKey = (subscriptionId: string, budgetIndex: number) => `${subscriptionId}:${budgetIndex}`;

const sumOf = (values: Iterable<bigint>): bigint => {
  let sum = 0n;
  for (const value of values) sum += value;
  return sum;
};

/** What the receipts of these calls are worth. */
const worthOf = (calls: readonly ServedCall[]): bigint => sumOf(calls.map(({ receipt }) => BigInt(receipt.valueWei)));

/**
 * Read errors for which the journal stays where it is and the load fails: those that may pass (the disk, or too
 * many open files), and a permission the operator can restore, whose journal still holds the epoch's receipts.
 */
const KEEPING_READ_ERRORS = new Set(['EAGAIN', 'EBUSY', 'EINTR', 'EIO', 'EMFILE', 'ENFILE', 'ENOMEM', 'EACCES', 'EPERM']);

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * How long a receipt recorded as landed is one that landed lately, in ms, also over a restart: a balance read by then may
 * lack it still, from an endpoint that is behind. One further behind than that would be of no use to a node at all.
 */
const LATELY_MS = 10 * 60_000;

/** A call as its budget counts it while it is served. */
type HeldCall = Pick<ServedCall, 'requestDigest' | 'subscriptionId' | 'budgetIndex'>;
type CallToHold = HeldCall & { maxValueWei: bigint };

/** A budget's balance, and which of its receipts (`receiptsOf`) it has, or may have, by request digest. */
interface KnownBalance {
  left: bigint;
  has: ReadonlySet<string>;
}

export class SellerLedger {
  private readonly journal: Journal<unknown>;
  private readonly lock = new KeyedLock();
  private readonly calls = new Map<string, CallState>();
  private readonly batches = new Map<string, BatchRecord>();
  private readonly summaries = new Map<number, EpochSummary>();
  private readonly nonces = new Map<string, Map<string, string>>();
  /** subscription id and budget index => the value of its receipts served or sent. */
  private readonly open = new Map<string, bigint>();
  /** The receipts that landed lately, and any that did before and were not dropped yet, by request digest (`landedLately`). */
  private readonly lately = new Map<string, { call: ServedCall; at: number }>();
  /**
   * subscription id and budget index => its calls being served, by request digest, each at the most it may cost. In
   * memory alone: a call that a stop cuts short has no receipt, and owes nothing.
   */
  private readonly serving = new Map<string, Map<string, bigint>>();

  constructor(dir: string, private readonly log?: (message: string) => void) {
    this.journal = new Journal(join(dir, 'seller-ledger.jsonl'));
  }

  /**
   * Read the journal back. One that cannot be read is moved aside and the
   * ledger starts empty, in a new one: its calls are in the copy. Entries that
   * lack the shape of their type are left out, and the journal is written
   * again without them, after a copy of it as it was. A read error that may
   * pass (the disk, or too many open files), or a permission it lacks, fails
   * the load and moves nothing: selling stays off until it reads.
   */
  async load(): Promise<void> {
    const file = this.journal.file;
    let entries: unknown[];
    try {
      entries = await this.journal.read();
    } catch (err) {
      if (KEEPING_READ_ERRORS.has((err as { code?: string }).code ?? '')) throw err;
      const aside = await setAside(file);
      this.log?.(`[marketplace] the seller's ledger ${file} could not be read (${messageOf(err)}); it was moved to ${aside}, and the ledger starts empty`);
      return;
    }
    const kept = entriesFrom(entries);
    for (const entry of kept) this.apply(entry);
    const left = entries.length - kept.length;
    if (left === 0) return;
    try {
      const aside = await setAside(file, 'copy');
      await this.journal.replace(kept);
      this.log?.(`[marketplace] ${left} entries of the seller's ledger could not be read and were left out; the journal as it was is at ${aside}`);
    } catch (err) {
      this.log?.(`[marketplace] ${left} entries of the seller's ledger could not be read and were left out, but the journal was not copied and written again: ${messageOf(err)}`);
    }
  }

  // -------------------------------------------------------------- reads

  served(digest: string): ServedCall | undefined {
    return this.calls.get(digest)?.call;
  }

  stateOf(digest: string): ReceiptState | undefined {
    return this.calls.get(digest)?.state;
  }

  /** A lookup hint only. Verify the full signed request and peer before replay. */
  servedByNonce(subscriptionId: string, nonce: string): ServedCall | undefined {
    const digest = this.nonces.get(subscriptionId)?.get(nonce);
    return digest === undefined ? undefined : this.served(digest);
  }

  nonceUsed(subscriptionId: string, nonce: string): boolean {
    return this.nonces.get(subscriptionId)?.has(nonce) ?? false;
  }

  /** The value of a budget's receipts that have not landed, nor been refused or missed. */
  unlanded(subscriptionId: string, budgetIndex: number): bigint {
    return this.open.get(budgetKey(subscriptionId, budgetIndex)) ?? 0n;
  }

  /** What a budget's calls may still take of it: its receipts not landed, and the most its calls being served may cost. */
  owed(subscriptionId: string, budgetIndex: number): bigint {
    return this.unlanded(subscriptionId, budgetIndex) + this.beingServed(budgetKey(subscriptionId, budgetIndex));
  }

  /** The most that a budget's calls being served may cost, by its key. */
  private beingServed(budget: string): bigint {
    return sumOf(this.serving.get(budget)?.values() ?? []);
  }

  /**
   * A budget's calls whose receipts landed lately: a balance may lack those that had when its read began, however long that
   * takes. With them come the ones that had `before`, at such a moment, even if that is long ago by now.
   */
  landedLately(subscriptionId: string, budgetIndex: number, before: readonly ServedCall[] = []): ServedCall[] {
    const longAgo = Date.now() - LATELY_MS;
    for (const [digest, { at }] of this.lately) if (at <= longAgo) this.lately.delete(digest);
    const now = [...this.lately.values()].map(({ call }) => call)
      .filter((call) => call.subscriptionId === subscriptionId && call.budgetIndex === budgetIndex);
    return [...new Map([...before, ...now].map((call) => [call.requestDigest, call])).values()];
  }

  /** A budget's receipts that a balance may have or lack: those not recorded as landed, and those `landedLately` gives. */
  receiptsOf(subscriptionId: string, budgetIndex: number, before: readonly ServedCall[]): { call: ServedCall; state: ReceiptState }[] {
    const open = [...(this.nonces.get(subscriptionId)?.values() ?? [])].flatMap((digest) => this.calls.get(digest) ?? [])
      .filter(({ call, state }) => call.budgetIndex === budgetIndex && isOpen(state));
    return [
      ...open.map(({ call, state }) => ({ call, state })),
      ...this.landedLately(subscriptionId, budgetIndex, before).map((call) => ({ call, state: 'landed' as const })),
    ];
  }

  /** What a budget's receipts in batches under way are worth, by its key. */
  private underWay(budget: string): bigint {
    const calls = this.pendingBatches().flatMap(({ digests }) => digests).flatMap((digest) => this.calls.get(digest) ?? []);
    return worthOf(calls.filter(({ call, state }) => state === 'sent' && budgetKey(call.subscriptionId, call.budgetIndex) === budget).map(({ call }) => call));
  }

  /** The calls in `state`, of `epoch` or of every epoch. */
  inState(state: ReceiptState, epoch?: number): ServedCall[] {
    return [...this.calls.values()].filter((c) => c.state === state && (epoch === undefined || c.call.epoch === epoch)).map((c) => c.call);
  }

  /** Newest retained receipt states from one epoch. */
  activitySnapshot(epoch: number): SellerReceiptActivitySnapshot {
    if (this.summaries.has(epoch)) return { epoch, pruned: true, receipts: [] };
    const receipts = [...this.calls.values()]
      .filter(row => row.call.epoch === epoch)
      .reverse()
      .sort((a, b) => b.call.receipt.completedAt - a.call.receipt.completedAt)
      .slice(0, ACTIVITY_LIMIT)
      .map(({ call, state, fault, counted, tx }) => ({
        requestDigest: call.requestDigest,
        completedAt: call.receipt.completedAt,
        serviceId: call.request.serviceId,
        subscriptionId: call.subscriptionId,
        budgetIndex: call.budgetIndex,
        buyer: call.buyer,
        units: call.receipt.units,
        valueWei: call.receipt.valueWei,
        state,
        tx,
        counted,
        fault,
      }));
    return { epoch, pruned: false, receipts };
  }

  pendingBatches(): BatchRecord[] {
    return [...this.batches.values()].filter((b) => b.state === 'sent');
  }

  batch(batchId: string): BatchRecord | undefined {
    return this.batches.get(batchId);
  }

  /** The batches that landed, newest first, at most `limit`. */
  landedBatches(limit: number): BatchRecord[] {
    return [...this.batches.values()].filter((b) => b.state === 'landed').sort((a, b) => b.at - a.at).slice(0, limit);
  }

  /** The batches that landed or reverted, newest first, at most `limit`: those whose fate is known. */
  resolvedBatches(limit: number): BatchRecord[] {
    return [...this.batches.values()].filter((b) => b.state !== 'sent').sort((a, b) => b.at - a.at).slice(0, limit);
  }

  /** The epochs it holds, with calls or pruned to a summary, oldest first. */
  epochs(): number[] {
    return [...new Set([...this.summaries.keys(), ...[...this.calls.values()].map((c) => c.call.epoch)])].sort((a, b) => a - b);
  }

  /** An epoch's counts by state, the value held, landed and counted, and its batches, oldest first. */
  epochReport(epoch: number): { summary: EpochSummary; batches: BatchRecord[] } {
    const batches = [...this.batches.values()].filter((b) => b.epoch === epoch);
    const kept = this.summaries.get(epoch);
    if (kept) return { summary: kept, batches };
    const counts: Record<ReceiptState, number> = { served: 0, sent: 0, landed: 0, refused: 0, missed: 0 };
    let held = 0n;
    let landed = 0n;
    let counted = 0n;
    for (const c of this.calls.values()) {
      if (c.call.epoch !== epoch) continue;
      counts[c.state]++;
      const value = BigInt(c.call.receipt.valueWei);
      if (isOpen(c.state)) held += value;
      if (c.state === 'landed') {
        landed += value;
        counted += c.counted ?? 0n;
      }
    }
    return { summary: { epoch, counts, heldValue: held.toString(), landedValue: landed.toString(), counted: counted.toString() }, batches };
  }

  // -------------------------------------------------------------- writes

  /**
   * Count a call to serve at the most it may cost, until its receipt is recorded or it is let go (`letGo`), if its budget
   * covers that beside what the budget's other calls may still take. `left` is the budget's balance, and `before` the
   * receipts that had `landedLately` when its read began. It may lack them, or any that landed since: `'unsure'` when it
   * would not cover the call then. It may have those of a batch under way, though they count as owed until that is recorded
   * as landed: `'landing'` when it covers the call only then.
   */
  hold(call: CallToHold, left: bigint, before: readonly ServedCall[]): 'held' | 'short' | 'unsure' | 'landing' {
    const { subscriptionId, budgetIndex } = call;
    const over = left - this.owed(subscriptionId, budgetIndex) - call.maxValueWei;
    if (over < 0n) return over + this.underWay(budgetKey(subscriptionId, budgetIndex)) >= 0n ? 'landing' : 'short';
    if (over < worthOf(this.landedLately(subscriptionId, budgetIndex, before))) return 'unsure';
    this.startServing(call);
    return 'held';
  }

  /** The same where it is known which receipts a balance has: each of them has to cover the call beside those that it lacks. */
  holdBy(call: CallToHold, balances: readonly KnownBalance[], before: readonly ServedCall[]): boolean {
    const { subscriptionId, budgetIndex, maxValueWei } = call;
    const receipts = this.receiptsOf(subscriptionId, budgetIndex, before).map((receipt) => receipt.call);
    const taken = this.beingServed(budgetKey(subscriptionId, budgetIndex)) + maxValueWei;
    const covered = balances.every(({ left, has }) => left - worthOf(receipts.filter(({ requestDigest }) => !has.has(requestDigest))) >= taken);
    if (covered) this.startServing(call);
    return covered;
  }

  private startServing({ requestDigest, subscriptionId, budgetIndex, maxValueWei }: CallToHold): void {
    const budget = budgetKey(subscriptionId, budgetIndex);
    this.serving.set(budget, (this.serving.get(budget) ?? new Map<string, bigint>()).set(requestDigest, maxValueWei));
  }

  /** A call no longer served: what it still held is given back. */
  letGo({ requestDigest, subscriptionId, budgetIndex }: HeldCall): void {
    const budget = budgetKey(subscriptionId, budgetIndex);
    const calls = this.serving.get(budget);
    calls?.delete(requestDigest);
    if (calls?.size === 0) this.serving.delete(budget);
  }

  /** A call served, with its receipt, whose value counts from then in place of what the call held. */
  async recordServed(call: ServedCall): Promise<void> {
    await this.write({ type: 'served', ...call });
  }

  async recordSent(batch: {
    batchId: string; epoch: number; at: number; hash: string; wallet: string; nonce: number | null; digests: string[]; signedTx?: string;
  }): Promise<void> {
    await this.write({ type: 'sent', ...batch });
  }

  async recordSpeedup(batchId: string, hash: string): Promise<void> {
    await this.write({ type: 'speedup', batchId, hash });
  }

  /**
   * Receipts that landed: by a batch of this node's (`batchId`, with the
   * transaction that landed it), or seen landed by their nonces. `counted`
   * is what each counted, by request digest, where it is known.
   */
  async recordLanded(batchId: string | null, tx: LandedTx | null, digests: string[], counted: Record<string, string> = {}): Promise<void> {
    if (digests.length === 0 && !batchId) return;
    const landedTx = tx ? { hash: tx.hash, blockNumber: tx.blockNumber, gasUsed: tx.gasUsed.toString(), ...(tx.gasPrice === undefined ? {} : { gasPrice: tx.gasPrice.toString() }) } : null;
    await this.write({ type: 'landed', batchId, tx: landedTx, digests, counted, recordedAt: Date.now() });
  }

  async recordReverted(batchId: string): Promise<void> {
    await this.write({ type: 'reverted', batchId });
  }

  async recordRefused(digest: string, fault: string): Promise<void> {
    await this.write({ type: 'refused', digest, fault });
  }

  async recordMissed(digests: string[]): Promise<void> {
    if (digests.length > 0) await this.write({ type: 'missed', digests });
  }

  /** Prune the epochs before `beforeEpoch` that have no batch still `sent`. */
  async prune(beforeEpoch: number): Promise<void> {
    await this.lock.run('journal', async () => {
      const ended = new Set([...this.calls.values()].map((c) => c.call.epoch).filter((e) => e < beforeEpoch));
      for (const b of this.pendingBatches()) ended.delete(b.epoch);
      if (ended.size === 0) return;
      const kept: Entry[] = [];
      for (const epoch of new Set([...this.summaries.keys(), ...ended])) {
        const { summary, batches } = this.epochReport(epoch);
        kept.push({ type: 'summary', summary, batches: batches.filter((b) => b.state !== 'sent').map(({ signedTx: _signed, ...b }) => ({ ...b, digests: [] })) });
      }
      for (const entry of entriesFrom(await this.journal.read())) {
        const epoch = this.epochOf(entry);
        if (entry.type !== 'summary' && !(epoch !== undefined && ended.has(epoch))) kept.push(entry);
      }
      await this.journal.replace(kept);
      for (const map of [this.calls, this.batches, this.summaries, this.nonces, this.open, this.lately]) map.clear();
      for (const entry of kept) this.apply(entry);
    });
  }

  // ------------------------------------------------------------ the fold

  private async write(entry: Entry): Promise<void> {
    await this.lock.run('journal', async () => {
      await this.journal.append(entry);
      this.apply(entry);
    });
  }

  /** The epoch an entry belongs to, if it belongs to one. */
  private epochOf(entry: Entry): number | undefined {
    switch (entry.type) {
      case 'served': return entry.epoch;
      case 'sent': return entry.epoch;
      case 'speedup':
      case 'reverted': return this.batches.get(entry.batchId)?.epoch;
      // Neither is written without a receipt.
      case 'landed': return entry.batchId ? this.batches.get(entry.batchId)?.epoch : this.calls.get(entry.digests[0]!)?.call.epoch;
      case 'refused': return this.calls.get(entry.digest)?.call.epoch;
      case 'missed': return this.calls.get(entry.digests[0]!)?.call.epoch;
      default: return undefined;
    }
  }

  private apply(entry: Entry): void {
    switch (entry.type) {
      case 'served': {
        const { type: _served, ...call } = entry;
        this.calls.set(call.requestDigest, { call, state: 'served' });
        const index = this.nonces.get(call.subscriptionId) ?? new Map<string, string>();
        index.set(call.request.nonce, call.requestDigest);
        this.nonces.set(call.subscriptionId, index);
        // In one step, so a check of the budget meanwhile counts the call once: at what it held, or at its receipt's value.
        this.letGo(call);
        this.addOpen(call, 1n);
        return;
      }
      case 'sent':
        this.batches.set(entry.batchId, {
          batchId: entry.batchId, epoch: entry.epoch, at: entry.at, hashes: [entry.hash], wallet: entry.wallet, nonce: entry.nonce,
          digests: entry.digests, items: entry.digests.length, state: 'sent', signedTx: entry.signedTx,
        });
        for (const d of entry.digests) this.setState(d, 'sent');
        return;
      case 'speedup':
        this.batches.get(entry.batchId)?.hashes.push(entry.hash);
        return;
      case 'landed': {
        const batch = entry.batchId ? this.batches.get(entry.batchId) : undefined;
        if (batch) {
          batch.state = 'landed';
          if (entry.tx) Object.assign(batch, { txHash: entry.tx.hash, blockNumber: entry.tx.blockNumber, gasUsed: entry.tx.gasUsed });
          batch.value = this.valueOf(batch.digests);
          batch.counted = Object.values(entry.counted).reduce((v, c) => v + BigInt(c), 0n).toString();
          // Earlier releases kept no gas price: a batch without one has its execution gas unknown.
          const gasPrice = entry.tx?.gasPrice;
          if (gasPrice !== undefined && /^\d+$/.test(gasPrice)) batch.gasPrice = gasPrice;
        }
        for (const d of entry.digests) {
          const counted = entry.counted[d];
          this.setState(d, 'landed', {
            ...(counted === undefined ? {} : { counted: BigInt(counted) }),
            ...(batch?.txHash ? { tx: batch.txHash } : {}),
          });
          // In the step that ends its counting as owed, so a check of the budget counts it as the one or the other.
          this.landedAt(d, entry.recordedAt);
        }
        return;
      }
      case 'reverted': {
        const batch = this.batches.get(entry.batchId);
        if (!batch) return;
        batch.state = 'reverted';
        // What it would have landed, kept once a prune drops its calls.
        batch.value = this.valueOf(batch.digests);
        for (const d of batch.digests) if (this.calls.get(d)?.state === 'sent') this.setState(d, 'served');
        return;
      }
      case 'refused':
        this.setState(entry.digest, 'refused', { fault: entry.fault });
        return;
      case 'missed':
        for (const d of entry.digests) this.setState(d, 'missed');
        return;
      case 'summary':
        this.summaries.set(entry.summary.epoch, entry.summary);
        for (const b of entry.batches) this.batches.set(b.batchId, b);
        return;
    }
  }

  private setState(digest: string, state: ReceiptState, more: Pick<CallState, 'fault' | 'counted' | 'tx'> = {}): void {
    const c = this.calls.get(digest);
    if (!c) return;
    // A receipt only leaves the open states: `sent` goes back to `served`, and nothing comes back from the others.
    if (isOpen(c.state) && !isOpen(state)) this.addOpen(c.call, -1n);
    this.calls.set(digest, { ...c, state, ...more });
  }

  /** A receipt was recorded as landed `at` a time. Where the journal has none, that was long ago. */
  private landedAt(digest: string, at: unknown): void {
    const call = this.served(digest);
    if (call && isWhole(at)) this.lately.set(digest, { call, at });
  }

  /** The value of the receipts these digests name, as a decimal string of wei. */
  private valueOf(digests: readonly string[]): string {
    return digests.reduce((v, d) => v + BigInt(this.calls.get(d)?.call.receipt.valueWei ?? '0'), 0n).toString();
  }

  private addOpen(call: ServedCall, sign: bigint): void {
    const key = budgetKey(call.subscriptionId, call.budgetIndex);
    this.open.set(key, (this.open.get(key) ?? 0n) + sign * BigInt(call.receipt.valueWei));
  }
}

// ----------------------------------------------------- entries read back

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isString = (v: unknown): v is string => typeof v === 'string';
const isWhole = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);
const isDecimal = (v: unknown): v is string => typeof v === 'string' && /^\d+$/.test(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);
const isNonce = (v: unknown) => v === null || isWhole(v);

/** A call service's call as the ledger keeps it (`CallRecord`). */
const isCallRecord = (c: unknown): boolean => isRecord(c) && isString(c.kind) && c.kind !== ''
  && isString(c.inputsDigest) && /^0x[0-9a-f]{64}$/.test(c.inputsDigest) && isWhole(c.outputBytes) && c.outputBytes >= 0
  && (c.operation === undefined
    || (isRecord(c.operation) && isString(c.operation.contextGraphId) && isString(c.operation.operationIri)));

/**
 * A served call as landing reads it, or `null`: its request and receipt as the wire takes them; a model's result and
 * usage as the wire decodes them, in their places, so a well-formed line written again is the same line; or a call
 * service's call, without result or usage.
 */
function servedCallFrom(e: Record<string, unknown>): Entry | null {
  let result: ServeResult | undefined;
  try {
    requestFromWire(e.request);
    receiptFromWire(e.receipt);
    if (e.call === undefined) result = serveResultFromWire(e.result);
  } catch {
    return null;
  }
  if (e.call !== undefined && (!isCallRecord(e.call) || e.result !== undefined || e.usage !== undefined)) return null;
  const usage = e.usage === undefined ? undefined : serveUsageFromWire(e.usage);
  const ok = isString(e.requestDigest) && isString(e.subscriptionId) && isWhole(e.budgetIndex) && isWhole(e.epoch)
    && isString(e.signature) && isString(e.receiptSignature)
    && (e.usage === undefined || usage !== undefined)
    && (e.peerId === undefined || isString(e.peerId));
  if (!ok) return null;
  const entry: Record<string, unknown> = { ...e, ...(result ? { result } : {}), ...(usage ? { usage } : {}) };
  if (typeof entry.buyer !== 'string' || !isAddress(entry.buyer)) delete entry.buyer;
  return entry as Entry;
}

function isBatchRecord(b: unknown): boolean {
  return isRecord(b) && isString(b.batchId) && isWhole(b.epoch) && isWhole(b.at) && isStrings(b.hashes) && isString(b.wallet)
    && isNonce(b.nonce) && isStrings(b.digests) && isWhole(b.items) && ['sent', 'landed', 'reverted'].includes(b.state as string);
}

/**
 * A line read back from the journal as the entry the ledger keeps, or `null` for one that lacks the shape of its type:
 * one that did not would stop every tick that reads it. The one way in from the journal, for the load and a prune
 * alike: a served call is decoded (`servedCallFrom`), every other known entry checked and kept as it is, and an entry of
 * a type this version does not know is kept, and ignored.
 */
function entryFrom(e: unknown): Entry | null {
  if (!isRecord(e)) return null;
  const checked = (ok: boolean) => (ok ? (e as Entry) : null);
  switch (e.type) {
    case 'served': return servedCallFrom(e);
    case 'sent':
      return checked(isString(e.batchId) && isWhole(e.epoch) && isWhole(e.at) && isString(e.hash) && isString(e.wallet) && isNonce(e.nonce)
        && isStrings(e.digests) && (e.signedTx === undefined || isString(e.signedTx)));
    case 'speedup': return checked(isString(e.batchId) && isString(e.hash));
    case 'landed':
      return checked((e.batchId === null || isString(e.batchId)) && isStrings(e.digests) && isRecord(e.counted) && Object.values(e.counted).every(isDecimal)
        && (e.tx === null || (isRecord(e.tx) && isString(e.tx.hash) && isWhole(e.tx.blockNumber) && isDecimal(e.tx.gasUsed))));
    case 'reverted': return checked(isString(e.batchId));
    case 'refused': return checked(isString(e.digest) && isString(e.fault));
    case 'missed': return checked(isStrings(e.digests));
    case 'summary':
      return checked(isRecord(e.summary) && isWhole(e.summary.epoch) && isRecord(e.summary.counts) && Array.isArray(e.batches) && e.batches.every(isBatchRecord));
    default: return checked(isString(e.type));
  }
}

/** The lines read back from the journal as the entries the ledger keeps, those that lack their shape left out. */
function entriesFrom(lines: readonly unknown[]): Entry[] {
  return lines.flatMap((line) => {
    const entry = entryFrom(line);
    return entry ? [entry] : [];
  });
}
