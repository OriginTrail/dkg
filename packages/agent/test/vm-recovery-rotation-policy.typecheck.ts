import type { VmRecoveryRotationPolicy, VmRecoveryRotationTarget } from '../src/vm-recovery-rotation-policy.js';

declare const policy: VmRecoveryRotationPolicy;
declare const target: VmRecoveryRotationTarget;
const current = policy.current(target)!;
// @ts-expect-error callers cannot write policy state through current().
current.phase = 'backoff';
// @ts-expect-error peer evidence is read-only too.
current.attemptedPeerIds.clear();
const prepared = policy.prepare(target, ['peer']).record!;
// @ts-expect-error preparations retain identity without granting mutation authority.
prepared.failures = 10;
// @ts-expect-error callers cannot add clean-absence evidence.
prepared.cleanAbsentPeerIds.add('peer');
const admission = policy.beginBatch([target], ['peer']);
// @ts-expect-error pre-network views are read-only.
admission.suppressedRecords[0]!.candidatePeerIds.add('other');
// @ts-expect-error installed admission handles are read-only.
admission.finish(['peer'], true)[0]!.record!.lastAttemptedPeerId = 'other';
const inspected = policy.inspection.get(policy.slotKey(target))!;
// @ts-expect-error inspection cannot clear evidence.
inspected.attemptedPeerIds.clear();
// @ts-expect-error optional evidence is also a ReadonlySet.
inspected.streamSetbackPeerIds?.add('other');
// @ts-expect-error iteration must not leak mutable records.
policy.inspection.values().next().value!.phase = 'collecting';
// @ts-expect-error inspection exposes no map mutation operations.
policy.inspection.clear();
const execution = admission.finish(['peer'], true)[0]!;
// @ts-expect-error transport cannot replace the captured record.
execution.record = undefined;
// @ts-expect-error internal bookkeeping stays inside admission.
execution.slotKey;
// @ts-expect-error transport cannot see an intermediate suppression decision.
execution.suppressed;
