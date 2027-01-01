import { withKeyedLocks } from './keyed-lock.js';
import { pendingConfirmationRecovery, type PendingConfirmationScan } from './pending-confirmation-scan.js';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import type { ChainEventCursorPolicy } from './chain-event-cursor-state.js';
import type { VerifiedPublishConfirmationBound } from './publish-confirmation-bound.js';
import { encodePendingPublishJournalEntry, decodePendingPublishJournalEntry } from './pending-publish-journal.js';
import type { JournalEntry, PublishJournalStore } from './publish-journal.js';
import { PublishJournalWriter } from './publish-journal-writer.js';
import type { Quad } from '@origintrail-official/dkg-storage';

export interface PendingPublish {
  ual: string;
  contextGraphId: string;
  dataQuads: Quad[];
  metadataQuads: Quad[];
  expectedPublisherAddress: string;
  expectedMerkleRoot: Uint8Array;
  expectedStartKAId: bigint;
  expectedEndKAId: bigint;
  expectedChainId: string;
  rootEntities: string[];
  createdAt: number;
  cleanupStarted?: boolean;
  /** @deprecated Compatibility diagnostic only; confirmation bounds own recovery. */
  restoredFromJournal: boolean;
  confirmationBound?: VerifiedPublishConfirmationBound;
  graphScoped?: {
    assertionVersion: string;
    vmGraph: string;
    swmGraph: string;
    subGraphName?: string;
  };
}

export type PendingConfirmationRecoveryPolicy = 'automatic' | 'enabled' | 'disabled' | 'preserve-persisted';

export type AcceptPendingPublish = (pending: PendingPublish, cleanup: () => Promise<void>) => void;

const TENTATIVE_TIMEOUT_MS = 60 * 60 * 1000;

interface PendingExpiry {
  expire(): Promise<void>;
  nextAttemptAt: number;
  timer?: ReturnType<typeof setTimeout>;
  running: boolean;
  cancelled: boolean;
}
interface PendingRecord {
  pending: PendingPublish;
  admittedRevision: number;
  recoveryCompleted: boolean;
  readonly persistedRecovery: boolean;
  expiry: PendingExpiry;
}

/** Owns admission, recovery protection and expiry by stable UAL. */
export class PendingPublishRegistry {
  private readonly admissionLocks = new Map<string, Promise<void>>();
  private readonly entries = new Map<string, PendingRecord>();
  private admissionRevision = 0;
  private paused = false;
  private liveHeadAvailable?: boolean;
  private recoveryPolicyVersion = 0;
  private persistedRecoveryPolicyVersion = 0;
  private readonly activeExpirations = new Set<Promise<void>>();
  private readonly journalWrites: PublishJournalWriter;
  private initialization?: Promise<void>;
  constructor(
    private readonly recoveryPolicy: PendingConfirmationRecoveryPolicy,
    private readonly journal?: PublishJournalStore,
    onJournalError: (error: unknown) => void = () => {},
  ) { this.journalWrites = new PublishJournalWriter(journal, onJournalError); }
  private persist(): Promise<void> {
    return this.journal ? this.journalWrites.save(() => this.journalSnapshot()) : Promise.resolve();
  }
  private get effectivePolicy() {
    return this.recoveryPolicy !== 'automatic' ? this.recoveryPolicy
      : this.liveHeadAvailable === undefined ? 'preserve-persisted'
        : this.liveHeadAvailable ? 'enabled' : 'disabled';
  }
  /** Binding capability changes no entry and performs no journal I/O. */
  bindLiveHead(available: boolean): void {
    if (this.recoveryPolicy !== 'automatic' || this.liveHeadAvailable === available) return;
    this.liveHeadAvailable = available;
    this.recoveryPolicyVersion++;
  }
  initializeRecoveryPolicy(): Promise<void> {
    this.initialization ??= this.initializeRecovery().finally(() => { this.initialization = undefined; });
    return this.initialization;
  }
  private async initializeRecovery(): Promise<void> {
    while (this.recoveryPolicyVersion !== this.persistedRecoveryPolicyVersion) {
      const version = this.recoveryPolicyVersion;
      for (const [ual, record] of this.entries) {
        this.clearExpiryTimer(record);
        if (this.requiresRecovery(record.persistedRecovery)) record.recoveryCompleted = false;
        this.arm(ual, record);
      }
      await this.persist();
      this.persistedRecoveryPolicyVersion = version;
    }
  }
  private requiresRecovery(persisted: boolean): boolean {
    return this.effectivePolicy === 'enabled' || (this.effectivePolicy === 'preserve-persisted' && persisted);
  }
  private protected(record: PendingRecord): boolean {
    return !record.pending.cleanupStarted && !record.recoveryCompleted && this.requiresRecovery(record.persistedRecovery);
  }
  /** Serialize current protection only at the persistence boundary. */
  journalSnapshot(startingCleanup?: PendingPublish): JournalEntry[] {
    return [...this.entries.values()].map(record => record.pending === startingCleanup
      ? encodePendingPublishJournalEntry({ ...record.pending, cleanupStarted: true }, false)
      : encodePendingPublishJournalEntry(record.pending, this.protected(record)));
  }
  private rootKeys(contextGraphId: string, roots: readonly string[]) {
    return roots.map(root => JSON.stringify([contextGraphId, root]));
  }
  private arm(ual: string, record: PendingRecord): void {
    const expiry = record.expiry;
    if (this.paused || expiry.cancelled || this.protected(record) || expiry.timer !== undefined || expiry.running) return;
    expiry.timer = setTimeout(() => {
      expiry.timer = undefined;
      if (this.paused || this.entries.get(ual) !== record) return;
      if (this.protected(record)) return;
      expiry.running = true;
      const roots = this.rootKeys(record.pending.contextGraphId, record.pending.rootEntities);
      const running = withKeyedLocks(this.admissionLocks, [ual, ...roots], async () => {
        // Admission may have replaced this UAL while expiry waited for its gate.
        if (this.paused || expiry.cancelled || this.entries.get(ual) !== record || this.protected(record)) return;
        try {
          // The first deletion can succeed even if the second fails or times out.
          // Persist the decision before deleting anything, also on a retry
          // following a failed journal write.
          if (!record.pending.cleanupStarted) {
            await this.journalWrites.save(() => this.journalSnapshot(record.pending), () => {
              record.pending.cleanupStarted = true;
            });
          }
          await expiry.expire();
        } catch (error) {
          // Keep the original journal deadline for a restart, and avoid a hot
          // timer loop while this process waits for the store to recover.
          expiry.nextAttemptAt = Date.now() + 30_000;
          throw error;
        }
        if (this.entries.get(ual) === record) this.remove(ual);
      });
      this.activeExpirations.add(running);
      void running.finally(() => {
        expiry.running = false;
        this.activeExpirations.delete(running);
        if (this.entries.get(ual) === record) this.arm(ual, record);
      }).catch(() => {});
    }, Math.max(1, expiry.nextAttemptAt - Date.now()));
  }
  async pauseExpiry(): Promise<void> {
    this.paused = true;
    for (const record of this.entries.values()) this.clearExpiryTimer(record);
    await Promise.allSettled([...this.activeExpirations, ...(this.initialization ? [this.initialization] : [])]);
    await this.journalWrites.drain();
  }
  resumeExpiry(): void {
    if (!this.paused) return;
    this.paused = false;
    for (const [ual, record] of this.entries) this.arm(ual, record);
  }
  cancelExpiry(ual: string): void {
    const record = this.entries.get(ual);
    if (!record) return;
    record.expiry.cancelled = true;
    this.clearExpiryTimer(record);
  }
  private clearExpiryTimer(record: PendingRecord): void {
    clearTimeout(record.expiry.timer);
    record.expiry.timer = undefined;
  }
  get size() { return this.entries.size; }
  get(ual: string) { return this.entries.get(ual)?.pending; }
  has(ual: string) { return this.entries.has(ual); }
  *values() { for (const record of this.entries.values()) yield record.pending; }
  *[Symbol.iterator](): IterableIterator<[string, PendingPublish]> {
    for (const [ual, record] of this.entries) yield [ual, record.pending];
  }
  confirm(ual: string, promote: (pending: PendingPublish) => Promise<boolean>): Promise<boolean> {
    return this.confirmCandidate(ual, undefined, promote).then(result => result ?? false);
  }
  /** Undefined means a stale candidate. A failed verification is definitive. */
  confirmCandidate(ual: string, expected: PendingPublish | undefined, promote: (pending: PendingPublish) => Promise<boolean>): Promise<boolean | undefined> {
    return withKeyedLocks(this.admissionLocks, [ual], async () => {
      const pending = this.get(ual);
      if (!pending || pending.cleanupStarted || (expected && pending !== expected)) return undefined;
      return promote(pending);
    });
  }
  /** Serialize the entire storage admission against expiry for this UAL. */
  admit<T>(ual: string, store: (accept: AcceptPendingPublish) => Promise<T>, scope: Pick<PendingPublish, 'contextGraphId' | 'rootEntities'>): Promise<T> {
    const roots = this.rootKeys(scope.contextGraphId, scope.rootEntities);
    return withKeyedLocks(this.admissionLocks, [ual, ...roots], () => store((pending, cleanup) => {
      if (pending.ual !== ual) throw new Error('Pending publish does not match its admission UAL');
      this.register(pending, cleanup);
      void this.persist();
    }));
  }
  /** Restore as one batch, retaining the original deadline and persisted recovery hold. */
  restoreBatch(
    entries: readonly JournalEntry[],
    cleanup: (pending: PendingPublish) => Promise<void>,
    onInvalid: (ual: string, error: unknown) => void = () => {},
  ): Promise<number> {
    return withKeyedLocks(this.admissionLocks, entries.map(entry => entry.ual), async () => {
      let restored = 0;
      let discarded = 0;
      for (const entry of entries) {
        if (this.has(entry.ual)) continue;
        // Overdue rows still own storage cleanup. Restore them even without a
        // recovery hold, so shutdown before their timer fires cannot orphan data.
        let pending: PendingPublish;
        try { pending = decodePendingPublishJournalEntry(entry); }
        catch (error) { discarded++; onInvalid(entry.ual, error); continue; }
        this.register(pending, () => cleanup(pending), entry.awaitingConfirmationRecovery === true);
        restored++;
      }
      if (discarded > 0 || (restored > 0 && this.effectivePolicy !== 'preserve-persisted')) void this.persist();
      return restored;
    });
  }
  private register(pending: PendingPublish, cleanup: () => Promise<void>, persistedRecovery = false): void {
    this.cancelExpiry(pending.ual);
    const record: PendingRecord = { pending, admittedRevision: ++this.admissionRevision,
      recoveryCompleted: false, persistedRecovery,
      expiry: { expire: cleanup, nextAttemptAt: pending.createdAt + TENTATIVE_TIMEOUT_MS, running: false, cancelled: false } };
    this.entries.set(pending.ual, record);
    this.arm(pending.ual, record);
  }
  async protectRecovery(revision: number): Promise<void> {
    for (const record of this.entries.values()) {
      if (record.pending.cleanupStarted || record.admittedRevision > revision || !this.requiresRecovery(record.persistedRecovery)) continue;
      record.recoveryCompleted = false;
      this.clearExpiryTimer(record);
    }
    await this.persist();
  }
  completeRecovery(revision: number): void {
    let changed = false;
    for (const [ual, record] of this.entries) {
      if (record.admittedRevision > revision) continue;
      changed ||= this.protected(record);
      record.recoveryCompleted = true;
      this.arm(ual, record);
    }
    if (changed) void this.persist();
  }
  /** Remove confirmed or expired work and persist the resulting journal in order. */
  remove(ual: string): boolean {
    this.cancelExpiry(ual);
    const removed = this.entries.delete(ual);
    if (removed) void this.persist();
    return removed;
  }
  /** Keep each immutable snapshot paired with its matching lifecycle transitions. */
  confirmationPolicy(chain: ChainAdapter): ChainEventCursorPolicy {
    return pendingConfirmationRecovery(this.confirmationScan,
      revision => this.completeRecovery(revision), chain, revision => this.protectRecovery(revision));
  }
  get confirmationScan(): PendingConfirmationScan {
    // Capture admission evidence with this revision. Completion releases only
    // entries admitted before this snapshot; later admissions cannot starve them.
    const admitted = [...this.entries.values()].filter(record => !record.pending.cleanupStarted).map(({ pending, admittedRevision }) => ({
      revision: admittedRevision,
      bound: pending.confirmationBound?.blockNumber ?? 1,
      receipt: pending.confirmationBound,
    }));
    const fromBlockAfter = (revision: number): number | undefined => {
      let bound: number | undefined;
      for (const entry of admitted) {
        if (entry.revision > revision) bound = Math.min(bound ?? Infinity, entry.bound);
      }
      return bound;
    };
    return { fromBlock: fromBlockAfter(-1) ?? 1, revision: this.admissionRevision, fromBlockAfter,
      receiptBounds: admitted.flatMap(entry => entry.receipt ? [entry.receipt] : []) };
  }
}
