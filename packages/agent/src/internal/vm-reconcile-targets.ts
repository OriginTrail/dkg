// SPDX-License-Identifier: Apache-2.0
/** The host classifies each graph once. Reverse bindings are candidates,
 * never authoritative numeric addresses for registration hints. */
export type VmSweepTarget =
  | { id: string; mode: 'periodic'; kind: 'bound' | 'unbound' }
  | { id: string; mode: 'live'; kind: 'authoritative'; onChainId: string }
  | { id: string; mode: 'live'; kind: 'reverse' | 'unbound' };

export function vmRotation(selected: readonly VmSweepTarget[]) {
  const bound: string[] = [], unbound: string[] = [];
  for (const { id, kind } of selected) (kind === 'unbound' ? unbound : bound).push(id);
  return { bound, unbound };
}

export function vmTimerAdmission(selected: readonly VmSweepTarget[]) {
  const liveOnly: string[] = [], discovery: string[] = [];
  const liveBindings = new Map<string, string>();
  const periodic: VmSweepTarget[] = [];
  for (const target of selected) {
    if (target.mode === 'periodic') { periodic.push(target); continue; }
    liveOnly.push(target.id);
    if (target.kind === 'authoritative') liveBindings.set(target.id, target.onChainId);
    if (target.kind === 'unbound') discovery.push(target.id);
  }
  return { ...vmRotation(periodic), liveOnly, discovery, liveBindings };
}
