import type { OperationContext } from '@origintrail-official/dkg-core';
import { ChainEventCursorSnapshot, type ChainEventCursorPolicy } from './chain-event-cursor-state.js';

interface CursorPolicyOptions {
  legacyAggregateCursor: boolean;
  onCaughtUp?(): void;
}

export function fullHistoryCursorPolicy(options: CursorPolicyOptions & {
  onBackfillFromGenesis?(ctx: OperationContext): void;
}): ChainEventCursorPolicy {
  return {
    legacyAggregateCursor: options.legacyAggregateCursor,
    requiresLiveHead: false,
    prepare: (cursor, { head }, ctx) => {
      if (head === undefined || cursor.headKnown) return { cursor, seeded: false };
      if (cursor.lastBlock === 0) options.onBackfillFromGenesis?.(ctx);
      return { cursor: new ChainEventCursorSnapshot(cursor.lastBlock, true), seeded: false };
    },
    resetPastHead: (cursor, head) => cursor.withBlock(head),
    complete: options.onCaughtUp === undefined ? undefined : cursor => { options.onCaughtUp?.(); return cursor; },
  };
}

export function liveTailCursorPolicy(options: CursorPolicyOptions & {
  liveSeedLookbackBlocks?: number;
}): ChainEventCursorPolicy {
  const configured = options.liveSeedLookbackBlocks ?? 500;
  const lookback = Number.isFinite(configured) && configured >= 0 ? Math.floor(configured) : 500;
  return {
    legacyAggregateCursor: options.legacyAggregateCursor,
    requiresLiveHead: false,
    prepare: (cursor, { head }) => {
      if (head === undefined || cursor.headKnown) return { cursor, seeded: false };
      const seeded = cursor.lastBlock === 0;
      return { cursor: new ChainEventCursorSnapshot(seeded ? Math.max(0, head - lookback) : cursor.lastBlock, true), seeded };
    },
    resetPastHead: (cursor, head) => cursor.withBlock(Math.max(0, head - lookback)),
    complete: options.onCaughtUp === undefined ? undefined : cursor => { options.onCaughtUp?.(); return cursor; },
  };
}
