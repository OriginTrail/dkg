// Which peers POST /api/shared-memory/catchup asked, and what each answered.

import { classifySwmCatchupPeerOutcome, createSwmCatchupPeerSelector } from '@origintrail-official/dkg-agent';

export const swmCatchupPeerSelector = createSwmCatchupPeerSelector();

export type SwmCatchupDetailedResult = {
  localYield?: true;
  localYieldFailedPhases?: number;
  insertedTriples: number;
  fetchedDataTriples?: number;
  fetchedMetaTriples?: number;
  deniedPhases?: number;
  failedPeers?: number;
  failedPhases?: number;
  timedOutPhases?: number;
  backoffWorthyFailures?: number;
  /** Why the peer was not asked at all, for a private graph that only its owner serves. */
  notAsked?: string;
};

export function swmCatchupResultFromInserted(insertedTriples: number): SwmCatchupDetailedResult {
  return { insertedTriples };
}

function swmCatchupOutcomeInput(result: SwmCatchupDetailedResult, errorMessage?: string) {
  return {
    // Preserve the agent's symbol-keyed internal cause model through this
    // in-process edge. JSON responses still expose only the legacy fields.
    ...result,
    errorMessage,
  };
}

export function recordSwmCatchupPeerOutcome(
  contextGraphId: string,
  peerId: string,
  result: SwmCatchupDetailedResult,
  errorMessage?: string,
): void {
  const outcome = classifySwmCatchupPeerOutcome(
    swmCatchupOutcomeInput(result, errorMessage),
  );
  if (outcome) swmCatchupPeerSelector.record(contextGraphId, peerId, outcome);
}

/** Why a catch-up asked no peer for a private graph's shared memory, which only the owner's peers serve. */
export function swmNobodyAskedHint(input: {
  readonly contextGraphId: string;
  /** The peer the caller named, if any. */
  readonly namedPeerId?: string;
  /** The owner's peers this node knows; undefined when it knows none. */
  readonly ownerPeerIds?: readonly string[];
  readonly connectedPeerIds: readonly string[];
}): string {
  const { contextGraphId, namedPeerId, ownerPeerIds, connectedPeerIds } = input;
  let reason = 'the peer of the private graph\'s owner is not known, and no connected peer supports the sync.';
  if (ownerPeerIds !== undefined) {
    if (namedPeerId !== undefined && !ownerPeerIds.includes(namedPeerId)) {
      reason = `the peer ${namedPeerId} is not among the peers of the private graph's owner that this node knows.`;
    } else if (ownerPeerIds.some((peerId) => connectedPeerIds.includes(peerId))) {
      reason = 'the connected peer of the private graph\'s owner does not support the sync.';
    } else {
      reason = 'no peer of the private graph\'s owner is connected.';
    }
  }
  return `Nobody could be asked for the shared memory of "${contextGraphId}": ${reason}`;
}

export function uniquePeerIds(peerIds: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const peerId of peerIds) {
    if (!peerId || seen.has(peerId)) continue;
    seen.add(peerId);
    out.push(peerId);
  }
  return out;
}
