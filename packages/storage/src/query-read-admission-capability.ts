import { AsyncLocalStorage } from 'node:async_hooks';
import { findTripleStoreCapability, type TripleStore, type QueryOptions } from './triple-store.js';

export type QueryReadAdmissionCapability = Required<Pick<TripleStore, 'withQueryReadAdmission'>>;

/** Discover the admission lifetime owner; reads still use the outer store. */
export function asQueryReadAdmissionCapability(store: unknown): QueryReadAdmissionCapability | null {
  return findTripleStoreCapability(store, (candidate): candidate is QueryReadAdmissionCapability =>
    typeof candidate === 'object' && candidate !== null
      && typeof (candidate as Partial<QueryReadAdmissionCapability>).withQueryReadAdmission === 'function');
}

// A read plan can own its external concurrency slot beyond logical cancellation.
// Only requests launched in this plan participate. Ordinary queries keep their
// existing cancellation and store scheduling behavior.
export const queryRetirementOwner = Symbol('queryRetirementOwner');
type Lifetime = { readonly [queryRetirementOwner]: object };
const plans = new AsyncLocalStorage<{ owner?: object; open: boolean; draining: Set<Promise<unknown>> }>();

export function retainingQueryReads(owner: object): boolean {
  const plan = plans.getStore();
  return plan?.open === true && plan.owner === owner;
}

export function retainDetachedQuery(owner: object, request: Promise<unknown>): void {
  const plan = plans.getStore();
  if (!plan?.open || plan.owner !== owner) return;
  plan.draining.add(request);
  const done = () => { plan.draining.delete(request); };
  void request.then(done, done);
}

export async function withRetainedQueryReads<T>(
  store: unknown, work: () => Promise<T>, options?: QueryOptions,
): Promise<T> {
  const owner = asQueryReadAdmissionCapability(store);
  const retirement = findTripleStoreCapability(store, (candidate): candidate is Lifetime =>
    typeof candidate === 'object' && candidate !== null && queryRetirementOwner in candidate);
  const plan = { owner: retirement?.[queryRetirementOwner], open: true, draining: new Set<Promise<unknown>>() };
  return plans.run(plan, async () => {
    try {
      options?.signal?.throwIfAborted();
      return await (owner ? owner.withQueryReadAdmission(work, options) : work());
    } finally {
      plan.open = false;
      if (plan.draining.size) await Promise.allSettled(plan.draining);
    }
  });
}
