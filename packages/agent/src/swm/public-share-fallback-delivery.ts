// SPDX-License-Identifier: Apache-2.0
import type { ExecuteSubstrateFanOutResult } from './substrate-fanout.js';

export type PublicShareFallbackReason = 'no-recipient' | 'all-refused' | 'unconfirmed';

export interface PublicShareFallbackObligation {
  readonly reason?: PublicShareFallbackReason;
  readonly holderWanted: boolean;
  readonly ownerRouted: boolean;
}

/** Decide retention once from the completed fan-out; no second outcome accumulator. */
export function publicShareFallbackAfterFanout(
  roles: {
    readonly publicShare: boolean;
    readonly holders: ReadonlySet<string>;
    readonly recipients: readonly string[];
    readonly enumeratedCount: number;
    readonly ownerRouted: boolean;
  },
  result: ExecuteSubstrateFanOutResult,
): PublicShareFallbackObligation | undefined {
  if (!roles.publicShare || roles.enumeratedCount !== 0 || roles.recipients.length === 0
    || !roles.recipients.every(peer => roles.holders.has(peer))
    || result.attempted !== roles.recipients.length || result.delivered !== 0) return undefined;
  // Only holder Cores were reachable, and none confirmed application. An
  // outbox/ACK retry may still succeed, but neither preserves a fresh signed
  // envelope for the full retention window. Owed sends never enqueue again.
  return {
    reason: result.rejected === result.attempted ? 'all-refused' : 'unconfirmed',
    holderWanted: true,
    ownerRouted: roles.ownerRouted,
  };
}
