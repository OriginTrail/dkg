import { AsyncLocalStorage } from 'node:async_hooks';
import { findTripleStoreCapability, type TripleStore, type QueryOptions } from './triple-store.js';

export type QueryReadAdmissionCapability = Required<Pick<TripleStore, 'withQueryReadAdmission'>>;

/** Discover the admission lifetime owner; reads still use the outer store. */
export function asQueryReadAdmissionCapability(store: unknown): QueryReadAdmissionCapability | null {
  return findTripleStoreCapability(store, (candidate): candidate is QueryReadAdmissionCapability =>
    typeof candidate === 'object' && candidate !== null
      && typeof (candidate as Partial<QueryReadAdmissionCapability>).withQueryReadAdmission === 'function');
}

// A backend either admits the whole read with its scheduler or retains
// only its own physical requests while the caller releases its slot.
export const retainedReads = Symbol('retainedReads');
type Backend = { readonly [retainedReads]: RetainedReads };
type Scope = { open: boolean; draining: Set<Promise<unknown>> };

export class RetainedReads {
  private readonly scopes = new AsyncLocalStorage<Scope>();

  /** Capture registration at dispatch. A callback escaping its plan cannot extend it. */
  current(): ((request: Promise<unknown>) => void) | undefined {
    const plan = this.scopes.getStore();
    if (!plan?.open) return;
    return request => {
      if (!plan.open) return;
      plan.draining.add(request);
      const done = () => { plan.draining.delete(request); };
      void request.then(done, done);
    };
  }

  run<T>(work: () => Promise<T>): Promise<T> {
    const plan = { open: true, draining: new Set<Promise<unknown>>() };
    return this.scopes.run(plan, async () => {
      try { return await work(); }
      finally {
        plan.open = false;
        if (plan.draining.size) await Promise.allSettled(plan.draining);
      }
    });
  }
}

export async function withRetainedQueryReads<T>(
  store: unknown, work: () => Promise<T>, options?: QueryOptions,
): Promise<T> {
  options?.signal?.throwIfAborted();
  const backend = findTripleStoreCapability(store, (x): x is Backend | QueryReadAdmissionCapability =>
    typeof x === 'object' && x !== null && (retainedReads in x ||
      typeof (x as Partial<QueryReadAdmissionCapability>).withQueryReadAdmission === 'function'));
  if (!backend) return work();
  return retainedReads in backend ? backend[retainedReads].run(work)
    : backend.withQueryReadAdmission(work, options);
}
