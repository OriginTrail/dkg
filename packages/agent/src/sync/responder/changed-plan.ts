import type { TripleStore } from '@origintrail-official/dkg-storage';

interface PlanDifference {
  readonly graph: string;
  readonly expected?: number;
  /** A read asks for one row more than planned: a larger number means "at least". */
  readonly found?: number;
}

/** A read found other rows in the store than the session plan it follows has counted. */
export class SyncPlanChangedError extends Error {
  constructor(message: string, readonly difference: PlanDifference) { super(message); }
}

/** New plans that one read of page zero may build. */
export const PLAN_REBUILDS_PER_READ = 2;

/**
 * How long a difference that stayed the same for a newly built plan is
 * remembered. The graph then differs from its own description, for good or
 * until a second write brings the other half. Every request still builds and
 * reads a new plan; the remembered difference only spares it the second look.
 */
export const LASTING_DIFFERENCE_KEEP_MS = 60_000;
const LASTING_DIFFERENCES_MAX = 256;

/** Plans that differed from the store. They serve no page any more. */
const changedPlans = new WeakSet<object>();

/** Per store: the graphs whose difference lasts, with the difference and the time until which it is remembered. */
const lastingDifferences = new WeakMap<TripleStore, Map<string, { error: SyncPlanChangedError; until: number }>>();

function rememberDifference(store: TripleStore, error: SyncPlanChangedError): void {
  const known = lastingDifferences.get(store) ?? new Map<string, { error: SyncPlanChangedError; until: number }>();
  lastingDifferences.set(store, known);
  known.delete(error.difference.graph);
  known.set(error.difference.graph, { error, until: Date.now() + LASTING_DIFFERENCE_KEEP_MS });
  if (known.size > LASTING_DIFFERENCES_MAX) known.delete(known.keys().next().value!);
}

function isRememberedDifference(store: TripleStore, error: SyncPlanChangedError): boolean {
  const known = lastingDifferences.get(store)?.get(error.difference.graph);
  return known !== undefined && known.until > Date.now() && sameDifference(known.error, error);
}

const observers = new WeakMap<TripleStore, (message: string) => void>();

/** Told once for every read whose plan differed from the store. */
export function observeChangedPlans(store: TripleStore, observer: (message: string) => void): void {
  observers.set(store, observer);
}

function sameDifference(a: SyncPlanChangedError, b: SyncPlanChangedError): boolean {
  return a.message === b.message
    && a.difference.expected === b.difference.expected && a.difference.found === b.difference.found;
}

function report(store: TripleStore, error: SyncPlanChangedError, outcome: string): void {
  const { graph, expected, found } = error.difference;
  const rows = expected === undefined || found === undefined ? ''
    : ` expected=${expected} found=${found}${found > expected ? '+' : ''}`;
  observers.get(store)?.(`Sync responder plan changed graph=${graph}${rows} outcome=${outcome}`);
}

/** True when a read showed that the kept plan no longer describes the store. */
export function isChangedPlan(plan: unknown): boolean {
  return typeof plan === 'object' && plan !== null && changedPlans.has(plan);
}

/** `changedGraph`: the graph whose rows just differed, for a plan that is built because of it. */
export type SessionPlanGetter<T> = (
  pageOffset: number, pageSignal: AbortSignal | undefined, changedGraph?: string,
) => Promise<T>;

/**
 * Read a page by the session's plan. A plan counts rows first and its pages
 * are read later, so a write in between makes the two differ.
 *
 * Such a plan is not used again. For page zero nothing of it has been handed
 * out, so the same request builds a new one and reads once more, at most
 * {@link PLAN_REBUILDS_PER_READ} times. A later page fails, and the next
 * request of that session is told that its plan expired: the numeric offset
 * only means something within the plan it came from.
 */
export async function readBySessionPlan<T extends object, R>(
  store: TripleStore,
  getPlan: SessionPlanGetter<T>,
  pageOffset: number,
  pageSignal: AbortSignal | undefined,
  read: (plan: T) => Promise<R>,
): Promise<R> {
  let plan = await getPlan(pageOffset, pageSignal);
  let previous: SyncPlanChangedError | undefined;
  for (let rebuilds = 0; ; rebuilds += 1) {
    try {
      const page = await read(plan);
      if (previous) report(store, previous, 'served-with-new-plan');
      return page;
    } catch (error) {
      if (!(error instanceof SyncPlanChangedError)) {
        if (previous) report(store, previous, 'new-read-failed');
        throw error;
      }
      changedPlans.add(plan);
      const lasting = isRememberedDifference(store, error) || (previous !== undefined && sameDifference(previous, error));
      if (lasting) rememberDifference(store, error);
      if (pageOffset > 0 || lasting || rebuilds >= PLAN_REBUILDS_PER_READ) {
        report(store, error, pageOffset > 0 ? 'session-ended' : lasting ? 'refused-same-difference' : 'refused-still-changing');
        throw error;
      }
      previous = error;
      plan = await getPlan(0, pageSignal, error.difference.graph);
    }
  }
}
