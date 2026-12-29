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
  /** From a member's peer: how many of its shares carry no proof of their author or were not looked at, and whether the others were all read. */
  withoutProof?: number;
  notLookedAt?: number;
  memberComplete?: boolean;
  memberError?: string;
};

/**
 * Ask one peer for a graph's shared memory: for a public graph that a catalog holds, for any other one, or for the shares of
 * a private graph that a member's node keeps and that their authors have signed.
 */
export async function askPeerForSharedMemory(
  agent: any, peerId: string, contextGraphId: string, as: 'member' | 'selected-public' | 'ordinary',
): Promise<SwmCatchupDetailedResult> {
  if (as === 'member') {
    const { insertedTriples, fetchedDataTriples, fetchedMetaTriples, withoutProof, notLookedAt, completed, error } = await agent.takeProvenSharesOf(contextGraphId, peerId);
    return { insertedTriples, fetchedDataTriples, fetchedMetaTriples, withoutProof, notLookedAt, memberComplete: completed, memberError: error };
  }
  if (as === 'selected-public') {
    // Selected recovery has a typed terminal wrapper; the route's accounting consumes the underlying diagnostics.
    const { shared } = await agent.syncSelectedSharedMemoryFromPeerDetailed(peerId, [contextGraphId], {
      selectedSwmPriority: true,
      requestedScope: { kind: 'selected-public', targets: [{ contextGraphId, lane: 'selected-public' }] },
      source: 'catchup-foreground',
    });
    return shared;
  }
  return typeof agent.syncSharedMemoryFromPeerDetailed === 'function'
    ? agent.syncSharedMemoryFromPeerDetailed(peerId, [contextGraphId])
    : { insertedTriples: await agent.syncSharedMemoryFromPeer(peerId, [contextGraphId]) };
}

/** What a member's peer could not bring of a private graph, or nothing when that is all of it, or the peer is no member's. */
export function swmMemberHint(contextGraphId: string, peerId: string, result: SwmCatchupDetailedResult): string[] {
  const { notLookedAt, memberComplete } = result;
  const left = [
    ...(result.withoutProof ? [`${result.withoutProof} of its shares carry no proof of their author, and only the graph's owner can bring them.`] : []),
    ...(notLookedAt ? [`${memberComplete ? '' : 'at least '}${notLookedAt} of its shares were not looked at${memberComplete ? '.' : ', so ask again, best within ten minutes.'}`] : []),
    ...(memberComplete === false && !notLookedAt ? ['not all of its proven shares could be read, so ask again later.'] : []),
  ];
  return left.length === 0 ? [] : [`The peer ${peerId} is a member's, not the owner's, for "${contextGraphId}": ${left.join(' Also, ')}`];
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
