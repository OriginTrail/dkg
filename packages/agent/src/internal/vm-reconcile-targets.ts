// SPDX-License-Identifier: Apache-2.0
/** The host classifies each graph once. Reverse bindings are candidates,
 * never authoritative numeric addresses for registration hints. */
export type VmSweepTarget =
  | { id: string; mode: 'periodic'; kind: 'bound' | 'unbound' }
  | { id: string; mode: 'live'; kind: 'authoritative' | 'reverse'; onChainId: string }
  | { id: string; mode: 'live'; kind: 'unbound' };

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
  const liveOnly: string[] = [], discovery: string[] = [];
  const candidates = new Map<string, string>();
  const liveBindings = new Map<string, string>();
  const periodic: VmSweepTarget[] = [];
  for (const target of selected) {
    if (target.mode === 'periodic') { periodic.push(target); continue; }
    liveOnly.push(target.id);
    if (target.kind === 'authoritative') liveBindings.set(target.id, target.onChainId);
    if (target.kind === 'reverse') candidates.set(target.id, target.onChainId);
    if (target.kind === 'unbound') discovery.push(target.id);
  }
  const requests = registrations?.offer({ liveOnly, discovery, liveBindings, candidates }) ?? [];
  return { ...vmRotation(periodic), liveOnly, requests, isLifecycleCurrent };
}
