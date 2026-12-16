// The agent owns the proof model used by both catch-up drivers.
export {
  addCatchupPlaneEvidence,
  catchupPeerPlaneEvidence,
  catchupPlaneCompletedWithoutFailure,
  catchupPlaneProvenByAuthorityHostedEmpty,
  catchupPlaneProvenByData,
  catchupPlaneProvenByHeldContent,
  catchupPlaneProvenBySelectedScope,
  catchupPlaneProvenByUnanimousEmpty,
  catchupPlaneReady,
  catchupUnanimousEmptyPersistable,
  type CatchupPhaseProgress,
  type CatchupPlaneCompletionEvidence,
  type CatchupPlaneRoundDiagnostics,
} from '@origintrail-official/dkg-agent';
