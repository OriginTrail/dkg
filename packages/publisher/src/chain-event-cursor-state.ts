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
  readonly scanMode: 'live-head' | 'indexed';
  prepare(cursor: ChainEventCursorSnapshot, head: number | undefined, ctx: OperationContext, signal?: AbortSignal):
    { cursor: ChainEventCursorSnapshot; seeded: boolean } | Promise<{ cursor: ChainEventCursorSnapshot; seeded: boolean }>;
  resetPastHead(cursor: ChainEventCursorSnapshot, head: number, signal?: AbortSignal): ChainEventCursorSnapshot | Promise<ChainEventCursorSnapshot>;
  complete?(cursor: ChainEventCursorSnapshot, signal?: AbortSignal): ChainEventCursorSnapshot | Promise<ChainEventCursorSnapshot>;
}
