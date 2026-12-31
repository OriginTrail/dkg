/** Queue facts for one pure priority/aging decision. Blocked entries retain debt. */
export interface PriorityAdmissionFairnessEntry {
  readonly sequence: number;
  readonly priority: number;
  readonly enqueuedAt: number;
  readonly agingThresholdMs: number;
}

export function isPriorityAdmissionAged(entry: PriorityAdmissionFairnessEntry, now: number): boolean {
  return now - entry.enqueuedAt >= entry.agingThresholdMs;
}

export function reconcilePriorityAdmissionDebt(
  entries: readonly PriorityAdmissionFairnessEntry[], debt: boolean, now: number,
): boolean {
  return debt && entries.some(entry => isPriorityAdmissionAged(entry, now));
}

/** `afterStart` is committed only after a successful capacity claim. */
export function selectPriorityAdmissionTurn(
  candidates: readonly (PriorityAdmissionFairnessEntry & { readonly index: number; readonly runnable: boolean })[],
  debt: boolean, now: number,
): { debt: boolean; selected?: { index: number; aged: boolean; afterStart: boolean } } {
  debt = reconcilePriorityAdmissionDebt(candidates, debt, now);
  const runnable = candidates.filter(entry => entry.runnable);
  const aged = runnable.filter(entry => isPriorityAdmissionAged(entry, now))
    .sort((a, b) => a.sequence - b.sequence)[0];
  if (debt && aged) return { debt, selected: { index: aged.index, aged: true, afterStart: false } };
  const highest = runnable.sort((a, b) => b.priority - a.priority || a.sequence - b.sequence)[0];
  if (!highest) return { debt };
  const createsDebt = !debt && candidates.some(entry => entry.index !== highest.index
    && entry.priority < highest.priority && isPriorityAdmissionAged(entry, now));
  return { debt, selected: { index: highest.index,
    aged: isPriorityAdmissionAged(highest, now), afterStart: debt || createsDebt } };
}
