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
 * stops at a decision on a listed agent.
 *
 * The agent the user asked for by hand comes before one the node chose
 * (`joinRequestOfUser`), also once the node's was approved: the node goes on
 * with a listed one, and while the list does not name it, asks for nobody else
 * and looks again, because the curator may still add it. One whose key this node
 * does not hold is left to the user. If the curator rejected it, the node still
 * goes on with an approval it has, but asks for nobody else. A request the node
 * made by itself for an agent that has left the list no longer counts.
 */

import {
  joinRequestOfUser, type AutomaticJoinRequest, type AutomaticJoinRequestDropped, type IsNextJoinRequest,
} from './requester-join-policy.js';
import type { RequesterJoinRequestStatus, RequesterJoinRequestSummary } from './requester-join-state-record.js';
import { SubscriptionRetryExecutor } from './subscription-retry-executor.js';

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
 * chain lists no agent of this node, or not the one the user asked for (each
 * attempt reads it), or the curator's node has the request and does not approve
 * it.
 */
export const LISTED_MEMBER_JOIN_SLOW_DELAY_MS = 3_600_000;
/**
 * The least time a request gets before it is sent again, also when the graph is
 * subscribed again or the node restarts, and also when the user sent it. The
 * curator is told of it each time. It stays the same request, so a decision on
 * its way counts whichever time it was sent.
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
  /** Whether this node can sign for one of its agents. For one that signs elsewhere the user sends the request. */
  holdsKeyOf(agentAddress: string): boolean;
  /**
   * Go on with a request the curator approved while the graph's metadata is
   * missing. Resolves false, and changes nothing, when `isNext` says no at the
   * moment the graph is given to that agent.
   */
  resumeApproval(contextGraphId: string, agentAddress: string, isNext: IsNextJoinRequest): Promise<boolean>;
  /** Peers that may be the curator's, each once, the likeliest first. Only a suggestion: each has to prove it. */
  curatorPeerCandidates(contextGraphId: string, attempt: number, signal: AbortSignal): AsyncIterable<string>;
  /** Whether the peer proved that it is a node of the curator's wallet. */
  provesCuratorNode(peerId: string, contextGraphId: string, signal: AbortSignal): Promise<boolean>;
  /** Send the signed join request, unless one of the two questions of `automatic` gets a no on the way. */
  join(
    contextGraphId: string, agentAddress: string, curatorPeerId: string, automatic: AutomaticJoinRequest,
  ): Promise<ListedMemberJoinResult>;
  readonly log: { info(message: string): void; debug(message: string): void };
}

/** What is kept of a graph between its attempts. */
interface WaitingGraph {
  attempt: number;
  /** Whether the user was told that this listed member is not joined yet. */
  told: boolean;
  /** The agent that the user asked for and was told is not on the list. */
  toldUnlisted?: string;
}

/** What an attempt leaves to do. Each kind has its own time until the next one, see {@link nextAttempt}. */
type Outcome =
  | { readonly kind: 'done' }
  | (Unfinished & (
    /** Too early for an attempt: the same one comes again after this time. */
    | { readonly kind: 'wait'; readonly forMs: number }
    /** The next one may do better. */
    | { readonly kind: 'retry' }
    /** The chain does not list the agent that may join, which only the curator can change. */
    | { readonly kind: 'unlisted' }
    /** A request has just gone to the curator's node, which now has to approve it. */
    | { readonly kind: 'sent' }
  ));
interface Unfinished {
  readonly reason: string;
  /** Tell the user, who expects the graph to work: the chain lists this node's agent. */
  readonly tell: boolean;
}

const DONE: Outcome = Object.freeze({ kind: 'done' });

/** What this node's own requests leave to do for a graph that lists some of its agents. */
type NextStep =
  /** `again`: it repeats a request that no curator decided on. */
  | { readonly kind: 'ask'; readonly agentAddress: string; readonly again: boolean }
  /** That request has not had its time yet. */
  | { readonly kind: 'wait'; readonly forMs: number }
  | { readonly kind: 'resume'; readonly agentAddress: string }
  /** The user asked for this agent, which is not one of them. Until the curator adds it, no other is asked for. */
  | { readonly kind: 'unlisted'; readonly agentAddress: string; readonly notice: string }
  /** Only the user can go on: the curator rejected the request that counts, or this node cannot sign for its agent. */
  | { readonly kind: 'stop'; readonly notice: string };

const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** What is left of the time a request gets for a decision. */
function decisionTimeLeft(sentAt: number | undefined): number {
  const elapsed = sentAt === undefined ? Infinity : Date.now() - sentAt;
  // A time that is still to come says nothing: the clock was set back. It must not hold the graph up until then.
  return elapsed < 0 ? 0 : Math.max(0, LISTED_MEMBER_JOIN_DECISION_WAIT_MS - elapsed);
}

/** The one rule for it. What it chooses is asked again at the moment it takes effect. */
function nextStep(
  contextGraphId: string,
  listed: readonly [string, ...string[]],
  requests: readonly RequesterJoinRequestSummary[],
  holdsKeyOf: ListedMemberJoinDeps['holdsKeyOf'],
): NextStep {
  const place = new Map(listed.map((address, index) => [address.toLowerCase(), index]));
  const placeOf = ({ agentAddress }: RequesterJoinRequestSummary) => place.get(agentAddress.toLowerCase()) ?? -1;
  const isListed = (request: RequesterJoinRequestSummary) => placeOf(request) !== -1;
  // Agents that are not listed first, then the list's order: it begins with the agent remembered for this graph.
  const byPlace = [...requests].sort((a, b) => placeOf(a) - placeOf(b));
  const ofListed = byPlace.filter(isListed);
  const ofUser = byPlace.filter(({ agentChosenByUser }) => agentChosenByUser);
  const firstWith = (status: RequesterJoinRequestStatus, among: readonly RequesterJoinRequestSummary[]) => (
    among.find((request) => request.status === status)
  );
  // The first of these says what comes next.
  const request = joinRequestOfUser(byPlace)
    ?? firstWith('approved', ofListed)
    // Once the curator rejected what the user asked for, only the user asks again, for whichever agent.
    ?? firstWith('rejected', ofUser)
    ?? firstWith('pending', ofListed)
    ?? firstWith('rejected', ofListed);
  if (request === undefined) return { kind: 'ask', agentAddress: listed[0], again: false };
  const { agentAddress, status } = request;
  const byHand = 'use "dkg context-graph request-join" with the peer id of the curator\'s node';
  if (!isListed(request)) {
    const had = { approved: 'was approved for', pending: 'asked to join', rejected: 'was rejected for' }[status];
    const asked = `Agent ${agentAddress} ${had} private context graph "${contextGraphId}"`;
    if (!holdsKeyOf(agentAddress)) {
      return {
        kind: 'stop',
        notice: `${asked}, but this node does not hold its key, so it cannot go on by itself. `
          + `To join with agent ${listed[0]}, which is on the member list, ${byHand}`,
      };
    }
    const notice = `${asked}, but its member list names agent ${listed[0]}. To join with that agent, ${byHand}`;
    if (status === 'rejected') return { kind: 'stop', notice };
    return {
      kind: 'unlisted', agentAddress,
      notice: `${notice}. Otherwise this node goes on with agent ${agentAddress} once the list names it`,
    };
  }
  switch (status) {
    case 'approved':
      return { kind: 'resume', agentAddress };
    case 'pending': {
      const forMs = decisionTimeLeft(request.sentAt);
      return forMs > 0 ? { kind: 'wait', forMs } : { kind: 'ask', agentAddress, again: true };
    }
    case 'rejected':
      return {
        kind: 'stop',
        notice: `The curator of private context graph "${contextGraphId}" rejected the join request of agent `
          + `${agentAddress}, which is on its member list. To ask again, ${byHand}`,
      };
  }
}

/** The time until the next attempt, and its place among {@link LISTED_MEMBER_JOIN_RETRY_DELAYS_MS}. */
function nextAttempt(
  attempt: number, outcome: Exclude<Outcome, { readonly kind: 'done' }>,
): { readonly delayMs: number; readonly attempt: number } {
  const delays = LISTED_MEMBER_JOIN_RETRY_DELAYS_MS;
  const slowly = delays[attempt] ?? LISTED_MEMBER_JOIN_SLOW_DELAY_MS;
  switch (outcome.kind) {
    case 'wait':
      return { delayMs: outcome.forMs, attempt };
    case 'retry':
      return { delayMs: delays[attempt] ?? delays[delays.length - 1]!, attempt: attempt + 1 };
    case 'unlisted':
      return { delayMs: slowly, attempt: attempt + 1 };
    case 'sent':
      return { delayMs: Math.max(slowly, LISTED_MEMBER_JOIN_DECISION_WAIT_MS), attempt: attempt + 1 };
  }
}

/** The clock of the attempts. The wall clock would hold them up when it is set back. */
const now = (): number => performance.now();

/** Which graphs wait for a join, and what an attempt does for one, over the shared subscription queue. */
export class ListedMemberJoiner {
  readonly #deps: ListedMemberJoinDeps;
  readonly #signal: AbortSignal;
  readonly #graphs: SubscriptionRetryExecutor<WaitingGraph>;

  /** `signal` ends every attempt and retry; it is the node's lifetime. */
  constructor(deps: ListedMemberJoinDeps, signal: AbortSignal) {
    this.#deps = deps;
    this.#signal = signal;
    this.#graphs = new SubscriptionRetryExecutor<WaitingGraph>({
      signal,
      now,
      maxConcurrent: LISTED_MEMBER_JOIN_MAX_CONCURRENT,
      attempt: ({ id, value }) => this.#attemptAndPlan(id, value),
      failed: ({ id }, error) => deps.log.info(`Context graph "${id}": gave up joining its listed member: ${reasonOf(error)}`),
      // No other limit: each attempt sees for itself whether its graph still waits, and the node's own subscriptions
      // are the bound.
    });
  }

  /** The graph was subscribed (again): look at it soon, and start the delays over. */
  request(contextGraphId: string): void {
    const dueAt = now() + LISTED_MEMBER_JOIN_START_DELAY_MS;
    if (this.#graphs.take(contextGraphId, { attempt: 0, told: false }, Infinity, dueAt)) return;
    this.#graphs.reschedule(({ id, value, checking }) => {
      if (id !== contextGraphId || checking || value.attempt === 0) return undefined;
      value.attempt = 0;
      return { dueAt };
    });
  }

  /** One attempt, and when the next one is due; undefined when there is none. An error only delays the graph. */
  async #attemptAndPlan(contextGraphId: string, graph: WaitingGraph): Promise<number | undefined> {
    const outcome = await this.#attempt(contextGraphId, graph)
      .catch((error: unknown): Outcome => ({ kind: 'retry', tell: false, reason: reasonOf(error) }));
    if (outcome.kind === 'done' || this.#signal.aborted) return undefined;
    const { delayMs, attempt } = nextAttempt(graph.attempt, outcome);
    const message = `Context graph "${contextGraphId}": its listed member has not joined yet, ${outcome.reason}. `
      + `Next attempt in ${Math.round(delayMs / 1000)} s`;
    // Once is enough: the attempts go on for as long as the subscription does.
    if (outcome.tell && !graph.told) this.#deps.log.info(message);
    else this.#deps.log.debug(message);
    graph.told ||= outcome.tell;
    graph.attempt = attempt;
    return now() + delayMs;
  }

  async #attempt(contextGraphId: string, graph: WaitingGraph): Promise<Outcome> {
    const deps = this.#deps;
    const signal = this.#signal;
    if (!deps.isWaiting(contextGraphId)) return DONE;
    const listing = await deps.resolveListing(contextGraphId, signal);
    if (listing.kind === 'not-applicable') {
      if (listing.notice !== undefined) deps.log.info(listing.notice);
      return DONE;
    }
    if (listing.kind === 'not-yet') {
      return { kind: listing.unlisted === true ? 'unlisted' : 'retry', tell: false, reason: listing.reason };
    }
    if (await deps.hasConfirmedMetadata(contextGraphId, signal)) return DONE;
    try {
      return await this.#joinListed(contextGraphId, graph, listing.agents);
    } catch (error: unknown) {
      signal.throwIfAborted();
      return { kind: 'retry', tell: true, reason: reasonOf(error) };
    }
  }

  async #joinListed(contextGraphId: string, graph: WaitingGraph, listed: readonly [string, ...string[]]): Promise<Outcome> {
    const deps = this.#deps;
    const signal = this.#signal;
    const next = nextStep(contextGraphId, listed, await deps.joinRequests(contextGraphId), deps.holdsKeyOf);
    if (next.kind === 'stop') {
      deps.log.info(next.notice);
      return DONE;
    }
    if (next.kind === 'unlisted') {
      if (graph.toldUnlisted !== next.agentAddress) deps.log.info(next.notice);
      graph.toldUnlisted = next.agentAddress;
      return { kind: 'unlisted', tell: false, reason: `the user asked for agent ${next.agentAddress}, which its member list does not name` };
    }
    if (next.kind === 'wait') {
      return { kind: 'wait', tell: false, reason: 'its join request has just been sent', forMs: next.forMs };
    }
    const { agentAddress } = next;
    // Until it takes effect the user may leave the graph or ask for an agent by hand, and the node may stop.
    const isWanted = () => !signal.aborted && deps.isWaiting(contextGraphId);
    const isNext: IsNextJoinRequest = (requests) => {
      if (!isWanted()) return false;
      const now = nextStep(contextGraphId, listed, requests, deps.holdsKeyOf);
      return now.kind === next.kind && now.agentAddress === agentAddress;
    };
    // Nothing failed, and the next attempt goes by what happened.
    const changed: Outcome = { kind: 'retry', tell: false, reason: 'this node\'s join requests for it changed meanwhile' };
    if (next.kind === 'resume') {
      const resumed = await deps.resumeApproval(contextGraphId, agentAddress, isNext);
      return resumed || !deps.isWaiting(contextGraphId) ? DONE : changed;
    }
    const { again } = next;

    let asked = 0;
    for await (const peerId of deps.curatorPeerCandidates(contextGraphId, graph.attempt, signal)) {
      signal.throwIfAborted();
      asked += 1;
      if (!await deps.provesCuratorNode(peerId, contextGraphId, signal)) continue;
      signal.throwIfAborted();
      // The search took a while.
      if (!deps.isWaiting(contextGraphId)) return DONE;
      const joined = await deps.join(contextGraphId, agentAddress, peerId, { isNext, isWanted });
      if (joined.kind !== 'sent') {
        // Unsubscribed just before it was sent.
        if (!deps.isWaiting(contextGraphId)) return DONE;
        if (joined.kind === 'failed') {
          return { kind: 'retry', tell: true, reason: `the curator's node did not take its request (${joined.reason})` };
        }
        return joined.kind === 'decided'
          ? { kind: 'retry', tell: false, reason: `the curator ${joined.status} the request before this one` } : changed;
      }
      if (!again) {
        deps.log.info(
          `Agent ${agentAddress} is on the member list of private context graph "${contextGraphId}"; `
          + `sent its join request to the curator's node ${peerId.slice(-8)}`,
        );
      }
      return {
        kind: 'sent',
        // The first request is usually approved within seconds.
        tell: again,
        reason: 'the curator\'s node has its join request and has not approved it',
      };
    }
    return {
      kind: 'retry',
      tell: true,
      reason: again
        ? `its join request waits for the curator, and no node of the curator answered (${asked} asked)`
        : `no node of the curator answered (${asked} asked). If the curator's node runs an earlier version, or does `
          + 'not hold the key of the wallet in the graph\'s id, join with "dkg context-graph request-join" and that node\'s peer id',
    };
  }
}
