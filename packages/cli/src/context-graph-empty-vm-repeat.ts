// SPDX-License-Identifier: Apache-2.0

// Repeats the empty-VM proof of a registered private Context Graph while an
// approved member stays unsynced.
//
// For such a graph nothing else can set `synced`: peer evidence counts only by
// its content on a private plane, and the durable plane is skipped when the
// catalog owns it. The proof ran at three points, once each: inside the subscribe
// request, when the catch-up job completed, and when the join's metadata was
// confirmed. A curator's metadata that came a few seconds late, an authority
// index one tick behind, or a slow endpoint could leave a member unsynced until
// it subscribed again, although its join was approved.
//
// So a settlement that ends unproven, for a reason a later attempt can change,
// arms one sequence for its graph and caller. Each repeat is an ordinary
// settlement: the same proof, needing every condition, committing under the same
// readiness lock. The sequence ends when the graph is synced or no longer
// subscribed, when an attempt answers finally, when the node stops, or at its
// bound. A later subscribe, join metadata or catch-up job then starts a new one.
//
// An accepted authority for the graph runs the next attempt early, once per
// attempt. It does not start an ended sequence: that wake-up comes with every
// authority refresh of an approved graph, so the repeat would have no bound.
//
// A write that waits for the graph (`daemon/context-graph-write-readiness.ts`)
// asks for an attempt too, four times a second. It gets one extra attempt per
// armed repeat, and not within `PRIVATE_EMPTY_VM_HURRY_GAP_MS` of the graph's
// last attempt, whoever made that. The extra attempt takes no place in the
// schedule: when it proves nothing, the repeat is armed again for the time it
// had left, or that gap if it is longer; so too when it fails. Writes can at most
// double the attempts of a sequence. A final answer ends it, as in any attempt.

import { BoundedRepeatLifecycle, createUnrefRepeatTimers } from './bounded-repeat-lifecycle.js';
import { settlementsFor } from './context-graph-settlement-coordinator.js';
import type { ContextGraphCatchupProgressSource } from './daemon/context-graph-catchup-progress.js';
import type { DKGAgent } from '@origintrail-official/dkg-agent';

/** The wait before each repeat, in order: its length bounds how many a sequence makes. */
export const PRIVATE_EMPTY_VM_REPEAT_DELAYS_MS: readonly number[] = Object.freeze([
  15_000, 30_000, 60_000, 120_000, 300_000, 300_000, 300_000, 300_000, 300_000,
]);
/** No repeat starts later than this after the sequence was armed. */
export const PRIVATE_EMPTY_VM_REPEAT_WINDOW_MS = 30 * 60_000;
/**
 * How long after an attempt a waiting write may start the next one: what an
 * attempt misses, such as the curator's metadata, takes a moment to arrive, and
 * each attempt reads the chain.
 */
export const PRIVATE_EMPTY_VM_HURRY_GAP_MS = 2_000;

/** Test seam: the timers repeats are armed with. They never hold the process open. */
export const privateEmptyVmRepeatTimers = createUnrefRepeatTimers();

export type PrivateEmptyVmRepeatOutcome =
  | { readonly proven: true }
  | { readonly proven: false; readonly retry: 'soon' | 'later' | 'never' };

type RepeatAttempt = () => Promise<PrivateEmptyVmRepeatOutcome>;

/** Each agent's sequences, one per graph and caller: an answer is the caller's it was read for. */
const sequencesByAgent = new WeakMap<DKGAgent, Map<string, PrivateEmptyVmRepeatSequence>>();

/**
 * Arm a sequence after a settlement that ended unproven. One already armed for
 * this graph and caller keeps its schedule, so a stream of settlements cannot
 * extend its bound.
 */
export function armPrivateEmptyVmRepeat(input: {
  agent: DKGAgent;
  contextGraphId: string;
  callerAgentAddress: string;
  attempt: RepeatAttempt;
}): void {
  const { agent, contextGraphId, attempt } = input;
  let sequences = sequencesByAgent.get(agent);
  if (sequences === undefined) {
    sequences = new Map();
    sequencesByAgent.set(agent, sequences);
  }
  const key = `${input.callerAgentAddress.toLowerCase()} ${contextGraphId}`;
  if (sequences.has(key) || agent.node?.stopSignal?.aborted === true) return;
  const sequence = new PrivateEmptyVmRepeatSequence(agent, contextGraphId, attempt, () => sequences.delete(key));
  sequences.set(key, sequence);
  sequence.start();
}

/** The graph's authority was accepted: what the armed repeats waited for may be there now. */
export function expeditePrivateEmptyVmRepeat(agent: DKGAgent, contextGraphId: string): void {
  for (const sequence of sequencesByAgent.get(agent)?.values() ?? []) {
    if (sequence.contextGraphId === contextGraphId) sequence.expedite();
  }
}

/**
 * The proof as catch-up progress (`daemon/context-graph-catchup-progress.ts`):
 * a graph is being caught up while an attempt runs or a repeat is armed, and a
 * write that waits for it may start the armed repeat's extra attempt.
 */
export function privateEmptyVmRepeatProgress(agent: DKGAgent): ContextGraphCatchupProgressSource {
  const sequencesOf = (contextGraphId: string) => [...sequencesByAgent.get(agent)?.values() ?? []]
    .filter((sequence) => sequence.contextGraphId === contextGraphId);
  return {
    catchingUp: (contextGraphId) => settlementsFor(agent).running(contextGraphId) || sequencesOf(contextGraphId).length > 0,
    hurry: (contextGraphId) => { for (const sequence of sequencesOf(contextGraphId)) sequence.hurry(); },
  };
}

class PrivateEmptyVmRepeatSequence {
  readonly contextGraphId: string;
  readonly #agent: DKGAgent;
  readonly #onEnd: () => void;
  readonly #stopSignal: AbortSignal | undefined;
  readonly #onStop = (): void => this.#end();
  readonly #attempt: RepeatAttempt;
  readonly #schedule: BoundedRepeatLifecycle;
  /** The armed repeat was already started early once: the next one keeps its delay. */
  #expedited = false;
  /** A waiting write already had the armed repeat's extra attempt. */
  #hurried = false;
  /** The extra attempt runs, and the authority was accepted meanwhile: the repeat is then due at once. */
  #extraRuns = false;
  #expediteAfterExtra = false;

  constructor(agent: DKGAgent, contextGraphId: string, attempt: RepeatAttempt, onEnd: () => void) {
    this.#agent = agent;
    this.contextGraphId = contextGraphId;
    this.#attempt = attempt;
    this.#onEnd = onEnd;
    this.#stopSignal = agent.node?.stopSignal;
    this.#schedule = new BoundedRepeatLifecycle(PRIVATE_EMPTY_VM_REPEAT_DELAYS_MS, privateEmptyVmRepeatTimers, () => {
      this.#stopSignal?.removeEventListener('abort', this.#onStop);
      this.#onEnd();
    }, PRIVATE_EMPTY_VM_REPEAT_WINDOW_MS);
  }

  start(): void {
    this.#stopSignal?.addEventListener('abort', this.#onStop, { once: true });
    this.#armNext();
  }

  expedite(): void {
    this.#expediteAfterExtra = this.#extraRuns;
    if (this.#expedited || !this.#schedule.takeArmed()) return;
    this.#expedited = true;
    void this.#repeat();
  }

  /** A write waits for the graph: one extra attempt now, beside the schedule. */
  hurry(): void {
    if (this.#hurried || !settlementsFor(this.#agent).quietFor(this.contextGraphId, PRIVATE_EMPTY_VM_HURRY_GAP_MS)
      || !this.#schedule.takeArmed()) return;
    this.#hurried = true;
    this.#extraRuns = true;
    void this.#repeat(true);
  }

  /** The extra attempt proved nothing, or failed: the repeat it was made beside is armed again. */
  #resumeAfterExtra(): void {
    this.#extraRuns = false;
    this.#schedule.rearm(this.#onDue, PRIVATE_EMPTY_VM_HURRY_GAP_MS);
    if (this.#expediteAfterExtra) this.expedite();
  }

  readonly #onDue = (): void => {
    this.#expedited = false;
    void this.#repeat();
  };

  #armNext(): void {
    this.#hurried = false;
    if (!this.#schedule.arm(this.#onDue)) {
      console.info(`[private-empty-vm] "${this.contextGraphId}" is still not proven after ${this.#schedule.attempts} repeated `
        + 'attempt(s); subscribe again to start over');
      this.#end();
    }
  }

  #wanted(): boolean {
    const subscription = this.#agent.getSubscribedContextGraphs().get(this.contextGraphId);
    return subscription?.subscribed === true && subscription.synced !== true;
  }

  /** One attempt: the armed repeat's own, or an `extra` one that leaves that repeat its time. */
  async #repeat(extra = false): Promise<void> {
    if (this.#schedule.ended) return;
    try {
      if (!this.#wanted()) {
        this.#end();
        return;
      }
      if (!extra) this.#schedule.beginAttempt();
      const outcome = await this.#attempt();
      if (this.#schedule.ended) return;
      if (outcome.proven || outcome.retry === 'never' || !this.#wanted()) {
        this.#end();
        return;
      }
      if (extra) this.#resumeAfterExtra();
      else this.#armNext();
    } catch (err) {
      console.warn(
        `[private-empty-vm] repeat for "${this.contextGraphId}" failed: ${err instanceof Error ? err.message : String(err)}`,
      );
      // A write asked for the extra attempt: its failure must not cost the graph its repeats.
      if (extra && !this.#schedule.ended) this.#resumeAfterExtra();
      else this.#end();
    }
  }

  #end(): void { this.#schedule.cancel(); }
}
