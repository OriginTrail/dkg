import type { OperationContext } from '@origintrail-official/dkg-core';
import { ChainEventCursorSnapshot, type ChainEventCursorPolicy } from './chain-event-cursor-state.js';
import { pendingConfirmationRecovery, type PendingConfirmationScan } from './pending-confirmation-scan.js';

export type ChainEventPollerLaneCursorStrategy =
  | (PendingConfirmationScan & { kind: 'pending-confirmations'; legacyAggregateCursor: false; onCaughtUp(revision: number): void })
  | { kind: 'full-history'; legacyAggregateCursor: boolean; onCaughtUp?(): void; onBackfillFromGenesis?(ctx: OperationContext): void }
  | { kind: 'live-tail'; legacyAggregateCursor: boolean; onCaughtUp?(): void; liveSeedLookbackBlocks?: number };

/** Normalize strategy selection once; every scan phase uses the same policy port. */
export function chainEventCursorPolicy(strategy: ChainEventPollerLaneCursorStrategy): ChainEventCursorPolicy {
  if (strategy.kind === 'pending-confirmations') return pendingConfirmationRecovery(strategy, revision => strategy.onCaughtUp(revision));
  const liveTail = strategy.kind === 'live-tail';
  const configuredLookback = liveTail ? strategy.liveSeedLookbackBlocks ?? 500 : 500;
  const lookback = Number.isFinite(configuredLookback) && configuredLookback >= 0 ? Math.floor(configuredLookback) : 500;
  return {
    legacyAggregateCursor: strategy.legacyAggregateCursor,
    requiresLiveHead: false,
    completionRequired: strategy.onCaughtUp !== undefined,
    prepare: (cursor, { head }, ctx) => {
      if (head === undefined || cursor.headKnown) return { cursor, seeded: false };
      const seeded = liveTail && cursor.lastBlock === 0;
      if (!liveTail && cursor.lastBlock === 0) strategy.onBackfillFromGenesis?.(ctx);
      return { cursor: new ChainEventCursorSnapshot(seeded ? Math.max(0, head - lookback) : cursor.lastBlock, true), seeded };
    },
    resetPastHead: (cursor, head) => cursor.withBlock(liveTail ? Math.max(0, head - lookback) : head),
    complete: cursor => { strategy.onCaughtUp?.(); return cursor; },
  };
}
