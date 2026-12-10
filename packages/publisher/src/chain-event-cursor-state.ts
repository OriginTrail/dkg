import type { OperationContext } from '@origintrail-official/dkg-core';

/** Immutable progress; strategy-specific snapshots preserve their own private state. */
export class ChainEventCursorSnapshot {
  constructor(readonly lastBlock = 0, readonly headKnown = false) {}
  withBlock(lastBlock: number): ChainEventCursorSnapshot {
    return new ChainEventCursorSnapshot(lastBlock, this.headKnown);
  }
}

export interface ChainEventCursorPolicy {
  readonly legacyAggregateCursor: boolean;
  readonly requiresLiveHead: boolean;
  readonly completionRequired: boolean;
  prepare(cursor: ChainEventCursorSnapshot, boundary: { readonly head: number | undefined; readonly liveHead?: number }, ctx: OperationContext): {
    cursor: ChainEventCursorSnapshot;
    seeded: boolean;
  };
  resetPastHead(cursor: ChainEventCursorSnapshot, head: number): ChainEventCursorSnapshot;
  complete(cursor: ChainEventCursorSnapshot, liveHead?: number): ChainEventCursorSnapshot;
}
