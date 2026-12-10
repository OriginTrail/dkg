import type { PendingConfirmationScan } from './pending-confirmation-scan.js';
import { validPublishConfirmationBound } from './publish-confirmation-bound.js';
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
  restoredFromJournal: boolean;
  confirmationBlockLowerBound?: number;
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
    confirmationBlockLowerBound: p.confirmationBlockLowerBound,
    ...(validPublishConfirmationBound(p.confirmationBlockLowerBound) ? { confirmationBoundEvidence: 'canonical-transaction-v1' as const } : {}),
    ...(p.awaitingConfirmationRecovery ? { awaitingConfirmationRecovery: true } : {}),
  };
}

/** Owns admission invalidation together with pending entries. */
export class PendingPublishRegistry {
  private readonly entries = new Map<string, PendingPublish>();
  private revision = 0;
  private recoveryTracked: boolean | undefined;
  private readonly admittedAt = new Map<string, number>();
  get tracksRecovery() { return this.recoveryTracked === true; }
  get size() { return this.entries.size; }
  get(ual: string) { return this.entries.get(ual); }
  has(ual: string) { return this.entries.has(ual); }
  values() { return this.entries.values(); }
  [Symbol.iterator]() { return this.entries[Symbol.iterator](); }
  set(ual: string, pending: PendingPublish): void {
    if (this.recoveryTracked !== undefined) pending.awaitingConfirmationRecovery = this.recoveryTracked;
    this.entries.set(ual, pending); this.revision++;
    this.admittedAt.set(ual, this.revision);
  }
  clear(): void { if (this.entries.size) { this.entries.clear(); this.admittedAt.clear(); this.revision++; } }
  trackRecovery(enabled: boolean): void {
    this.recoveryTracked = enabled;
    for (const pending of this.entries.values()) pending.awaitingConfirmationRecovery = enabled;
  }
  completeRecovery(revision: number): boolean {
    if (revision !== this.revision) return false;
    let changed = false;
    for (const pending of this.entries.values()) {
      changed ||= pending.awaitingConfirmationRecovery === true;
      pending.awaitingConfirmationRecovery = false;
    }
    return changed;
  }
  deferExpiry(ual: string, expire: () => Promise<void>): boolean {
    const pending = this.entries.get(ual);
    if (!pending?.awaitingConfirmationRecovery) return false;
    pending.timeout = setTimeout(() => { void expire(); }, 60_000);
    return true;
  }
  delete(ual: string): boolean {
    const removed = this.entries.delete(ual);
    if (removed) { this.admittedAt.delete(ual); this.revision++; }
    return removed;
  }
  get confirmationScan(): PendingConfirmationScan {
    // Capture admission evidence with this revision. Removals invalidate completion
    // but cannot rewind existing work; later-bound admissions cannot starve history.
    const admitted = [...this.entries].map(([ual, pending]) => ({
      revision: this.admittedAt.get(ual)!,
      bound: validPublishConfirmationBound(pending.confirmationBlockLowerBound) ? pending.confirmationBlockLowerBound : 1,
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
