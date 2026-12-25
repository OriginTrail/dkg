// SPDX-License-Identifier: Apache-2.0

/**
 * Join for members a curator added by wallet address (#2862).
 *
 * The chain lists such a member, so its node may subscribe to the private
 * graph. The graph's metadata, and with it Shared Working Memory in both
 * directions, comes only with an approved join: the curator's node learns the
 * member's encryption key from the request, and answers with the metadata. A
 * member that only subscribed therefore received nothing until somebody gave
 * it the curator's peer id by hand.
 *
 * For each subscribed graph of that kind this looks for a node of the
 * curator's wallet, and has it prove the wallet (`curator-node-proof.ts`).
 * Then it sends the ordinary signed join request, which a curator approves at
 * once for an agent that is on its list. Everything after that is the
 * existing join path.
 *
 * It starts only from a subscription: being added to a list alone changes
 * nothing on the member's node. It asks nobody unless the chain lists one of
 * this node's agents, and it stops at a join request that already exists,
 * whoever sent it and whatever came of it.
 */

/**
 * How long a new subscription settles before the first attempt. A public
 * graph usually has its metadata by then, so a restart that restores many
 * subscriptions ends most of them without a chain read.
 */
export const LISTED_MEMBER_JOIN_START_DELAY_MS = 3_000;
/** Delay before each next attempt, then the last one again. */
export const LISTED_MEMBER_JOIN_RETRY_DELAYS_MS: readonly number[] = Object.freeze([
  5_000, 15_000, 30_000, 60_000, 120_000, 300_000, 600_000,
]);
/** Graphs worked on at the same time: a restart restores all subscriptions at once. */
export const LISTED_MEMBER_JOIN_MAX_CONCURRENT = 2;

/** What the chain says about this node and one graph. */
export type ListedMemberResolution =
  /** A private graph under its first owner, and these local agents with a key are on its list. */
  | { readonly kind: 'listed'; readonly agents: readonly [string, ...string[]] }
  /** Nothing to do yet; this can change (not registered, not on the list, chain not readable). */
  | { readonly kind: 'not-yet'; readonly reason: string }
  /** This never applies to the graph; `notice` is set when its user has to act. */
  | { readonly kind: 'not-applicable'; readonly notice?: string };

export interface ListedMemberJoinDeps {
  /** Whether the graph is still subscribed and has no metadata yet. In memory: most subscriptions end here. */
  isWaiting(contextGraphId: string): boolean;
  resolveListing(contextGraphId: string, signal: AbortSignal): Promise<ListedMemberResolution>;
  /** Whether the store holds metadata that already confirms the graph here. */
  hasConfirmedMetadata(contextGraphId: string, signal: AbortSignal): Promise<boolean>;
  /** Whether this node holds a join request of the agent for the graph, in any state. */
  hasJoinRequest(contextGraphId: string, agentAddress: string): Promise<boolean>;
  /** Peers that may be the curator's, the likeliest first. Only a suggestion: each has to prove it. */
  curatorPeerCandidates(contextGraphId: string, attempt: number, signal: AbortSignal): AsyncIterable<string>;
  /** Whether the peer proved that it is a node of the curator's wallet. */
  provesCuratorNode(peerId: string, contextGraphId: string, signal: AbortSignal): Promise<boolean>;
  /** Send the signed join request; the reason when the curator's node did not take it. */
  join(contextGraphId: string, agentAddress: string, curatorPeerId: string): Promise<{ readonly accepted: true } | { readonly accepted: false; readonly reason: string }>;
  readonly log: { info(message: string): void; debug(message: string): void };
}

interface Entry {
  readonly attempt: number;
  /** Whether the user was told that this listed member is not joined yet. */
  readonly told: boolean;
  readonly timer: ReturnType<typeof setTimeout>;
  /** Waiting for a slot, or being worked on. */
  busy: boolean;
}

type Outcome =
  | { readonly done: true }
  /** `listed`: the chain lists this node's agent, so its user expects the graph to work. */
  | { readonly done: false; readonly listed: boolean; readonly reason: string };

const DONE: Outcome = Object.freeze({ done: true });

export class ListedMemberJoiner {
  readonly #deps: ListedMemberJoinDeps;
  readonly #signal: AbortSignal;
  readonly #entries = new Map<string, Entry>();
  readonly #queue: string[] = [];
  #running = 0;

  /** `signal` ends every attempt and retry; it is the node's lifetime. */
  constructor(deps: ListedMemberJoinDeps, signal: AbortSignal) {
    this.#deps = deps;
    this.#signal = signal;
    signal.addEventListener('abort', () => {
      for (const entry of this.#entries.values()) clearTimeout(entry.timer);
      this.#entries.clear();
      this.#queue.length = 0;
    }, { once: true });
  }

  /** The graph was subscribed (again): look at it soon, and start the delays over. */
  request(contextGraphId: string): void {
    if (this.#signal.aborted) return;
    const previous = this.#entries.get(contextGraphId);
    if (previous?.busy === true || previous?.attempt === 0) return;
    clearTimeout(previous?.timer);
    this.#schedule(contextGraphId, 0, false, LISTED_MEMBER_JOIN_START_DELAY_MS);
  }

  #schedule(contextGraphId: string, attempt: number, told: boolean, delayMs: number): void {
    const timer = setTimeout(() => {
      entry.busy = true;
      this.#queue.push(contextGraphId);
      this.#pump();
    }, delayMs);
    timer.unref?.();
    const entry: Entry = { attempt, told, timer, busy: false };
    this.#entries.set(contextGraphId, entry);
  }

  #pump(): void {
    while (this.#running < LISTED_MEMBER_JOIN_MAX_CONCURRENT) {
      const contextGraphId = this.#queue.shift();
      if (contextGraphId === undefined) return;
      const entry = this.#entries.get(contextGraphId);
      if (entry === undefined) continue;
      this.#running += 1;
      void this.#attempt(contextGraphId, entry.attempt)
        .catch((error: unknown): Outcome => ({
          done: false,
          listed: false,
          reason: error instanceof Error ? error.message : String(error),
        }))
        .then((outcome) => this.#settle(contextGraphId, entry, outcome))
        .finally(() => {
          this.#running -= 1;
          this.#pump();
        });
    }
  }

  #settle(contextGraphId: string, entry: Entry, outcome: Outcome): void {
    if (this.#signal.aborted || this.#entries.get(contextGraphId) !== entry) return;
    if (outcome.done) {
      this.#entries.delete(contextGraphId);
      return;
    }
    const delays = LISTED_MEMBER_JOIN_RETRY_DELAYS_MS;
    const delayMs = delays[Math.min(entry.attempt, delays.length - 1)] ?? 0;
    const message = `Context graph "${contextGraphId}": its listed member has not joined yet, ${outcome.reason}. `
      + `Next attempt in ${Math.round(delayMs / 1000)} s`;
    // Once is enough: the attempts go on for as long as the subscription does.
    if (outcome.listed && !entry.told) this.#deps.log.info(message);
    else this.#deps.log.debug(message);
    this.#schedule(contextGraphId, entry.attempt + 1, entry.told || outcome.listed, delayMs);
  }

  async #attempt(contextGraphId: string, attempt: number): Promise<Outcome> {
    const deps = this.#deps;
    const signal = this.#signal;
    if (!deps.isWaiting(contextGraphId)) return DONE;
    const listing = await deps.resolveListing(contextGraphId, signal);
    if (listing.kind === 'not-applicable') {
      if (listing.notice !== undefined) deps.log.info(listing.notice);
      return DONE;
    }
    if (listing.kind === 'not-yet') return { done: false, listed: false, reason: listing.reason };
    if (await deps.hasConfirmedMetadata(contextGraphId, signal)) return DONE;
    if (await this.#anyJoinRequest(contextGraphId, listing.agents)) return DONE;

    const asked = new Set<string>();
    for await (const peerId of deps.curatorPeerCandidates(contextGraphId, attempt, signal)) {
      signal.throwIfAborted();
      if (asked.has(peerId)) continue;
      asked.add(peerId);
      if (!await deps.provesCuratorNode(peerId, contextGraphId, signal)) continue;
      // The search took a while: the user may have unsubscribed or joined by hand.
      if (!deps.isWaiting(contextGraphId)) return DONE;
      if (await this.#anyJoinRequest(contextGraphId, listing.agents)) return DONE;
      signal.throwIfAborted();
      const agentAddress = listing.agents[0];
      const joined = await deps.join(contextGraphId, agentAddress, peerId);
      if (!joined.accepted) {
        return { done: false, listed: true, reason: `the curator's node did not take its request (${joined.reason})` };
      }
      deps.log.info(
        `Agent ${agentAddress} is on the member list of private context graph "${contextGraphId}"; `
        + `sent its join request to the curator's node ${peerId.slice(-8)}`,
      );
      return DONE;
    }
    return {
      done: false,
      listed: true,
      reason: `no node of the curator answered (${asked.size} asked). If the curator's node runs an earlier version, `
        + 'join with "dkg context-graph request-join" and that node\'s peer id',
    };
  }

  async #anyJoinRequest(contextGraphId: string, agents: readonly string[]): Promise<boolean> {
    for (const agentAddress of agents) {
      if (await this.#deps.hasJoinRequest(contextGraphId, agentAddress)) return true;
    }
    return false;
  }
}
