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
