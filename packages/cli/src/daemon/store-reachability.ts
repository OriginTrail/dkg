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

// Share only identical probes on the same store. A caller timing out
// leaves the underlying read running until the store answers.
function probeKind(query: string) {
  return { query, pending: new WeakMap<DKGAgent['store'], Promise<StoreReachability>>() };
}
const ordinary = probeKind('ASK { ?s ?p ?o }');
const namedGraph = probeKind(`${STORE_IDENTITY_READ} LIMIT 1`);

function runProbe(agent: DKGAgent, query: string): Promise<StoreReachability> {
  return Promise.resolve()
    .then(() => agent.store.query(
      query,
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
  const { query, pending: runningProbes } = backend === 'blazegraph' ? namedGraph : ordinary;
  const store = agent.store;
  let probe = runningProbes.get(store);
  if (probe === undefined) {
    const started = runProbe(agent, query);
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
