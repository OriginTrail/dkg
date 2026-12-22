// SPDX-License-Identifier: Apache-2.0

/**
 * The buyer's ledger (OT-RFC-27): what the buyer keeps of its access keys and
 * of its gateway's calls, in one journal, `buyer-ledger.jsonl`:
 *   - each access key as made (`key`), what its calls cost folded in once
 *     compacted, and its revocation (`revoke`);
 *   - each nonce taken (`nonce`), on disk before its request is signed;
 *   - each call's records (`call`): the first written before the call is
 *     sent, then what came back in its place. The record of a call accepted
 *     with its receipt carries what the call charges its key, so accepting a
 *     call and charging its key is one record;
 *   - each epoch made final (`final`): its reconciliation.
 * Every change goes through one append, under one lock, and is applied in the
 * order each kind needs (`takeNonce`, `recordSent`, `recordAccepted`,
 * `recordUnresolved`); an accepted call is settled here whole, its record,
 * its key's charge and the reservation it held given back. One compaction
 * rewrites the journal when an epoch is made final, from what the journal
 * holds: the epoch's calls and nonce counters go, what they cost and what the
 * epoch's end charges fold into each key's total, and its reconciliation is
 * kept.
 *
 * In memory it keeps the keys with what their calls in flight may still cost
 * (reservations, never written down), the calls not made final
 * (gateway-book.ts), the nonce counters and the epochs made final. The book of
 * calls is the ledger's alone: the gateway reads it, marks a call landed and
 * gives back a call's key reservation through the ledger's methods, and the
 * book never touches a key.
 *
 * A node that kept these in the gateway's and the access keys' own journals
 * (`buyer-receipts.jsonl`, `buyer-nonces.jsonl`, `access-keys.jsonl`) has
 * them read once, on its first start with the ledger: the ledger's journal is
 * written from them, on disk before anything is read from it, and they stay
 * where they are. Once the ledger's journal exists, it alone is read, so
 * nothing is written to it before that first read: every change waits for
 * `load`, and fails with it, until the journals it replaces are in.
 *
 * A rollback to a release before the ledger hands its state back to those
 * journals, in the shapes that release reads, and keeps the ledger's journal
 * under another name (`handBackBuyerLedger`): the next start with the ledger
 * reads the journals again, with what that release added to them. So that a
 * hand-back never overwrites what such a release wrote after the import, the
 * ledger records each journal's hash as it read it (`journals`); a ledger with
 * no such record is handed back only over journals that hold no records.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { rename, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { CallBook, exposureOf, isKept, type HeldReceipt, type KeptReceipt, type OpenReceipt, type UnresolvedReceipt } from './gateway-book.js';
import { Journal, KeyedLock, syncDirectory, writeDurably } from './journal.js';
import type { KeptKey } from './keys.js';
import type { ReconciledRow } from './reconcile.js';

export const BUYER_LEDGER_FILE = 'buyer-ledger.jsonl';

/** An access key as made: its scopes and its secret's sha256; once compacted, what its calls cost until then, and the last one's time. */
export interface KeyRecord {
  keyId: string;
  hash: string;
  label: string;
  budget: string;
  services: string[] | null;
  rps: number;
  expiresAt: number | null;
  /** When it was made, in seconds. */
  at: number;
  spent?: string;
  lastUsedAt?: number | null;
}

/** What a call charges its key: wei, at a time in chain seconds. */
export interface KeyCharge {
  keyId: string;
  value: bigint;
  at: number;
}

type KeyEntry = { type: 'key' } & KeyRecord;
type RevokeEntry = { type: 'revoke'; keyId: string; at: number };
type NonceRecord = { type: 'nonce'; epoch: number; subscriptionId: string; seller: string; nonce: string };
type CallRecord = { type: 'call'; charge?: { value: string; at: number } } & HeldReceipt;
/**
 * The journals the ledger replaces in a state the ledger knows, each by its file's sha256, or null where there was
 * none: as its import read them, or as a hand-back was about to write them.
 */
type JournalsRecord = { type: 'journals'; as: 'imported' | 'handing-back'; files: Record<string, string | null> };
type Entry =
  | KeyEntry
  | RevokeEntry
  | NonceRecord
  | CallRecord
  | { type: 'final'; epoch: number; rows: ReconciledRow[] }
  | JournalsRecord;

/** A nonce counter: one per subscription and seller. */
const counterOf = (n: { subscriptionId: string; seller: string }): string => `${n.subscriptionId}:${n.seller}`;

/** A key as the ledger holds it: as the node API shows it but `reserved`, with its secret's hash. */
interface HeldKey {
  key: KeptKey;
  hash: Buffer;
}

/** A key from its record: its list of services a copy, so the record's stays its caller's. */
const keyOf = (r: KeyRecord): KeptKey => ({
  keyId: r.keyId, label: r.label, budget: r.budget, spent: r.spent ?? '0', services: r.services && [...r.services], rps: r.rps,
  expiresAt: r.expiresAt, revoked: false, lastUsedAt: r.lastUsedAt ?? null,
});

/** A key as it leaves the ledger: a copy, its list of services too, so what is done to it changes nothing the ledger holds. */
const copyOf = (k: KeptKey): KeptKey => ({ ...k, services: k.services && [...k.services] });

/** `spent` and `lastUsedAt` of a key record, a charge added: a call charged once its epoch is made final may be older than the last. */
function addCharge(k: { spent?: string; lastUsedAt?: number | null }, value: bigint, at: number): void {
  k.spent = (BigInt(k.spent ?? '0') + value).toString();
  k.lastUsedAt = Math.max(k.lastUsedAt ?? at, at);
}

export class BuyerLedger {
  /** The calls not made final, and what each may still cost: read and changed through the ledger alone. */
  private readonly calls = new CallBook();
  private readonly journal: Journal<Entry>;
  private readonly lock = new KeyedLock();
  private readonly keys = new Map<string, HeldKey>();
  /** keyId => what its calls in flight, or whose cost is not known yet, may still cost. */
  private readonly reserved = new Map<string, bigint>();
  /** Subscription id and seller => the last nonce taken. */
  private readonly nonces = new Map<string, bigint>();
  /** The epochs with calls or nonce counters not made final. */
  private readonly epochs = new Set<number>();
  private readonly finals = new Map<number, ReconciledRow[]>();
  private loading: Promise<void> | undefined;

  constructor(readonly dir: string) {
    this.journal = new Journal(join(dir, BUYER_LEDGER_FILE));
  }

  /** The journal, read once, on first use; a read that fails is tried again at the next use. */
  load(): Promise<void> {
    if (!this.loading) {
      const loading = this.entries().then((entries) => this.replay(entries));
      loading.catch(() => {
        if (this.loading === loading) this.loading = undefined;
      });
      this.loading = loading;
    }
    return this.loading;
  }

  // ---------------------------------------------------------------- keys

  async keyList(): Promise<KeptKey[]> {
    await this.load();
    return [...this.keys.values()].map((k) => copyOf(k.key));
  }

  /**
   * The key whose secret's sha256 is `hash`, a copy, or `undefined` when no key has it. Every key's hash is compared,
   * each in constant time.
   */
  async keyByHash(hash: Buffer): Promise<KeptKey | undefined> {
    await this.load();
    let found: HeldKey | undefined;
    for (const held of this.keys.values()) {
      if (timingSafeEqual(hash, held.hash)) found = held;
    }
    return found && copyOf(found.key);
  }

  /** A key made, on disk then held: `null`, making nothing, when another key has its id, checked under the journal's lock. */
  async makeKey(record: KeyRecord): Promise<KeptKey | null> {
    await this.load();
    return this.lock.run('journal', async () => {
      if (this.keys.has(record.keyId)) return null;
      const entry: KeyEntry = { type: 'key', ...record };
      await this.journal.append(entry);
      this.apply(entry);
      return copyOf(this.keys.get(record.keyId)!.key);
    });
  }

  async revokeKey(keyId: string, at: number): Promise<KeptKey | null> {
    await this.load();
    if (!this.keys.has(keyId)) return null;
    await this.write({ type: 'revoke', keyId, at });
    return copyOf(this.keys.get(keyId)!.key);
  }

  /** Whether `value` of the key's budget could be reserved, and was (`reserveOrLack`). */
  async reserve(keyId: string, value: bigint, epoch?: number): Promise<boolean> {
    return (await this.reserveOrLack(keyId, value, epoch)) === 0n;
  }

  /**
   * Reserve `value` of the key's budget for a call about to be sent, and answer 0; or reserve nothing, and answer what
   * the budget lacks for it beside what the key's calls cost and what is reserved: with `epoch`, by its calls of that
   * epoch (`spentIn`) and for that epoch (`reservedIn`), for a budget that renews each epoch.
   */
  async reserveOrLack(keyId: string, value: bigint, epoch?: number): Promise<bigint> {
    await this.load();
    const held = this.keys.get(keyId);
    if (!held) return value;
    const taken = epoch === undefined ? BigInt(held.key.spent) + this.reservedOf(keyId) : this.spentIn(keyId, epoch) + this.reservedIn(keyId, epoch);
    const lacks = taken + value - BigInt(held.key.budget);
    if (lacks > 0n) return lacks;
    this.hold(keyId, value);
    return 0n;
  }

  /**
   * What a key's calls of `epoch` cost, accepted with their receipts, while the epoch is not made final. A call whose
   * accepted record is still being written, or could not be, is not one of them: it counts at the reservation it
   * holds (`reservedIn`), as a call sent.
   */
  spentIn(keyId: string, epoch: number): bigint {
    return this.calls.callsOf(epoch)
      .filter((r): r is KeptReceipt => r.keyId === keyId && isKept(r))
      .reduce((v, r) => v + BigInt(r.receipt.valueWei), 0n);
  }

  /**
   * What is reserved of a key's budget for `epoch`: all it reserves, less what its calls of earlier epochs whose cost
   * is not known still hold. Those belong to their own epochs, and are given back once each is known to have landed
   * or not.
   */
  reservedIn(keyId: string, epoch: number): bigint {
    const earlier = this.calls.keyHeldBefore(epoch).filter((r) => r.keyId === keyId).reduce((v, r) => v + exposureOf(r), 0n);
    const all = this.reservedOf(keyId);
    return all > earlier ? all - earlier : 0n;
  }

  /** Reserve `value` whatever the key has left: a call whose cost is not known yet. */
  hold(keyId: string, value: bigint): void {
    this.reserved.set(keyId, this.reservedOf(keyId) + value);
  }

  release(keyId: string, value: bigint): void {
    const left = this.reservedOf(keyId) - value;
    if (left > 0n) this.reserved.set(keyId, left);
    else this.reserved.delete(keyId);
  }

  reservedOf(keyId: string): bigint {
    return this.reserved.get(keyId) ?? 0n;
  }

  // ------------------------------------------------------- nonces and calls

  /**
   * The next nonce for the seller on the subscription: taken at once, so two
   * calls never share one, then on disk before it is returned. A write that
   * fails leaves it taken.
   */
  async takeNonce(epoch: number, subscriptionId: string, seller: bigint): Promise<bigint> {
    await this.load();
    const counter = counterOf({ subscriptionId, seller: seller.toString() });
    const nonce = (this.nonces.get(counter) ?? -1n) + 1n;
    this.nonces.set(counter, nonce);
    this.epochs.add(epoch);
    await this.append({ type: 'nonce', epoch, subscriptionId, seller: seller.toString(), nonce: nonce.toString() });
    return nonce;
  }

  /** A call's first record: on disk before it is sent, and counted only then. A call that cannot be written down is not sent. */
  async recordSent(r: OpenReceipt): Promise<void> {
    await this.load();
    await this.append({ type: 'call', ...r });
    this.calls.record(r);
  }

  /**
   * A sent call accepted with its checked receipt, settled in its record's
   * place: on disk first, with what it charges its key, the receipt's value at
   * `at` (chain seconds); then, at once, counted at the receipt's value, its
   * key charged, and the reservation the call held of the key's budget given
   * back. While the record is written the call stays as sent, counting against
   * its key's budget, and its epoch's, at that reservation alone. A write that
   * fails leaves it so, as a restart reads it: its cost not known, its most
   * value held, its key not charged, and its reservation held for its own
   * epoch until the gateway knows whether it landed.
   */
  async recordAccepted(r: KeptReceipt, at: number): Promise<void> {
    await this.load();
    const value = BigInt(r.receipt.valueWei);
    await this.append({ type: 'call', ...r, charge: { value: value.toString(), at } });
    // Read once on disk, before the record takes the call's place: the gateway's job may have given the call's
    // reservation back meanwhile, and a call kept with its receipt holds its key no more.
    const reserved = this.calls.isKeyHeld(r.callId) ? BigInt(r.request.maxValueWei) : 0n;
    this.epochs.add(r.epoch);
    this.calls.record(r);
    this.charged(r.keyId, value, at);
    this.release(r.keyId, reserved);
  }

  /**
   * What came back for a sent call whose cost is not known, in its record's
   * place: `refused`, its receipt failing a check, or `open`, its seller
   * refusing it or never answering. Counted at once, its key's reservation
   * still held, then on disk; a write that fails still leaves it counted while
   * the node runs.
   */
  async recordUnresolved(r: UnresolvedReceipt): Promise<void> {
    await this.load();
    this.epochs.add(r.epoch);
    this.calls.record(r);
    await this.append({ type: 'call', ...r });
  }

  /** The calls whose cost is not known, as read back, oldest epoch first: each its seller refused or never answered. */
  openCalls(): HeldReceipt[] {
    return [...this.epochs].sort((a, b) => a - b).flatMap((e) => this.calls.callsOf(e)).filter((r) => r.state === 'open');
  }

  /** The calls of an epoch not made final, in the order sent. */
  callsOf(epoch: number): HeldReceipt[] {
    return this.calls.callsOf(epoch);
  }

  /** The calls of `epoch` not seen landed. */
  unlandedOf(epoch: number): HeldReceipt[] {
    return this.calls.unlandedOf(epoch);
  }

  /** The refused and open calls of epochs before `epoch` whose key still reserves their most value. */
  keyHeldBefore(epoch: number): HeldReceipt[] {
    return this.calls.keyHeldBefore(epoch);
  }

  /** What a budget's calls not seen landed may still cost; `budget` is its subscription id and index. */
  budgetSnapshot(epoch: number, budgets: string[]) {
    return this.calls.snapshot(epoch, budgets);
  }

  budgetExposure(budget: string) {
    return this.calls.budgetExposure(budget);
  }

  heldValue(budget: string): bigint {
    return this.calls.heldValue(budget);
  }

  /** A call seen landed: out of the value its budget's calls may still cost, in memory. */
  landed(r: HeldReceipt): void {
    this.calls.landed(r);
  }

  /**
   * A refused or open call of an ended epoch that did not land: the reservation it held of its key's budget given
   * back, at the key and most value of the call as kept. A call that holds none gives back nothing.
   */
  releaseCall(r: HeldReceipt): void {
    const kept = this.calls.release(r);
    if (kept) this.release(kept.keyId, exposureOf(kept));
  }

  /** One more call its seller refused or never answered in its epoch: how many so far, until the epoch is made final. */
  unsettledBy(r: HeldReceipt): number {
    return this.calls.unsettledBy(r);
  }

  // ------------------------------------------------------------- epochs

  /** The epochs before `epoch` with calls or nonce counters not made final. */
  epochsBefore(epoch: number): number[] {
    return [...this.epochs].filter((e) => e < epoch);
  }

  /** An epoch made final: its reconciliation. */
  final(epoch: number): ReconciledRow[] | undefined {
    return this.finals.get(epoch);
  }

  /**
   * The one compaction: `epoch`, of subscription `subscriptionId`, made final
   * with its reconciliation `rows`, and `charges`, what its calls whose cost
   * was not known charge their keys now that they landed. The journal is
   * rewritten from what it holds: the epoch's calls and nonce counters dropped,
   * what they and `charges` cost folded into each key's total. On disk, then
   * here, where the epoch's calls leave the book and those that still held
   * their keys' reservations give them back; a rewrite that fails leaves both
   * as they were.
   */
  async finalize(epoch: number, subscriptionId: string, rows: ReconciledRow[], charges: readonly KeyCharge[]): Promise<void> {
    await this.load();
    await this.lock.run('journal', async () => {
      await this.journal.replace(compacted(await this.journal.read(), epoch, rows, charges));
    });
    for (const c of charges) this.charged(c.keyId, c.value, c.at);
    this.finals.set(epoch, rows);
    for (const r of this.calls.drop(epoch, subscriptionId)) this.release(r.keyId, exposureOf(r));
    this.epochs.delete(epoch);
    for (const key of this.nonces.keys()) if (key.startsWith(subscriptionId)) this.nonces.delete(key);
  }

  /** Migrate receipts in place, preserving charge records, nonces and journal order. */
  async saveReceiptDigests(digests: ReadonlyMap<string, string>): Promise<void> {
    if (!digests.size) return;
    await this.lock.run('journal', async () => {
      const entries = await this.journal.read();
      for (const e of entries) {
        if (e.type === 'call' && isKept(e)) e.receiptDigest ??= digests.get(e.callId);
      }
      await this.journal.replace(entries);
      for (const epoch of this.epochs) {
        for (const call of this.calls.callsOf(epoch)) {
          if (isKept(call)) call.receiptDigest ??= digests.get(call.callId);
        }
      }
    });
  }

  // --------------------------------------------------------- the journal

  /** A key made or revoked: on disk, then applied. */
  private async write(entry: KeyEntry | RevokeEntry): Promise<void> {
    await this.lock.run('journal', async () => {
      await this.journal.append(entry);
      this.apply(entry);
    });
  }

  /** An entry on disk; its caller applies it, before or after, as its kind needs. */
  private async append(entry: Entry): Promise<void> {
    await this.lock.run('journal', () => this.journal.append(entry));
  }

  /**
   * The journal's entries; on a node's first start with the ledger, those of the journals it replaces, written as its
   * own first, after their hashes, taken before they are read: a journal written meanwhile reads as written after.
   */
  private async entries(): Promise<Entry[]> {
    if (await exists(this.journal.file)) return this.journal.read();
    const imported: JournalsRecord = { type: 'journals', as: 'imported', files: await journalFiles(this.dir) };
    const entries = await legacyEntries(this.dir);
    if (entries.length > 0) await this.journal.replace([imported, ...entries]);
    return entries;
  }

  /**
   * The journal read back, as `fold` reads it: each key, then each key's
   * revocation, each epoch made final, each nonce counter, and each call from
   * its last record, oldest epoch first, its charge counted once and, while its
   * cost is not known, its key's reservation held again.
   */
  private replay(entries: readonly Entry[]): void {
    const held = fold(entries);
    for (const k of held.keys.values()) this.apply(k);
    for (const r of held.revokes.values()) this.apply(r);
    for (const [epoch, rows] of held.finals) this.finals.set(epoch, rows);
    for (const [counter, n] of held.nonces) {
      this.nonces.set(counter, BigInt(n.nonce));
      this.epochs.add(n.epoch);
    }
    for (const { type: _call, charge, ...call } of [...held.calls.values()].sort((a, b) => a.epoch - b.epoch)) {
      this.calls.record(call);
      if (this.calls.isKeyHeld(call.callId)) this.hold(call.keyId, exposureOf(call));
      this.epochs.add(call.epoch);
      if (charge) this.charged(call.keyId, BigInt(charge.value), charge.at);
    }
  }

  private apply(e: KeyEntry | RevokeEntry): void {
    if (e.type === 'key') {
      const { type: _key, ...record } = e;
      this.keys.set(record.keyId, { key: keyOf(record), hash: Buffer.from(record.hash, 'hex') });
      return;
    }
    const held = this.keys.get(e.keyId);
    if (held) held.key.revoked = true;
  }

  private charged(keyId: string, value: bigint, at: number): void {
    const held = this.keys.get(keyId);
    if (held) addCharge(held.key, value, at);
  }
}

/** A journal as it is read: one record of each key, nonce counter, call and epoch made final, and each key's last revocation, each in the order first written. */
interface Folded {
  keys: Map<string, KeyEntry>;
  /** Key id => its last revocation. */
  revokes: Map<string, RevokeEntry>;
  finals: Map<number, ReconciledRow[]>;
  /** Counter => the record of the highest nonce it took. */
  nonces: Map<string, NonceRecord>;
  /** Call id => its last record. */
  calls: Map<string, CallRecord>;
  /** Each state of the journals it replaces that the ledger recorded, which the replay leaves alone. */
  journals: JournalsRecord[];
}

/**
 * The one reading of the journal, which the replay restores and the
 * compaction rewrites: each key's and each call's last record, each epoch's
 * last reconciliation, each counter's highest nonce, each key's last
 * revocation, and the states of the journals it replaces it recorded.
 */
function fold(entries: readonly Entry[]): Folded {
  const folded: Folded = { keys: new Map(), revokes: new Map(), finals: new Map(), nonces: new Map(), calls: new Map(), journals: [] };
  for (const e of entries) {
    switch (e.type) {
      case 'journals':
        folded.journals.push(e);
        break;
      case 'key':
        folded.keys.set(e.keyId, e);
        break;
      case 'revoke':
        folded.revokes.set(e.keyId, e);
        break;
      case 'nonce': {
        const kept = folded.nonces.get(counterOf(e));
        if (!kept || BigInt(e.nonce) > BigInt(kept.nonce)) folded.nonces.set(counterOf(e), e);
        break;
      }
      case 'call':
        folded.calls.set(e.callId, e);
        break;
      case 'final':
        folded.finals.set(e.epoch, e.rows);
        break;
    }
  }
  return folded;
}

/**
 * A folded journal written out whole: the states of the journals it replaces, the keys, each revoked key's revocation,
 * the epochs made final, the nonce counters, then the calls.
 */
function entriesOf(folded: Folded): Entry[] {
  return [
    ...folded.journals,
    ...folded.keys.values(),
    ...folded.revokes.values(),
    ...[...folded.finals].map(([epoch, rows]) => ({ type: 'final' as const, epoch, rows })),
    ...folded.nonces.values(),
    ...folded.calls.values(),
  ];
}

/**
 * What `entries` hold, as `fold` reads them, with `epoch` made final: each key
 * with what the epoch's calls and `charges` cost folded into its total, its
 * revocation, each epoch made final, each other epoch's nonce counters and the
 * last record of each of its calls, in the order they were first written.
 */
function compacted(entries: readonly Entry[], epoch: number, rows: ReconciledRow[], charges: readonly KeyCharge[]): Entry[] {
  // The epoch's nonce counters leave the journal: it is read without them.
  const folded = fold(entries.filter((e) => e.type !== 'nonce' || e.epoch !== epoch));
  for (const [keyId, k] of folded.keys) folded.keys.set(keyId, { ...k, spent: k.spent ?? '0', lastUsedAt: k.lastUsedAt ?? null });
  const charge = (keyId: string, value: bigint, at: number) => {
    const k = folded.keys.get(keyId);
    if (k) addCharge(k, value, at);
  };
  // The epoch's calls leave the journal; what they charged stays in their keys' totals.
  for (const [callId, r] of folded.calls) {
    if (r.epoch !== epoch) continue;
    if (r.charge) charge(r.keyId, BigInt(r.charge.value), r.charge.at);
    folded.calls.delete(callId);
  }
  for (const c of charges) charge(c.keyId, c.value, c.at);
  folded.finals.set(epoch, rows);
  return entriesOf(folded);
}

// ------------------------------------------------------- the journals it replaces

/** The journals the ledger replaces, as the releases before it name them. */
export const LEGACY_BUYER_JOURNALS = { keys: 'access-keys.jsonl', nonces: 'buyer-nonces.jsonl', receipts: 'buyer-receipts.jsonl' } as const;

type LegacyKeyEntry =
  | ({ type: 'make' } & KeyRecord)
  | { type: 'revoke'; keyId: string; at: number }
  | { type: 'use'; keyId: string; value: string; at: number };
type LegacyNonce = { epoch: number; subscriptionId: string; seller: string; nonce: string };
type LegacyFinal = { type: 'final'; epoch: number; rows: ReconciledRow[] };

const isLegacyFinal = (e: HeldReceipt | LegacyFinal): e is LegacyFinal => (e as LegacyFinal).type === 'final';

/**
 * The access keys' journal as the ledger's entries, folded as the access keys
 * folded it: each key as made last, with what its calls cost added to its
 * total, then each revocation of a key made before it. What names no key is
 * left out.
 */
function legacyKeyEntries(log: readonly LegacyKeyEntry[]): Entry[] {
  const keys = new Map<string, KeyEntry>();
  const revokes: RevokeEntry[] = [];
  for (const e of log) {
    if (e.type === 'make') {
      const { type: _make, ...record } = e;
      keys.set(record.keyId, { type: 'key', ...record });
    } else if (keys.has(e.keyId)) {
      if (e.type === 'revoke') revokes.push({ type: 'revoke', keyId: e.keyId, at: e.at });
      else addCharge(keys.get(e.keyId)!, BigInt(e.value), e.at);
    }
  }
  return [...keys.values(), ...revokes];
}

/**
 * The journals the ledger replaces, as its entries, folded and written out as
 * its own journal is: each key with what its calls cost folded in, as the
 * access keys folded them, its revocation, each epoch made final, each nonce
 * counter and each call's last record, copied as it was kept. A call's cost is
 * in its key's total already, so no call record carries a charge.
 */
async function legacyEntries(dir: string): Promise<Entry[]> {
  const keyLog = await new Journal<LegacyKeyEntry>(join(dir, LEGACY_BUYER_JOURNALS.keys)).read();
  const nonceLog = await new Journal<LegacyNonce>(join(dir, LEGACY_BUYER_JOURNALS.nonces)).read();
  const receipts = await new Journal<HeldReceipt | LegacyFinal>(join(dir, LEGACY_BUYER_JOURNALS.receipts)).read();
  return entriesOf(fold([
    ...legacyKeyEntries(keyLog),
    ...nonceLog.map((n): NonceRecord => ({ type: 'nonce', ...n })),
    ...receipts.map((e): Entry => (isLegacyFinal(e) ? { type: 'final', epoch: e.epoch, rows: e.rows } : { type: 'call', ...e })),
  ]));
}

// ------------------------------------------- handed back to the journals it replaces

/** The ledger's journal once handed back to the journals it replaces: kept, under a name nothing reads. */
export const BUYER_LEDGER_KEPT_FILE = 'buyer-ledger.before-rollback.jsonl';

/**
 * Why the ledger is not handed back: the journals named (by path) hold records that a hand-back would overwrite, and the
 * ledger may not hold. `changed`: they changed after the ledger read them, so a release without the ledger wrote them
 * since. `unrecorded`: the ledger has no record of the journals it read (a build before that record made it, or there
 * were none to read), so it cannot tell whether such a release wrote them.
 */
export interface BuyerLedgerHandBackRefusal {
  outcome: 'refused';
  reason: 'changed' | 'unrecorded';
  ledger: string;
  journals: string[];
}

/**
 * What a hand-back writes, by path: the journals, from the ledger's journal, which is kept at `keptAt`; and how many
 * keys, nonce counters, calls not made final and epochs made final the journals hold.
 */
export interface BuyerLedgerHandBackFiles {
  ledger: string;
  journals: string[];
  keptAt: string;
  keys: number;
  nonceCounters: number;
  calls: number;
  finals: number;
}

/** What handing back the ledger would do: nothing, with no ledger (`absent`); refuse; or write (`ready`). */
export type BuyerLedgerHandBackPlan = { outcome: 'absent' } | BuyerLedgerHandBackRefusal | ({ outcome: 'ready' } & BuyerLedgerHandBackFiles);

/** What handing back the ledger did: nothing, with no ledger (`absent`) or refused; or wrote (`handed-back`). */
export type BuyerLedgerHandBack = { outcome: 'absent' } | BuyerLedgerHandBackRefusal | ({ outcome: 'handed-back' } & BuyerLedgerHandBackFiles);

/**
 * The ledger as a hand-back reads it, once nothing stops one: its journal's path, its state, and each key as it reads
 * back, charged what its calls not made final cost. Planning shares it with the hand-back, which alone writes it out.
 */
interface ReadyLedger { outcome: 'ready'; ledger: string; held: Folded; keys: Map<string, KeyEntry> }

/** What handing back the ledger in `dir` would do, read as `handBackBuyerLedger` reads it, changing nothing. */
export async function planBuyerLedgerHandBack(dir: string): Promise<BuyerLedgerHandBackPlan> {
  const read = await readyLedgerOf(dir);
  return read.outcome === 'ready' ? { outcome: 'ready', ...handBackFiles(dir, read) } : read;
}

/**
 * The ledger in `dir` handed back to the journals it replaces, for a release before it, with the node stopped: what
 * it writes recorded in the ledger first, then each journal written whole, in the shapes those releases read, then the
 * ledger's journal renamed to `BUYER_LEDGER_KEPT_FILE`. Until that rename the ledger's journal is what a release with
 * the ledger reads, so a hand-back that stops part-way changes nothing such a release reads, and runs again whole,
 * knowing the journals it wrote. `absent` and `refused` change nothing.
 */
export async function handBackBuyerLedger(dir: string): Promise<BuyerLedgerHandBack> {
  const read = await readyLedgerOf(dir);
  if (read.outcome !== 'ready') return read;
  const files = handBackFiles(dir, read);
  const writes = journalTexts(read);
  const writing: JournalsRecord = {
    type: 'journals', as: 'handing-back', files: Object.fromEntries(writes.map(([name, text]) => [name, sha256Of(text)])),
  };
  await new Journal<Entry>(read.ledger).append(writing);
  for (const [name, text] of writes) await writeDurably(join(dir, name), text);
  await rename(read.ledger, files.keptAt);
  await syncDirectory(dir);
  return { outcome: 'handed-back', ...files };
}

/** The ledger in `dir`, read for a hand-back: `absent`, or why it cannot be handed back (`refusalOf`), or ready. */
async function readyLedgerOf(dir: string): Promise<{ outcome: 'absent' } | BuyerLedgerHandBackRefusal | ReadyLedger> {
  const ledger = join(dir, BUYER_LEDGER_FILE);
  if (!(await exists(ledger))) return { outcome: 'absent' };
  const held = fold(await new Journal<Entry>(ledger).read());
  return (await refusalOf(dir, ledger, held)) ?? { outcome: 'ready', ledger, held, keys: chargedKeys(held) };
}

/** What a hand-back of the ledger writes, by path, and what the journals will hold: counted from its state. */
function handBackFiles(dir: string, { ledger, held, keys }: ReadyLedger): BuyerLedgerHandBackFiles {
  return {
    ledger, journals: Object.values(LEGACY_BUYER_JOURNALS).map((name) => join(dir, name)), keptAt: join(dir, BUYER_LEDGER_KEPT_FILE),
    keys: keys.size, nonceCounters: held.nonces.size, calls: held.calls.size, finals: held.finals.size,
  };
}

/**
 * The ledger's state as the journals it replaces hold it, read back by their releases as the ledger reads it: each
 * journal's name and whole text, in the order of `LEGACY_BUYER_JOURNALS`. Each key as made, with what its calls cost,
 * those not made final too, and its revocation; each nonce counter's highest nonce; each epoch made final; each call
 * not made final as its last record, with no charge, since its key's total holds it.
 */
function journalTexts({ held, keys }: ReadyLedger): Array<[string, string]> {
  const keyLog: LegacyKeyEntry[] = [];
  for (const { type: _key, ...k } of keys.values()) {
    keyLog.push({ type: 'make', ...k });
    const revoke = held.revokes.get(k.keyId);
    if (revoke) keyLog.push({ type: 'revoke', keyId: k.keyId, at: revoke.at });
  }
  const nonceLog = [...held.nonces.values()].map(({ type: _nonce, ...n }): LegacyNonce => n);
  const receipts: Array<HeldReceipt | LegacyFinal> = [
    ...[...held.finals].map(([epoch, rows]): LegacyFinal => ({ type: 'final', epoch, rows })),
    ...[...held.calls.values()].map(({ type: _call, charge: _charge, ...r }): HeldReceipt => r),
  ];
  const text = (entries: readonly unknown[]) => entries.map((e) => `${JSON.stringify(e)}\n`).join('');
  return [
    [LEGACY_BUYER_JOURNALS.keys, text(keyLog)],
    [LEGACY_BUYER_JOURNALS.nonces, text(nonceLog)],
    [LEGACY_BUYER_JOURNALS.receipts, text(receipts)],
  ];
}

/**
 * Why the journals the ledger replaces cannot take its state, or null when they can. A journal in none of the states
 * of it the ledger recorded, that holds records, may hold what the ledger does not, and a hand-back would overwrite
 * it. Where the ledger recorded the journals as its import read them, such a journal changed since: a release without
 * the ledger wrote it. A ledger with no record of the journals it read cannot tell what it read from what such a
 * release wrote, so it takes no journal that holds records. A journal that is gone, or holds none, has nothing to
 * lose; one as a hand-back recorded writing it is the ledger's own, so a hand-back that stopped part-way runs again.
 */
async function refusalOf(dir: string, ledger: string, held: Folded): Promise<BuyerLedgerHandBackRefusal | null> {
  const now = await journalFiles(dir);
  const holding: string[] = [];
  for (const [name, sha] of Object.entries(now)) {
    if (sha === null || held.journals.some((r) => r.files[name] === sha)) continue;
    if (await holdsRecords(join(dir, name), name)) holding.push(join(dir, name));
  }
  if (holding.length === 0) return null;
  return { outcome: 'refused', reason: held.journals.some((r) => r.as === 'imported') ? 'changed' : 'unrecorded', ledger, journals: holding };
}

/** Whether a journal the ledger replaces holds a record its import reads: a key made, a nonce, a call or an epoch made final. */
async function holdsRecords(file: string, name: string): Promise<boolean> {
  if (name === LEGACY_BUYER_JOURNALS.keys) return legacyKeyEntries(await new Journal<LegacyKeyEntry>(file).read()).length > 0;
  return (await new Journal<unknown>(file).read()).length > 0;
}

/** The journals the ledger replaces as they are in `dir` now: each file's sha256, or null when there is none. */
async function journalFiles(dir: string): Promise<Record<string, string | null>> {
  const files: Record<string, string | null> = {};
  for (const name of Object.values(LEGACY_BUYER_JOURNALS)) files[name] = await fileSha256(join(dir, name));
  return files;
}

const sha256Of = (text: string): string => createHash('sha256').update(text).digest('hex');

/** A file's sha256, read a chunk at a time; null when there is no file. */
async function fileSha256(file: string): Promise<string | null> {
  const hash = createHash('sha256');
  try {
    for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return null;
    throw err;
  }
  return hash.digest('hex');
}

/** Each key as the ledger reads it back: what the calls not made final charged it added to its total. */
function chargedKeys(held: Folded): Map<string, KeyEntry> {
  const keys = new Map<string, KeyEntry>();
  for (const [keyId, k] of held.keys) keys.set(keyId, { ...k, spent: k.spent ?? '0', lastUsedAt: k.lastUsedAt ?? null });
  for (const { keyId, charge } of held.calls.values()) {
    const k = keys.get(keyId);
    if (k && charge) addCharge(k, BigInt(charge.value), charge.at);
  }
  return keys;
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return false;
    throw err;
  }
}
