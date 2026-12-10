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
    ...(p.awaitingConfirmationRecovery ? { awaitingConfirmationRecovery: true } : {}),
  };
}

/** Owns admission invalidation together with pending entries. */
export class PendingPublishRegistry {
  private readonly entries = new Map<string, PendingPublish>();
  private revision = 0;
  private recoveryTracked = false;
  get tracksRecovery() { return this.recoveryTracked; }
  get size() { return this.entries.size; }
  get(ual: string) { return this.entries.get(ual); }
  has(ual: string) { return this.entries.has(ual); }
  values() { return this.entries.values(); }
  [Symbol.iterator]() { return this.entries[Symbol.iterator](); }
  set(ual: string, pending: PendingPublish): void {
    if (this.recoveryTracked) pending.awaitingConfirmationRecovery = true;
    this.entries.set(ual, pending); this.revision++;
  }
  clear(): void { if (this.entries.size) { this.entries.clear(); this.revision++; } }
  trackRecovery(): void {
    this.recoveryTracked = true;
    for (const pending of this.entries.values()) pending.awaitingConfirmationRecovery = true;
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
    if (removed) this.revision++;
    return removed;
  }
  get confirmationScan(): { fromBlock: number; revision: number } {
    let fromBlock = Number.MAX_SAFE_INTEGER;
    for (const pending of this.entries.values()) {
      const bound = pending.confirmationBlockLowerBound;
      fromBlock = Math.min(fromBlock, validPublishConfirmationBound(bound) ? bound : 1);
    }
    return { fromBlock: fromBlock === Number.MAX_SAFE_INTEGER ? 1 : fromBlock, revision: this.revision };
  }
}
