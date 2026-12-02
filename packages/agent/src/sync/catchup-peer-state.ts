import { classifyDurableProgress, type DurableProgressClassification, type DurableProgressSummary } from './durable-progress.js';
import type { CatchupPlaneResult, CatchupSharedMemoryContext } from './catchup-policy.js';

export interface CatchupPeerPhaseProgress extends DurableProgressSummary {
  readonly bytesReceived?: number;
  readonly emptyResponses?: number;
}

/** One peer's durable-plane history across a catch-up and its SWM-only continuations. */
export class CatchupPeerState {
  private durableDeferred = false;

  observeDurable(result: CatchupPlaneResult | null | undefined): void {
    this.durableDeferred ||= (result?.deferredBackpressure ?? 0) > 0;
  }

  sharedMemoryAdmission(context: CatchupSharedMemoryContext): CatchupSharedMemoryContext {
    return { ...context, reservedSlotOnly: context.reservedSlotOnly === true || this.durableDeferred };
  }

  succeeded(
    durable: CatchupPeerPhaseProgress | null | undefined,
    shared: CatchupPeerPhaseProgress | null | undefined,
    peerDenied: boolean,
    durableComplete?: boolean,
    sharedCompletion?: { progress: DurableProgressClassification; terminalBoundaryRequired: boolean },
  ): boolean {
    return catchupPeerSucceeded(durable, shared, peerDenied, durableComplete, sharedCompletion,
      { durableDeferred: this.durableDeferred });
  }
}

/** Job-scoped state, shared by both runner implementations and bounded by their selected peers. */
export class CatchupPeerStates {
  private readonly peers = new Map<string, CatchupPeerState>();
  forPeer(peerId: string): CatchupPeerState {
    let state = this.peers.get(peerId);
    if (!state) this.peers.set(peerId, state = new CatchupPeerState());
    return state;
  }
}

export function catchupPeerSucceeded(
  durable: CatchupPeerPhaseProgress | null | undefined,
  shared: CatchupPeerPhaseProgress | null | undefined,
  peerDenied: boolean,
  durableComplete?: boolean,
  sharedCompletion?: {
    progress: DurableProgressClassification;
    /** This lane requires an explicit terminal boundary, not just clean I/O. */
    terminalBoundaryRequired: boolean;
  },
  history?: { readonly durableDeferred: boolean },
): boolean {
  const durableProgress = classifyDurableProgress(durable, { complete: durableComplete });
  const sharedProgress = shared
    ? sharedCompletion?.progress ?? classifyDurableProgress(shared)
    : null;
  if (
    !catchupPeerResponded(durable, shared)
    || peerDenied
    || durableProgress.denied
    || Boolean(sharedProgress?.denied)
  ) return false;
  if (history?.durableDeferred || durableProgress.deferredByBackpressure || sharedProgress?.deferredByBackpressure) return false;
  const peerTransportFailed = durableProgress.transportFailed || Boolean(sharedProgress?.transportFailed);
  if (peerTransportFailed) return false;
  const peerPhaseFailed = durableProgress.phaseFailed || Boolean(sharedProgress?.phaseFailed);
  if (peerPhaseFailed) return false;
  if (durableProgress.integrityRejected || sharedProgress?.integrityRejected) return false;
  if (sharedCompletion?.terminalBoundaryRequired
    && !sharedCompletion.progress.completedWithoutFailure) return false;
  const peerMadeProgress = durableProgress.madeReadinessProgress
    || Boolean(sharedProgress?.madeReadinessProgress);
  const peerMetadataOnly = !peerMadeProgress
    && (durableProgress.hasMetadataEvidence || Boolean(sharedProgress?.hasMetadataEvidence));
  const peerTimedOut = durableProgress.timedOut || Boolean(sharedProgress?.timedOut);
  return !peerTimedOut && (peerMadeProgress || !peerMetadataOnly);
}

export function catchupPeerResponded(
  durable: CatchupPeerPhaseProgress | null | undefined,
  shared: CatchupPeerPhaseProgress | null | undefined,
): boolean {
  // A plane the walk deliberately skipped (already proven by an earlier peer)
  // is absent, not silent: it must not be read as this peer having answered.
  const phaseResponded = (phase: CatchupPeerPhaseProgress | null | undefined): boolean => {
    if (!phase) return false;
    const progress = classifyDurableProgress(phase);
    if (progress.transportFailed) return false;
    if (!progress.deferredByBackpressure) return true;
    return (phase.bytesReceived ?? 0) > 0
      || (phase.completedPhases ?? 0) > 0
      || (phase.emptyResponses ?? 0) > 0
      || (phase.insertedMetaTriples ?? 0) > 0
      || (phase.insertedDataTriples ?? phase.insertedTriples ?? 0) > 0;
  };
  return phaseResponded(durable) || phaseResponded(shared);
}

