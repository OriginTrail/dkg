import type { PendingConfirmationScan } from './pending-confirmation-scan.js';
import type { VerifiedPublishConfirmationBound } from './publish-confirmation-bound.js';
import { ethers } from 'ethers';
import { GRAPH_KA_CONTENT_SCOPE_VERSION } from '@origintrail-official/dkg-core';
import type { JournalEntry } from './publish-journal.js';
import type { Quad } from '@origintrail-official/dkg-storage';

export interface PendingPublish {
  ual: string;
  contextGraphId: string;
  dataQuads: Quad[];
  metadataQuads: Quad[];
  timeout: ReturnType<typeof setTimeout>;
  expectedPublisherAddress: string;
  expectedMerkleRoot: Uint8Array;
  expectedStartKAId: bigint;
  expectedEndKAId: bigint;
  expectedChainId: string;
  rootEntities: string[];
  createdAt: number;
  /** @deprecated Compatibility diagnostic only; confirmation bounds own recovery. */
  restoredFromJournal: boolean;
  confirmationBound?: VerifiedPublishConfirmationBound;
  awaitingConfirmationRecovery?: boolean;
  graphScoped?: {
    assertionVersion: string;
    vmGraph: string;
    swmGraph: string;
    subGraphName?: string;
  };
}

export function pendingPublishJournalEntry(p: PendingPublish): JournalEntry {
  return {
    ual: p.ual,
    contextGraphId: p.contextGraphId,
    expectedPublisherAddress: p.expectedPublisherAddress,
    expectedMerkleRoot: ethers.hexlify(p.expectedMerkleRoot),
    expectedStartKAId: p.expectedStartKAId.toString(),
    expectedEndKAId: p.expectedEndKAId.toString(),
    expectedChainId: p.expectedChainId,
    rootEntities: p.rootEntities,
    ...(p.graphScoped
      ? {
          contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
          assertionVersion: p.graphScoped.assertionVersion,
          subGraphName: p.graphScoped.subGraphName,
        }
      : {}),
    createdAt: p.createdAt,
    ...(p.confirmationBound ? { confirmationBlockLowerBound: p.confirmationBound.blockNumber,
      confirmationBoundEvidence: p.confirmationBound.kind } : {}),
    ...(p.awaitingConfirmationRecovery ? { awaitingConfirmationRecovery: true } : {}),
  };
}

export type PendingConfirmationRecoveryPolicy = 'enabled' | 'disabled' | 'preserve-persisted';

/** Owns admission invalidation together with pending entries. */
export class PendingPublishRegistry {
  private readonly entries = new Map<string, { pending: PendingPublish; admittedRevision: number }>();
  private revision = 0;
  private paused = false;
  private readonly expirations = new Map<ReturnType<typeof setTimeout>, { expire: () => Promise<void>; dueAt: number }>();
  private readonly activeExpirations = new Set<Promise<void>>();
  constructor(private readonly recoveryPolicy: PendingConfirmationRecoveryPolicy) {}
  get normalizesRecovery() { return this.recoveryPolicy !== 'preserve-persisted'; }
  scheduleExpiry(expire: () => Promise<void>, delay: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      if (this.paused) return;
      this.expirations.delete(timer);
      const running = expire();
      this.activeExpirations.add(running);
      void running.finally(() => this.activeExpirations.delete(running)).catch(() => {});
    }, delay);
    this.expirations.set(timer, { expire, dueAt: Date.now() + delay });
    if (this.paused) clearTimeout(timer);
    return timer;
  }
  async pauseExpiry(): Promise<void> {
    this.paused = true;
    for (const timer of this.expirations.keys()) clearTimeout(timer);
    await Promise.allSettled(this.activeExpirations);
  }
  resumeExpiry(): void {
    if (!this.paused) return;
    this.paused = false;
    const tasks = [...this.expirations];
    this.expirations.clear();
    const replacements = new Map<ReturnType<typeof setTimeout>, ReturnType<typeof setTimeout>>();
    for (const [previous, task] of tasks) {
      const timer = this.scheduleExpiry(task.expire, Math.max(1, task.dueAt - Date.now()));
      replacements.set(previous, timer);
    }
    for (const { pending } of this.entries.values()) pending.timeout = replacements.get(pending.timeout) ?? pending.timeout;
  }
  get size() { return this.entries.size; }
  get(ual: string) { return this.entries.get(ual)?.pending; }
  has(ual: string) { return this.entries.has(ual); }
  *values() { for (const { pending } of this.entries.values()) yield pending; }
  *[Symbol.iterator](): IterableIterator<[string, PendingPublish]> {
    for (const [ual, { pending }] of this.entries) yield [ual, pending];
  }
  set(ual: string, pending: PendingPublish): void {
    if (this.normalizesRecovery) pending.awaitingConfirmationRecovery = this.recoveryPolicy === 'enabled';
    this.entries.set(ual, { pending, admittedRevision: ++this.revision });
  }
  clear(): void { for (const ual of this.entries.keys()) this.delete(ual); }
  completeRecovery(revision: number): boolean {
    let changed = false;
    for (const { pending, admittedRevision } of this.entries.values()) {
      if (admittedRevision > revision) continue;
      changed ||= pending.awaitingConfirmationRecovery === true;
      pending.awaitingConfirmationRecovery = false;
    }
    return changed;
  }
  deferExpiry(ual: string, expire: () => Promise<void>): boolean {
    if (this.paused) return true;
    const pending = this.get(ual);
    if (!pending?.awaitingConfirmationRecovery) return false;
    pending.timeout = this.scheduleExpiry(expire, 60_000);
    return true;
  }
  delete(ual: string): boolean {
    const pending = this.get(ual);
    if (pending) { clearTimeout(pending.timeout); this.expirations.delete(pending.timeout); }
    const removed = this.entries.delete(ual);
    if (removed) this.revision++;
    return removed;
  }
  get confirmationScan(): PendingConfirmationScan {
    // Capture admission evidence with this revision. Completion releases only
    // entries admitted before this snapshot; later admissions cannot starve them.
    const admitted = [...this.entries.values()].map(({ pending, admittedRevision }) => ({
      revision: admittedRevision,
      bound: pending.confirmationBound?.blockNumber ?? 1,
    }));
    const fromBlockAfter = (revision: number): number | undefined => {
      let bound: number | undefined;
      for (const entry of admitted) {
        if (entry.revision > revision) bound = Math.min(bound ?? Infinity, entry.bound);
      }
      return bound;
    };
    return { fromBlock: fromBlockAfter(-1) ?? 1, revision: this.revision, fromBlockAfter };
  }
}
