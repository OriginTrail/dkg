// SPDX-License-Identifier: Apache-2.0
/** The host classifies each graph once. Reverse bindings are candidates,
 * never authoritative numeric addresses for registration hints. */
export type VmSweepTarget =
  | { id: string; mode: 'periodic'; kind: 'bound' | 'unbound' }
  | { id: string; mode: 'live'; kind: 'authoritative' | 'reverse'; onChainId: string }
  | { id: string; mode: 'live'; kind: 'unbound' };

/** Rotation buckets only determine visitation order. A reverse target
 * still requires binding verification when an explicit sweep dispatches it. */
export function vmRotation(selected: readonly VmSweepTarget[]) {
  const bound: string[] = [], unbound: string[] = [];
  for (const { id, kind } of selected) (kind === 'unbound' ? unbound : bound).push(id);
  return { bound, unbound };
}

export function vmTimerAdmission({ selected, registrations, isLifecycleCurrent }: {
  selected: readonly VmSweepTarget[];
  registrations?: import('./vm-registration-hints.js').VmRegistrationHints;
  isLifecycleCurrent: () => boolean;
}) {
  const live = selected.filter(target => target.mode === 'live');
  const liveOnly = live.map(target => target.id);
  const periodic = selected.filter(target => target.mode === 'periodic');
  const requests = registrations?.offer(live) ?? [];
  return { ...vmRotation(periodic), liveOnly, requests, isLifecycleCurrent };
}
