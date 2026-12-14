// SPDX-License-Identifier: Apache-2.0

/** Replay evidence from one scan; dispatch and lease ownership stay with the lane. */
export class ChainEventScanReplayJournal {
  private readonly journal = new Map<number, Set<string>>();
  private readThrough: number;
  private deliveredCount = 0;

  constructor(
    private readonly remembered: Map<number, Set<string>>,
    private readonly fromBlock: number,
  ) {
    this.readThrough = fromBlock - 1;
  }

  get newDispatches(): number { return this.deliveredCount; }

  /** Observe rows in block order, or the end of iteration. True means a row needs delivery. */
  observe(row: { block: number; identity: string } | { throughBlock: number }): boolean {
    if ('throughBlock' in row) {
      this.readThrough = row.throughBlock;
      return false;
    }
    const { block, identity } = row;
    this.readThrough = Math.max(this.readThrough, block - 1);
    let atBlock = this.journal.get(block);
    if (atBlock === undefined) {
      atBlock = new Set();
      this.journal.set(block, atBlock);
    }
    if (this.remembered.get(block)?.has(identity) || atBlock.has(identity)) {
      atBlock.add(identity);
      return false;
    }
    return true;
  }

  /** A refused or failed delivery must never enter replay evidence. */
  recordDelivery(block: number, identity: string): void {
    this.journal.get(block)!.add(identity);
    this.deliveredCount += 1;
  }

  /**
   * Replace every block read, including a partially read block, with this scan's
   * evidence. Unvisited blocks survive a failed scan; a completed iteration
   * records its empty tail even if the final lease check fails. Only an advanced
   * cursor may prune evidence below the lane's replay window.
   */
  finish(completed?: { retainFromBlock: number }): Map<number, Set<string>> {
    for (const block of this.remembered.keys()) {
      if ((block >= this.fromBlock && block <= this.readThrough) || this.journal.has(block)) {
        this.remembered.delete(block);
      }
    }
    for (const [block, identities] of this.journal) {
      if (identities.size > 0) this.remembered.set(block, identities);
    }
    if (completed !== undefined) {
      for (const block of this.remembered.keys()) {
        if (block < completed.retainFromBlock) this.remembered.delete(block);
      }
    }
    return this.remembered;
  }
}
