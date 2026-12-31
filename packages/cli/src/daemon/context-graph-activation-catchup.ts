import { migrateActivatedContextGraphReadiness } from '../context-graph-readiness-migration.js';
// daemon/context-graph-activation-catchup.ts
//
// Catches up a persisted subscription that came back unsynced.
//
// The agent restores a persisted subscription at start, or later when the read
// authority it waited for recovers or a rolling activation slot frees, by
// installing the flags it had persisted. That brings `synced` back only for a
// graph a catch-up job had already proven. A subscription whose job never
// finished (the node stopped first) or never proved the graph came back
// unsynced and stayed so until the operator subscribed again, because only the
// subscribe route starts catch-up jobs.
//
// So the daemon runs the subscribe route's job for such a subscription: once
// for every unsynced subscription that is live when the catch-up runner is
// ready, and again whenever the agent activates one later. Jobs run one at a
// time, as background work. A subscription that was dormant during the startup
// readiness migration is migrated first, so its persisted flags are judged as
// those of every other row. The graph is read as its own local agent, not as
// the node's default agent. An admission that cannot be read now is asked again
// after a growing delay, a bounded number of times; a refusal is final. A
// subscription saved under its on-chain name hash that the agent replaces by
// its verified cleartext id while it waits here is caught up under that id.
//
// A subscription that counts as synced needs no job, but its node may still
// hold no definition of the graph: a public graph with a plain name got none
// before the definition could come from the chain. Such a graph cannot be
// written to, and nothing else would ever fetch the definition. So a synced
// subscription is looked at too, after all unsynced ones: one local read, and
// where the definition of a registered graph is missing, the definition alone
// is fetched: no content, and no readiness changes. A node with hundreds of
// graphs stays bounded: one graph at a time, each for at most
// `DEFINITION_LOOKUP_TIMEOUT_MS`, and the chain is read for at most
// `DEFINITION_LOOKUPS_PER_START` of them.

import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { DKGEvent, SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';
import {
  type ContextGraphReadinessStore,
} from '../context-graph-readiness.js';
import { registeredPublicProof, startContextGraphCatchupJob } from './context-graph-catchup-job.js';
import { registerContextGraphCatchupProgress } from './context-graph-catchup-progress.js';
import {
  CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS,
  followContextGraphCatchupJob,
  readinessRepeatTimers,
} from './context-graph-readiness-repeat.js';
import { readLocalAgentSubscriptionAdmission } from './context-graph-subscription-admission.js';
import { daemonState } from './state.js';
import type { CatchupTracker } from './types.js';

export interface ActivationCatchupInput {
  readonly agent: DKGAgent;
  readonly store: Partial<ContextGraphReadinessStore>;
  readonly catchupTracker: CatchupTracker;
  readonly log: (message: string) => void;
}

/**
 * Delay before each new admission read of an activation whose admission could
 * not be read, in order: the readiness repeat's schedule, about an hour in all.
 */
export const ACTIVATION_ADMISSION_RETRY_DELAYS_MS = CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS;

/**
 * For how many synced graphs one start of the node reads the chain to get a
 * missing definition. Some graphs never get one here, a private one for
 * example, and would take the same places at every start: so each start begins
 * at another graph, and the others get their turn.
 */
export const DEFINITION_LOOKUPS_PER_START = 200;

/** How long one graph's admission and definition may take together before the next graph has its turn. */
export const DEFINITION_LOOKUP_TIMEOUT_MS = 30_000;

const systemContextGraphs = new Set<string>(Object.values(SYSTEM_CONTEXT_GRAPHS));

/**
 * What one catch-up did: started a job, found none wanted, could not read the
 * admission, found the subscription under its cleartext id, to catch up anew,
 * or got no answer yet for the definition of a synced graph, from this node's
 * store or from the chain.
 */
type CatchUpOutcome = 'started' | 'skipped' | 'unavailable' | 'no-definition-yet' | { readonly requeue: string };

/** The synced graphs whose missing definition this start looks up, and the end of all lookups. */
interface DefinitionLookups {
  readonly graphs: Set<string>;
  boundReported: boolean;
  readonly stopped: AbortSignal;
}

/**
 * Start catching up unsynced subscriptions, now and on every later
 * activation. Call it once the catch-up runner exists. Returns a function that
 * stops listening, cancels the pending admission reads and starts no further
 * job; a job already started runs on as any other job does.
 */
export function startActivationCatchups(input: ActivationCatchupInput): () => void {
  const { agent } = input;
  const queue: string[] = [];
  /** Synced subscriptions, whose definition may be missing: looked at only while no other waits. */
  const syncedQueue: string[] = [];
  const stopping = new AbortController();
  const definitions: DefinitionLookups = { graphs: new Set(), boundReported: false, stopped: stopping.signal };
  /** Graphs whose admission could not be read: the reads asked again so far, and the next one's timer. */
  const retries = new Map<string, { asked: number; timer?: unknown }>();
  let draining = false;
  let stopped = false;
  /** The graph `drain` is catching up now, its job included. */
  let current: string | undefined;
  const live = (): boolean => !stopped;
  // A write that finds a graph unsynced waits while this has it queued, in
  // hand, or due for another admission read (`context-graph-write-readiness.ts`).
  // No write waits for a synced graph, so `syncedQueue` doesn't count.
  const unregisterProgress = registerContextGraphCatchupProgress({
    catchingUp: (contextGraphId) => current === contextGraphId
      || queue.includes(contextGraphId) || retries.get(contextGraphId)?.timer !== undefined,
  });

  const enqueue = (contextGraphId: string): void => {
    const lane = isSynced(input, contextGraphId) ? syncedQueue : queue;
    if (stopped || lane.includes(contextGraphId)) return;
    lane.push(contextGraphId);
    void drain();
  };
  const forgetRetry = (contextGraphId: string): void => {
    const retry = retries.get(contextGraphId);
    if (retry?.timer !== undefined) readinessRepeatTimers.clear(retry.timer);
    retries.delete(contextGraphId);
  };
  /** An activation, or a row found at start: a fresh start that counts no earlier reads. */
  const activated = (contextGraphId: string): void => {
    forgetRetry(contextGraphId);
    enqueue(contextGraphId);
  };
  const askAgainLater = (contextGraphId: string, what: 'admission' | 'definition'): void => {
    const retry = retries.get(contextGraphId) ?? { asked: 0 };
    const delayMs = ACTIVATION_ADMISSION_RETRY_DELAYS_MS[retry.asked];
    if (delayMs === undefined) {
      retries.delete(contextGraphId);
      input.log(
        `[catchup] the ${what} of "${contextGraphId}" could not be read after its activation, `
          + `${retry.asked + 1} times; ${isSynced(input, contextGraphId)
            // Subscribing alone changes nothing for a graph that counts as synced.
            ? 'subscribe again with "forceCatchup": true (dkg subscribe <context-graph> --repair) to get it'
            : 'subscribe again to catch it up'}`,
      );
      return;
    }
    retry.asked += 1;
    retry.timer = readinessRepeatTimers.set(() => {
      retry.timer = undefined;
      enqueue(contextGraphId);
    }, delayMs);
    retries.set(contextGraphId, retry);
    input.log(
      `[catchup] the ${what} of "${contextGraphId}" could not be read after its activation; asking again `
        + `in ${Math.round(delayMs / 1000)} s (${retry.asked} of ${ACTIVATION_ADMISSION_RETRY_DELAYS_MS.length})`,
    );
  };
  const drain = async (): Promise<void> => {
    if (draining) return;
    draining = true;
    try {
      const take = () => queue.shift() ?? syncedQueue.shift();
      for (let next = take(); next !== undefined && !stopped; next = take()) {
        const contextGraphId = next;
        current = contextGraphId;
        const outcome = await catchUp(input, contextGraphId, live, definitions).catch((err: unknown): CatchUpOutcome => {
          input.log(
            `[catchup] could not catch up "${contextGraphId}" after its activation: ${err instanceof Error ? err.message : String(err)}`,
          );
          return 'skipped';
        });
        current = undefined;
        if (stopped) break;
        if (outcome === 'unavailable') askAgainLater(contextGraphId, 'admission');
        else if (outcome === 'no-definition-yet') askAgainLater(contextGraphId, 'definition');
        else forgetRetry(contextGraphId);
        if (typeof outcome === 'object') enqueue(outcome.requeue);
      }
    } finally {
      draining = false;
    }
  };
  const onActivated = (data: unknown): void => {
    if (data === null || typeof data !== 'object') return;
    const { contextGraphId } = data as { contextGraphId?: unknown };
    if (typeof contextGraphId === 'string') activated(contextGraphId);
  };

  const stop = () => {
    stopped = true;
    stopping.abort();
    unregisterProgress();
    queue.length = 0;
    syncedQueue.length = 0;
    for (const retry of retries.values()) {
      if (retry.timer !== undefined) readinessRepeatTimers.clear(retry.timer);
    }
    retries.clear();
    agent.eventBus.off(DKGEvent.CONTEXT_GRAPH_SUBSCRIPTION_ACTIVATED, onActivated);
  };
  try {
    agent.eventBus.on(DKGEvent.CONTEXT_GRAPH_SUBSCRIPTION_ACTIVATED, onActivated);
    // Subscriptions the agent restored before this listener existed, the
    // unsynced ones first: the first one queued starts at once.
    const restored = [...agent.getSubscribedContextGraphs()].filter(([, subscription]) => subscription.subscribed === true);
    for (const [contextGraphId, subscription] of restored) if (subscription.synced !== true) activated(contextGraphId);
    const synced = restored.filter(([, subscription]) => subscription.synced === true);
    const first = Math.floor(Math.random() * synced.length);
    for (const [contextGraphId] of [...synced.slice(first), ...synced.slice(0, first)]) activated(contextGraphId);
  } catch (error) {
    stop();
    throw error;
  }
  return stop;
}

/**
 * The id a subscription is caught up under. One saved under its on-chain name
 * hash lives under its verified cleartext id once the agent has adopted that;
 * the hash-keyed row is gone then.
 */
function currentContextGraphId(input: ActivationCatchupInput, contextGraphId: string): string {
  return input.agent.resolveContextGraphIdAlias?.(contextGraphId) ?? contextGraphId;
}

function isSynced(input: ActivationCatchupInput, contextGraphId: string): boolean {
  return input.agent.getSubscribedContextGraphs().get(contextGraphId)?.synced === true;
}

/** Whether a job, or for a synced subscription the lookup of its definition, may start now. */
function wanted(input: ActivationCatchupInput, contextGraphId: string, live: () => boolean, synced: boolean): boolean {
  if (!live() || !daemonState.catchupAcceptingJobs || !daemonState.catchupRunner) return false;
  if (systemContextGraphs.has(contextGraphId)) return false;
  if (!input.agent.isContextGraphSubscriptionCommitted(contextGraphId)) return false;
  const subscription = input.agent.getSubscribedContextGraphs().get(contextGraphId);
  if (subscription?.subscribed !== true || (subscription.synced === true) !== synced) return false;
  const latestJobId = input.catchupTracker.latestByContextGraph.get(contextGraphId);
  const latest = latestJobId === undefined ? undefined : input.catchupTracker.jobs.get(latestJobId);
  return latest?.status !== 'queued' && latest?.status !== 'running';
}

/**
 * Whether this node lacks the definition of a synced graph that the chain can
 * give it: no access policy is stored for a graph registered on chain, under
 * its own name. One local read, and none for a graph that is not registered.
 */
async function lacksRegisteredDefinition(input: ActivationCatchupInput, contextGraphId: string): Promise<boolean> {
  const { agent } = input;
  if (!agent.getSubscribedContextGraphs().get(contextGraphId)?.onChainId) return false;
  if ((agent.describeContextGraphIdentity?.(contextGraphId) ?? null) !== null) return false;
  return await agent.getExplicitAccessPolicy(contextGraphId) === null;
}

/**
 * Look up the definition of a synced graph, for at most
 * `DEFINITION_LOOKUP_TIMEOUT_MS`: neither the admission read nor the fetch may
 * hold up the graphs behind it. Both get a signal, but the fetch may first wait
 * for one the agent began by itself, which has none; so the time ends the
 * wait here as well, and what is still running then changes nothing here.
 */
async function lookUpDefinition(
  input: ActivationCatchupInput,
  contextGraphId: string,
  live: () => boolean,
  stopped: AbortSignal,
): Promise<CatchUpOutcome> {
  const limit = new AbortController();
  const timer = setTimeout(() => limit.abort(), DEFINITION_LOOKUP_TIMEOUT_MS);
  timer.unref?.();
  const signal = AbortSignal.any([stopped, limit.signal]);
  const ended = new Promise<CatchUpOutcome>((resolve) => {
    signal.addEventListener('abort', () => resolve('no-definition-yet'), { once: true });
  });
  try {
    return await Promise.race([ended, fetchDefinition(input, contextGraphId, live, signal)]);
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch the definition of a synced graph, if the admission proves the graph registered and public. */
async function fetchDefinition(
  input: ActivationCatchupInput,
  contextGraphId: string,
  live: () => boolean,
  signal: AbortSignal,
): Promise<CatchUpOutcome> {
  const admission = await readLocalAgentSubscriptionAdmission(input.agent, contextGraphId, signal);
  const adoptedContextGraphId = currentContextGraphId(input, contextGraphId);
  if (adoptedContextGraphId !== contextGraphId) return { requeue: adoptedContextGraphId };
  if (admission === 'unavailable') return 'unavailable';
  if (admission === 'denied' || signal.aborted || !wanted(input, contextGraphId, live, true)) return 'skipped';
  const proof = registeredPublicProof(admission.authority, contextGraphId);
  if (proof === undefined) return 'skipped';
  const outcome = await input.agent.bootstrapRfc64CatalogContextGraphMetadataFromPeersV1(contextGraphId, signal, proof)
    .catch(() => 'not-found' as const);
  if (signal.aborted || outcome === 'not-found' || outcome === 'no-connected-peers') return 'no-definition-yet';
  input.log(`[catchup] "${contextGraphId}" counted as synced without its definition; looked it up (${outcome})`);
  return 'started';
}

async function catchUp(
  input: ActivationCatchupInput,
  queuedContextGraphId: string,
  live: () => boolean,
  definitions: DefinitionLookups,
): Promise<CatchUpOutcome> {
  // A stopping daemon touches no readiness store.
  if (!live() || !daemonState.catchupAcceptingJobs) return 'skipped';
  // The committed activation event will enqueue it later. Do not migrate or
  // read authority from a provisional row that recovery may still roll back.
  if (!input.agent.isContextGraphSubscriptionCommitted(currentContextGraphId(input, queuedContextGraphId))) return 'skipped';
  // A no-op for rows that carry current provenance; a row that was dormant
  // when the startup pass ran is classified here instead.
  await migrateActivatedContextGraphReadiness({
    agent: input.agent, store: input.store, log: input.log,
    contextGraphId: currentContextGraphId(input, queuedContextGraphId),
    isCurrent: () => live() && daemonState.catchupAcceptingJobs,
  });
  const contextGraphId = currentContextGraphId(input, queuedContextGraphId);
  const synced = isSynced(input, contextGraphId);
  if (!wanted(input, contextGraphId, live, synced)) return 'skipped';
  if (synced) {
    let lacksDefinition: boolean;
    try {
      lacksDefinition = await lacksRegisteredDefinition(input, contextGraphId);
    } catch (error) {
      // A store that is busy right after a start says nothing about the graph: look again later.
      input.log(`[catchup] could not tell whether "${contextGraphId}" has its definition: ${error instanceof Error ? error.message : String(error)}`);
      return 'no-definition-yet';
    }
    if (!lacksDefinition) return 'skipped';
    if (!definitions.graphs.has(contextGraphId) && definitions.graphs.size >= DEFINITION_LOOKUPS_PER_START) {
      if (!definitions.boundReported) {
        input.log(`[catchup] ${DEFINITION_LOOKUPS_PER_START} synced graphs had no definition here and were looked up; the next start begins at another graph`);
      }
      definitions.boundReported = true;
      return 'skipped';
    }
    definitions.graphs.add(contextGraphId);
    return lookUpDefinition(input, contextGraphId, live, definitions.stopped);
  }
  const admission = await readLocalAgentSubscriptionAdmission(input.agent, contextGraphId);
  // Adopted under its cleartext id while the admission was read: that id is
  // caught up anew, with an admission of its own.
  const adoptedContextGraphId = currentContextGraphId(input, contextGraphId);
  if (adoptedContextGraphId !== contextGraphId) return { requeue: adoptedContextGraphId };
  if (admission === 'unavailable') return 'unavailable';
  if (admission === 'denied') return 'skipped';
  // No await from here to the mint, as on the subscribe route.
  if (!wanted(input, contextGraphId, live, false)) return 'skipped';
  input.log(`[catchup] catching up "${contextGraphId}": its subscription came back unsynced`);
  const job = {
    agent: input.agent,
    store: input.store,
    catchupTracker: input.catchupTracker,
    contextGraphId,
    includeSharedMemory: true,
    callerAgentAddress: admission.callerAgentAddress,
    admissionAuthority: admission.authority,
  };
  const started = startContextGraphCatchupJob(job);
  // A repeat reads the admission again as the same local agent.
  followContextGraphCatchupJob({ ...job, requestAgentAddress: admission.callerAgentAddress }, started);
  await started.settled;
  return 'started';
}
