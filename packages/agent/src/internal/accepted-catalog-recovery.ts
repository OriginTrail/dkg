// SPDX-License-Identifier: Apache-2.0

import { waitForRfc64ScheduledResponsibilityDelayV1 } from '../rfc64/abort-v1.js';
import { awaitsMembers, beginReplaySchedule, endReplaySchedule } from './refused-replay-peers.js';

const RETRY_DELAYS_MS = Object.freeze([250, 1_000, 4_000]);
/**
 * A join-approved replica can accept its policy before its providers have the
 * roster that names it. Only that replica keeps asking for this long.
 */
const JOINED_RETRY_DELAYS_MS = Object.freeze([...RETRY_DELAYS_MS, 15_000, 30_000, 60_000, 120_000, 240_000]);

export interface AcceptedCatalogRecoveryOptions {
  /** The authority comes from a join: the other members may not have the list that names this node yet. */
  readonly awaitsProviderAuthorization?: boolean;
  readonly retryIncompletePrivate?: boolean;
}

export interface AcceptedCatalogRecoveryPorts {
  schedule(workKey: string, work: (signal: AbortSignal) => Promise<void>): void;
  /** One request to every connected peer: how many answered. `quickRetryLeft`: a failure is tried again soon. */
  request(signal: AbortSignal, round: Readonly<{ key: string; quickRetryLeft: boolean }>): Promise<Readonly<{ requested: number }>>;
  status(): Readonly<{ failed?: boolean; unverified?: boolean }> | null | undefined;
}

interface RecoveryRun {
  options: AcceptedCatalogRecoveryOptions;
  /** Asked for again since its current round began. */
  demanded: boolean;
  wake: (() => void) | null;
}

const runsByAgent = new WeakMap<object, Map<string, RecoveryRun>>();

/**
 * Ask the connected peers for their catalog lists once an authority was
 * accepted, and again on a bounded schedule while something is missing. A
 * demand that arrives while the schedule sleeps gets its round at once, and the
 * schedule's next round still comes when it was due, unless the one before failed.
 */
export function scheduleAcceptedCatalogRecovery(
  agent: object, contextGraphId: string, policyDigest: string,
  options: AcceptedCatalogRecoveryOptions, ports: AcceptedCatalogRecoveryPorts,
): void {
  const workKey = `authority-catalog-recovery\0${contextGraphId}\0${policyDigest}`;
  if (options.awaitsProviderAuthorization) beginReplaySchedule(agent, contextGraphId, policyDigest);
  let runs = runsByAgent.get(agent);
  if (runs === undefined) runsByAgent.set(agent, runs = new Map());
  const running = runs.get(workKey);
  if (running !== undefined) {
    running.options = options;
    running.demanded = true;
    running.wake?.();
    return;
  }
  const active = runs;
  let latest = options;
  const work = async (signal: AbortSignal): Promise<void> => {
    const run: RecoveryRun = { options: latest, demanded: false, wake: null };
    active.set(workKey, run);
    try {
      await runRecovery(agent, contextGraphId, policyDigest, workKey, run, ports, signal);
    } finally {
      active.delete(workKey);
      // Asked for after the last round had already decided to end.
      latest = run.options;
      if (run.demanded && !signal.aborted) ports.schedule(workKey, work);
    }
  };
  ports.schedule(workKey, work);
}

const retryDelayMs = (run: RecoveryRun, attempt: number): number | undefined =>
  (run.options.awaitsProviderAuthorization ? JOINED_RETRY_DELAYS_MS : RETRY_DELAYS_MS)[attempt];

async function runRecovery(
  agent: object, contextGraphId: string, policyDigest: string, key: string,
  run: RecoveryRun, ports: AcceptedCatalogRecoveryPorts, signal: AbortSignal,
): Promise<void> {
  let attempt = 0;
  /** When the schedule's next round is due. A demand before that gets a round of its own and doesn't move it. */
  let nextRoundAtMs: number | undefined;
  const useUpTry = (): void => {
    attempt += 1;
    nextRoundAtMs = undefined;
  };
  for (;;) {
    run.demanded = false;
    let failure: { readonly error: unknown } | undefined;
    let complete = false;
    try {
      const { requested } = await ports.request(signal, { key, quickRetryLeft: retryDelayMs(run, attempt) !== undefined });
      complete = isComplete(agent, contextGraphId, policyDigest, run.options, ports, requested);
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? error;
      failure = { error };
    }
    // A failed round uses up a try also when a demand follows it. Otherwise frequent demands would keep
    // `quickRetryLeft` true for ever, and a first step that fails would keep the peers from being asked.
    if (run.demanded) {
      if (failure !== undefined) useUpTry();
      continue;
    }
    if (complete) return;
    const delayMs = retryDelayMs(run, attempt);
    if (delayMs === undefined) {
      endReplaySchedule(agent, contextGraphId, policyDigest);
      if (failure !== undefined) throw failure.error;
      return;
    }
    nextRoundAtMs ??= Date.now() + delayMs;
    if (await sleepUnlessWoken(run, Math.max(0, nextRoundAtMs - Date.now()), signal) || failure !== undefined) useUpTry();
  }
}

/**
 * A private join may accept its owner-signed policy before both peers have
 * the current member roster. A peer may answer replay while the subsequent
 * native fetch is still denied. The replay runtime's settled parity, not an
 * answered request alone, is the evidence that the promised catalog rows were
 * applied, so that replica keeps this bounded demand alive until the parity is
 * clean and no connected member refuses it: that member's list may be missing.
 *
 * A private graph can finish receiving every row while its replay drain times
 * out or an authorized peer is temporarily unavailable. Its first
 * accepted-authority pass must not leave that unverified witness standing
 * until another authority revision happens: it retries only this observed
 * incomplete state, under the short budget. Ordinary public and already-clean
 * graphs still do one pass; the longer budget remains join-only.
 */
function isComplete(
  agent: object, contextGraphId: string, policyDigest: string,
  options: AcceptedCatalogRecoveryOptions, ports: AcceptedCatalogRecoveryPorts, requested: number,
): boolean {
  if (!options.awaitsProviderAuthorization && !options.retryIncompletePrivate) return true;
  const status = ports.status();
  if (status?.failed === true || status?.unverified === true) return false;
  return !options.awaitsProviderAuthorization
    || !awaitsMembers(agent, contextGraphId, policyDigest, requested > 0);
}

/** Whether the whole delay passed; a new demand ends it early. */
async function sleepUnlessWoken(run: RecoveryRun, delayMs: number, signal: AbortSignal): Promise<boolean> {
  const nap = new AbortController();
  run.wake = () => nap.abort();
  try {
    await waitForRfc64ScheduledResponsibilityDelayV1(AbortSignal.any([signal, nap.signal]), delayMs);
    return true;
  } catch (error) {
    if (signal.aborted || !nap.signal.aborted) throw error;
    return false;
  } finally {
    run.wake = null;
  }
}
