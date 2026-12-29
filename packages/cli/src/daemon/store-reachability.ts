/**
 * A cheap check, for `dkg status`, that an external store answers at all.
 *
 * The quad count is too expensive to run on every status request, so it is
 * reused for minutes, and a store that dies meanwhile would keep showing its
 * last count. `ASK { ?s ?p ?o }` returns at the first triple, so it can run on
 * every explicit request. Blazegraph can answer that ASK while named graph
 * reads stall (#4423). Read one entry from its store identity graph instead.
 * An untagged store returns no rows, which is still a successful read.
 *
 * The probe is never aborted. On a managed Oxigraph, abandoning a read that
 * was already sent hands it to the retained-deadline recovery, which restarts
 * the server at the read's deadline because Oxigraph keeps evaluating it; a
 * slow probe must not restart a busy, healthy store. A caller waits a bounded
 * time instead, and concurrent callers share the probe that is still running.
 */
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { isStoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
import { STORE_IDENTITY_READ } from './store-health-check.js';
import type { StoreReachability } from '../status-store-quads-wire.js';

/** How long a status request waits for the store's answer. */
const STORE_PROBE_WAIT_MS = 5_000;

// Keyed by store, unlike the count cache's single module-level slot. The
// daemon has one store, so both hold one entry at a time. The count cache is
// emptied through invalidateExternalStoreQuadsCache(), which the managed
// Oxigraph supervisor needs anyway; a probe is never aborted and has no such
// reset, so in a single slot one that never settles would answer for every
// store checked after it, such as the next test's.
const askProbes = new WeakMap<DKGAgent['store'], Promise<StoreReachability>>();
const namedGraphProbes = new WeakMap<DKGAgent['store'], Promise<StoreReachability>>();

function runProbe(agent: DKGAgent, backend?: string): Promise<StoreReachability> {
  return Promise.resolve()
    .then(() => agent.store.query(
      backend === 'blazegraph' ? `${STORE_IDENTITY_READ} LIMIT 1` : 'ASK { ?s ?p ?o }',
      { priority: 'health', source: 'daemon.status.storeProbe' },
    ))
    .then(
      // Any answer, false included (an empty store), means it is reachable.
      (): StoreReachability => 'reachable',
      // The daemon's store scheduler refused or timed out the queued probe:
      // that is daemon load, which says nothing about the store itself.
      (error: unknown): StoreReachability =>
        isStoreSchedulerBusyError(error) ? 'no-answer' : 'unreachable',
    );
}

/**
 * Whether the external store answers, waiting at most `waitMs` for it; a
 * probe that has not settled by then keeps running and later callers share
 * it. Never rejects.
 */
export async function probeExternalStore(
  agent: DKGAgent,
  options: number | { waitMs?: number; backend?: string } = {},
): Promise<StoreReachability> {
  // The queue contention harness and older callers pass a numeric deadline.
  const { waitMs = STORE_PROBE_WAIT_MS, backend } = typeof options === 'number' ? { waitMs: options } : options;
  const runningProbes = backend === 'blazegraph' ? namedGraphProbes : askProbes;
  const store = agent.store;
  let probe = runningProbes.get(store);
  if (probe === undefined) {
    const started = runProbe(agent, backend);
    probe = started;
    runningProbes.set(store, started);
    void started.then(() => {
      if (runningProbes.get(store) === started) runningProbes.delete(store);
    });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const noAnswer = new Promise<StoreReachability>((resolve) => {
    timer = setTimeout(() => resolve('no-answer'), waitMs);
  });
  try {
    return await Promise.race([probe, noAnswer]);
  } finally {
    clearTimeout(timer);
  }
}
