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
 * this node's agents. A request that no curator decided on is sent again, also
 * one the user sent, because the curator's node approves a listed agent. It
 * stops at a decision on a listed agent, and at a request the user made for an
 * agent that is not listed, whatever came of it. One the node made for such an
 * agent by itself, when that agent was listed, no longer counts.
 */

import type {
  AutomaticJoinRequestDropped, IsNextJoinRequest, RequesterJoinRequestSummary,
} from './requester-join-state-record.js';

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
/**
 * The delay after those while only somebody else can change the outcome: the
 * chain lists no agent of this node (each attempt reads it), or the curator's
 * node has the request and does not approve it.
 */
export const LISTED_MEMBER_JOIN_SLOW_DELAY_MS = 3_600_000;
/**
 * The least time a request gets before the next one, also when the graph is
 * subscribed again or the node restarts, and also when the user sent it. A new
 * request replaces it, and an approval still on its way for the old one no
 * longer counts. The curator is notified of each.
 */
export const LISTED_MEMBER_JOIN_DECISION_WAIT_MS = 60_000;
/** Graphs worked on at the same time: a restart restores all subscriptions at once. */
export const LISTED_MEMBER_JOIN_MAX_CONCURRENT = 2;

/** What the chain says about this node and one graph. */
export type ListedMemberResolution =
  /** A private graph under its first owner, and these local agents with a key are on its list. */
  | { readonly kind: 'listed'; readonly agents: readonly [string, ...string[]] }
  /** Nothing to do yet; this can change. `unlisted`: the chain was read and names no agent of this node. */
  | { readonly kind: 'not-yet'; readonly reason: string; readonly unlisted?: true }
  /** This never applies to the graph; `notice` is set when its user has to act. */
  | { readonly kind: 'not-applicable'; readonly notice?: string };

/** What came of one join request. */
export type ListedMemberJoinResult =
  /** The curator's node has it, or gets it as soon as it can be reached. */
  | { readonly kind: 'sent' }
  | AutomaticJoinRequestDropped
  | { readonly kind: 'failed'; readonly reason: string };

export interface ListedMemberJoinDeps {
  /** Whether the graph is still subscribed and has no metadata yet. In memory: most subscriptions end here. */
  isWaiting(contextGraphId: string): boolean;
  resolveListing(contextGraphId: string, signal: AbortSignal): Promise<ListedMemberResolution>;
  /** Whether the store holds metadata that already confirms the graph here. */
  hasConfirmedMetadata(contextGraphId: string, signal: AbortSignal): Promise<boolean>;
  /** This node's join requests for the graph, also those of agents that are not listed. */
  joinRequests(contextGraphId: string): Promise<readonly RequesterJoinRequestSummary[]>;
  /** Go on with a request the curator approved while the graph's metadata is missing. */
  resumeApproval(contextGraphId: string, agentAddress: string): Promise<void>;
  /** Peers that may be the curator's, each once, the likeliest first. Only a suggestion: each has to prove it. */
  curatorPeerCandidates(contextGraphId: string, attempt: number, signal: AbortSignal): AsyncIterable<string>;
  /** Whether the peer proved that it is a node of the curator's wallet. */
  provesCuratorNode(peerId: string, contextGraphId: string, signal: AbortSignal): Promise<boolean>;
  /** Send the signed join request, unless `isNext` says no at the moment it is recorded. */
  join(
    contextGraphId: string, agentAddress: string, curatorPeerId: string, isNext: IsNextJoinRequest,
  ): Promise<ListedMemberJoinResult>;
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
  | {
    readonly done: false;
    /** Tell the user, who expects the graph to work: the chain lists this node's agent. */
    readonly tell: boolean;
    readonly reason: string;
    /** Only somebody else can change this, see {@link LISTED_MEMBER_JOIN_SLOW_DELAY_MS}. */
    readonly slow?: boolean;
    /** A request has just gone to the curator's node, see {@link LISTED_MEMBER_JOIN_DECISION_WAIT_MS}. */
    readonly sent?: boolean;
  }
  /** Too early for an attempt: the same one comes again after this time. */
  | { readonly done: false; readonly tell: false; readonly reason: string; readonly againInMs: number };

const DONE: Outcome = Object.freeze({ done: true });

/** What this node's own requests leave to do for a graph that lists some of its agents. */
type NextStep =
  /** `again`: it repeats a request that no curator decided on. */
  | { readonly kind: 'ask'; readonly agentAddress: string; readonly again: boolean }
  /** That request has not had its time yet. */
  | { readonly kind: 'wait'; readonly forMs: number }
  | { readonly kind: 'resume'; readonly agentAddress: string }
  /** Another request needs the user. */
  | { readonly kind: 'stop'; readonly notice: string };

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What is left of the time a request gets for a decision. */
function decisionTimeLeft(sentAt: number | undefined): number {
  const elapsed = sentAt === undefined ? Infinity : Date.now() - sentAt;
  // A time that is still to come says nothing: the clock was set back. It must not hold the graph up until then.
  return elapsed < 0 ? 0 : Math.max(0, LISTED_MEMBER_JOIN_DECISION_WAIT_MS - elapsed);
}

/** The one rule for it: it chooses the request to send, and is asked again when that one is recorded. */
function nextStep(
  contextGraphId: string,
  listed: readonly [string, ...string[]],
  requests: readonly RequesterJoinRequestSummary[],
): NextStep {
  const place = new Map(listed.map((address, index) => [address.toLowerCase(), index]));
  const placeOf = ({ agentAddress }: RequesterJoinRequestSummary) => place.get(agentAddress.toLowerCase()) ?? -1;
  // An agent earlier on the list comes first: the user picked it for this graph.
  const ofListed = requests.filter((request) => placeOf(request) !== -1).sort((a, b) => placeOf(a) - placeOf(b));
  const approved = ofListed.find(({ status }) => status === 'approved');
  if (approved !== undefined) return { kind: 'resume', agentAddress: approved.agentAddress };
  const byHand = 'use "dkg context-graph request-join" with the peer id of the curator\'s node';
  const other = requests.find((request) => placeOf(request) === -1 && request.automatic !== true);
  if (other !== undefined) {
    return {
      kind: 'stop',
      notice: `Agent ${other.agentAddress} ${other.status === 'approved' ? 'was approved for' : 'asked to join'} private `
        + `context graph "${contextGraphId}", but its member list names agent ${listed[0]}. To join with that agent, ${byHand}`,
    };
  }
  // The user's own request before the node's: the agent they picked is not remembered across a restart, a request is.
  const open = ofListed.filter(({ status }) => status === 'pending');
  const pending = open.find(({ automatic }) => automatic !== true) ?? open[0];
  if (pending !== undefined) {
    const forMs = decisionTimeLeft(pending.sentAt);
    return forMs > 0 ? { kind: 'wait', forMs } : { kind: 'ask', agentAddress: pending.agentAddress, again: true };
  }
  const rejected = ofListed[0];
  if (rejected === undefined) return { kind: 'ask', agentAddress: listed[0], again: false };
  return {
    kind: 'stop',
    notice: `The curator of private context graph "${contextGraphId}" rejected the join request of agent `
      + `${rejected.agentAddress}, which is on its member list. To ask again, ${byHand}`,
  };
}

/** The time from an attempt to the next one. */
function delayAfter(attempt: number, { slow, sent }: { readonly slow?: boolean; readonly sent?: boolean }): number {
  const delays = LISTED_MEMBER_JOIN_RETRY_DELAYS_MS;
  const delayMs = delays[attempt] ?? (slow === true ? LISTED_MEMBER_JOIN_SLOW_DELAY_MS : delays[delays.length - 1]!);
  return sent === true ? Math.max(delayMs, LISTED_MEMBER_JOIN_DECISION_WAIT_MS) : delayMs;
}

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
    this.#schedule(contextGraphId, { attempt: 0, told: previous?.told ?? false }, LISTED_MEMBER_JOIN_START_DELAY_MS);
  }

  #schedule(contextGraphId: string, next: Pick<Entry, 'attempt' | 'told'>, delayMs: number): void {
    const timer = setTimeout(() => {
      entry.busy = true;
      this.#queue.push(contextGraphId);
      this.#pump();
    }, delayMs);
    timer.unref?.();
    const entry: Entry = { ...next, timer, busy: false };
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
        .catch((error: unknown): Outcome => ({ done: false, tell: false, reason: reasonOf(error) }))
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
    const early = 'againInMs' in outcome;
    const delayMs = early ? outcome.againInMs : delayAfter(entry.attempt, outcome);
    const message = `Context graph "${contextGraphId}": its listed member has not joined yet, ${outcome.reason}. `
      + `Next attempt in ${Math.round(delayMs / 1000)} s`;
    // Once is enough: the attempts go on for as long as the subscription does.
    if (outcome.tell && !entry.told) this.#deps.log.info(message);
    else this.#deps.log.debug(message);
    this.#schedule(
      contextGraphId, { attempt: early ? entry.attempt : entry.attempt + 1, told: entry.told || outcome.tell }, delayMs,
    );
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
    if (listing.kind === 'not-yet') {
      return { done: false, tell: false, reason: listing.reason, slow: listing.unlisted === true };
    }
    if (await deps.hasConfirmedMetadata(contextGraphId, signal)) return DONE;
    try {
      return await this.#joinListed(contextGraphId, attempt, listing.agents);
    } catch (error: unknown) {
      signal.throwIfAborted();
      return { done: false, tell: true, reason: reasonOf(error) };
    }
  }

  async #joinListed(contextGraphId: string, attempt: number, listed: readonly [string, ...string[]]): Promise<Outcome> {
    const deps = this.#deps;
    const signal = this.#signal;
    const next = nextStep(contextGraphId, listed, await deps.joinRequests(contextGraphId));
    if (next.kind === 'stop') {
      deps.log.info(next.notice);
      return DONE;
    }
    if (next.kind === 'resume') {
      await deps.resumeApproval(contextGraphId, next.agentAddress);
      return DONE;
    }
    if (next.kind === 'wait') {
      return { done: false, tell: false, reason: 'its join request has just been sent', againInMs: next.forMs };
    }
    const { agentAddress, again } = next;
    const isNext: IsNextJoinRequest = (requests) => {
      const now = nextStep(contextGraphId, listed, requests);
      return now.kind === 'ask' && now.agentAddress === agentAddress;
    };

    let asked = 0;
    for await (const peerId of deps.curatorPeerCandidates(contextGraphId, attempt, signal)) {
      signal.throwIfAborted();
      asked += 1;
      if (!await deps.provesCuratorNode(peerId, contextGraphId, signal)) continue;
      signal.throwIfAborted();
      // The search took a while: the user may have unsubscribed, or joined by hand (`isNext`).
      if (!deps.isWaiting(contextGraphId)) return DONE;
      const joined = await deps.join(contextGraphId, agentAddress, peerId, isNext);
      if (joined.kind !== 'sent') {
        // Unsubscribed just before it was sent.
        if (!deps.isWaiting(contextGraphId)) return DONE;
        if (joined.kind === 'failed') {
          return { done: false, tell: true, reason: `the curator's node did not take its request (${joined.reason})` };
        }
        // Nothing failed, and the next attempt goes by what happened.
        const reason = joined.kind === 'decided'
          ? `the curator ${joined.status} the request before this one`
          : 'this node\'s join requests for it changed meanwhile';
        return { done: false, tell: false, reason };
      }
      if (!again) {
        deps.log.info(
          `Agent ${agentAddress} is on the member list of private context graph "${contextGraphId}"; `
          + `sent its join request to the curator's node ${peerId.slice(-8)}`,
        );
      }
      return {
        done: false,
        // The first request is usually approved within seconds.
        tell: again,
        slow: true,
        sent: true,
        reason: 'the curator\'s node has its join request and has not approved it',
      };
    }
    return {
      done: false,
      tell: true,
      reason: again
        ? `its join request waits for the curator, and no node of the curator answered (${asked} asked)`
        : `no node of the curator answered (${asked} asked). If the curator's node runs an earlier version, or does `
          + 'not hold the key of the wallet in the graph\'s id, join with "dkg context-graph request-join" and that node\'s peer id',
    };
  }
}
