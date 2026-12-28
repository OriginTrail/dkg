import type { VmRecoveryRotationPolicy, VmRecoveryRotationTarget } from '../../src/vm-recovery-rotation-policy.js';

/** Establish suppression through the same evidence transitions as production. */
export function establishCleanAbsenceBackoff(
  policy: VmRecoveryRotationPolicy, target: VmRecoveryRotationTarget, peers: readonly string[],
) {
  const record = policy.prepare(target, peers).record;
  if (!record) throw new Error('Fixture could not admit a recovery rotation');
  for (const peer of peers) {
    policy.recordAttempt(target, peer, record);
    policy.settle(target, peer, 'clean-absent', peers, record);
  }
  return record;
}
