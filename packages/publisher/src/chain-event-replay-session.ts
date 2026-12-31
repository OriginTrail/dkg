import { ChainEventScanReplayJournal } from './chain-event-scan-replay-journal.js';

export interface RetainedReplayPolicy {
  oldestRetainedBlock(): number | undefined;
  resetPastHead(head: number): void;
  beginReplayScan(fromBlock: number, toBlock: number): {
    observe(block: number, identity: string): void;
    complete(): void;
  };
}

type Completion = { kind: 'advance'; cursor: number } | { kind: 'retry'; cursor: number };

/** One owner for accepted identities, retained callbacks and the safe scan range. */
export class ChainEventLaneReplay {
  private readonly remembered = new Map<number, Set<string>>();

  constructor(private readonly policy: { lookbackBlocks: number; retention?: RetainedReplayPolicy }) {}

  /** Only a live chain head can invalidate a suffix. Index horizons may lag. */
  resetPastHead(head: number): void {
    this.policy.retention?.resetPastHead(head);
    for (const block of this.remembered.keys()) if (block > head) this.remembered.delete(block);
  }

  /**
   * Where the next page starts. It reads the oldest retained callback's block again, but goes back
   * at most half a page for it: a callback that keeps failing must not stop the lane, and a lane
   * that is behind takes its next page at once.
   */
  firstBlock(cursor: number, seeded: boolean, pageBlocks: number): number {
    const start = seeded ? cursor + 1 : cursor + 1 - this.policy.lookbackBlocks;
    const retained = this.policy.retention?.oldestRetainedBlock() ?? Infinity;
    return Math.max(1, Math.min(start, Math.max(retained, cursor + 1 - Math.floor(pageBlocks / 2))));
  }

  /** Everything a later page may read again stays remembered, whatever its size. */
  private rememberFrom(cursor: number): number {
    return Math.max(1, Math.min(
      cursor + 1 - this.policy.lookbackBlocks, this.policy.retention?.oldestRetainedBlock() ?? Infinity,
    ));
  }

  beginScan(from: number, through: number) {
    const retained = this.policy.retention?.beginReplayScan(from, through);
    const journal = new ChainEventScanReplayJournal(this.remembered, from);
    let refused = false;
    return {
      get newDispatches() { return journal.newDispatches; },
      needsDispatch(block: number, identity: string): boolean {
        retained?.observe(block, identity);
        return journal.observe({ block, identity });
      },
      async dispatch(block: number, identity: string, deliver: () => Promise<void | false>): Promise<void> {
        // Keep reading even if admission failed. A complete scan can make room
        // by proving that previously retained events belong to an orphaned fork.
        if ((await deliver()) === false) refused = true;
        else journal.recordDelivery(block, identity);
      },
      endOfRange: () => { journal.observe({ throughBlock: through }); },
      interrupted: () => { journal.finish(); },
      validated: (previous: number): Completion => {
        retained?.complete();
        if (refused) {
          // Retiring orphans can move the retained floor above a refused row.
          journal.finish();
          return { kind: 'retry', cursor: Math.min(previous, from - 1) };
        }
        const cursor = Math.max(previous, through);
        journal.finish({ retainFromBlock: this.rememberFrom(cursor) });
        return { kind: 'advance', cursor };
      },
    };
  }
}
