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
const plans = new AsyncLocalStorage<{ open: boolean; draining: Set<Promise<unknown>> }>();

export function retainingQueryReads(): boolean { return plans.getStore()?.open === true; }

export function retainDetachedQuery(request: Promise<unknown>): void {
  const plan = plans.getStore();
  if (!plan?.open) return;
  plan.draining.add(request);
  const done = () => { plan.draining.delete(request); };
  void request.then(done, done);
}

export async function withRetainedQueryReads<T>(
  store: unknown, work: () => Promise<T>, options?: QueryOptions,
): Promise<T> {
  const owner = asQueryReadAdmissionCapability(store);
  const plan = { open: true, draining: new Set<Promise<unknown>>() };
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
