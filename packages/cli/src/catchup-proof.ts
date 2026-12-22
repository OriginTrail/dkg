// The agent owns the proof model used by both catch-up drivers.
export {
  addCatchupPlaneEvidence,
  catchupPeerPlaneEvidence,
  catchupPeerVerdict, classifyCatchupPlane, catchupPeerPlane, type CatchupPeerPlane,
  catchupPlaneCompletedWithoutFailure,
  catchupPlaneProvenByAuthorityHostedEmpty,
  catchupPlaneProvenByData,
  catchupPlaneProvenByHeldContent,
  catchupPlaneProvenBySelectedScope,
  catchupPlaneProvenByUnanimousEmpty,
  catchupPlaneReady,
  catchupRoundBrokeOffAnswer,
  catchupUnanimousEmptyPersistable,
  type CatchupPhaseProgress,
  type CatchupPlaneCompletionEvidence,
  type CatchupPlaneRoundDiagnostics,
} from '@origintrail-official/dkg-agent';
