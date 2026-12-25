// SPDX-License-Identifier: Apache-2.0

/**
 * The member list of a private graph that is not registered, asked from the
 * graph's owner before this node shares into it.
 *
 * Such a graph has no roster on chain. A node sends a share to the members on
 * its own copy of the owner's list, which it took when it joined; the owner
 * tells only the new member about an approval. Without asking again, a member
 * approved later gets this node's shares only with its next sync.
 *
 * The rule: asking the owner may never make a share fail that would have gone
 * out without it. So
 *  - an owner that doesn't answer stops no share: it goes out with the list
 *    this node has;
 *  - the owner's answer is taken as a whole, and only when it can't stop a
 *    share (`curator-meta-before-share.ts`). An answer with a new member whose
 *    encryption key this node doesn't have waits until the key is here,
 *    because a share needs a key for every member on the list;
 *  - an answer that arrives after the wait can change the list while a share
 *    reads it. That share reads it once more.
 *
 * A node of the graph's owner asks nobody, also when it isn't the graph's home:
 * the owner manages the members there too, so it uses the list it has. Nor does
 * a node that holds the graph's id on the chain: a registered graph takes its
 * members from there, and the owner's answer would not be taken.
 *
 * What a share pays for the answer is bounded:
 *  - one request per graph at a time. The shares that start while it runs wait
 *    for the same answer, and none waits for it longer than
 *    {@link SHARE_MEMBER_LIST_WAIT_MS} from the start of the request. A share
 *    can still wait for other things, such as the key of a member that is
 *    already on the list;
 *  - after the answer there is a pause without requests, in which shares use
 *    the list as it is, at no cost. It grows with the time the answer took,
 *    because the owner sends the graph's whole metadata, which grows with the
 *    number of shared assets. It also doubles with every answer that changes
 *    nothing, because every member that shares asks the same owner, and starts
 *    short again after a change;
 *  - after a failure (the owner is offline, or refuses) the pause is longer,
 *    and longer still after a request that ran into its time limit. When the
 *    owner was reached and its answer took too long, the next one hardly gets
 *    through either, so that pause is three times as long each time.
 * A request that outlasts the wait goes on, and the next share uses its result.
 */

import { createOperationContext, deriveCuratorDidFromCgId, type OperationContext } from '@origintrail-official/dkg-core';

import { rememberBounded } from '../bounded-map.js';
import { BEFORE_SHARE_REQUEST_LIMIT_MS, type CuratorMetaBeforeShare } from '../curator-meta-before-share.js';
import { forgetLogMessages, isNewLogMessage } from './repeated-log-messages.js';

/**
 * Below the time in which a promote repeats a recipient read that met a change
 * (`PROMOTE_RECIPIENT_RETRY_BUDGET_MS`): a list that arrives just after the
 * wait can move the recipients under the read.
 */
export const SHARE_MEMBER_LIST_WAIT_MS = 1_500;
export const SHARE_MEMBER_LIST_MIN_PAUSE_MS = 3_000;
/** The longest pause that answers without a change lead to by themselves. */
export const SHARE_MEMBER_LIST_UNCHANGED_PAUSE_MS = 60_000;
export const SHARE_MEMBER_LIST_MAX_PAUSE_MS = 5 * 60_000;
export const SHARE_MEMBER_LIST_FAILED_PAUSE_MS = 30_000;
/** After a request that took as long as it may, and the most it grows to while the owner's answers take too long. */
export const SHARE_MEMBER_LIST_SLOW_PAUSE_MS = 2 * 60_000;
export const SHARE_MEMBER_LIST_SLOW_MAX_PAUSE_MS = 30 * 60_000;
const SLOW_PAUSE_GROWTH = 3;
/** The pause after an answer, in multiples of the time it took: at most a twentieth of the time goes into requests. */
const PAUSE_PER_ANSWER_TIME = 20;
/** A timer can fire a moment before this clock says so. */
const TIMER_SLACK_MS = 100;
const TRACKED_GRAPHS_MAX = 1_024;

/** What this needs of the agent, whose log is protected there. */
interface ShareMemberListAgent {
  readonly localAgents: ReadonlyMap<string, unknown>;
  readonly subscribedContextGraphs?: { get(contextGraphId: string): { readonly onChainId?: string } | undefined };
  /** Whether the graph's metadata names this node or one of its agents as the owner. */
  isCuratorOf(contextGraphId: string): Promise<boolean>;
  isPrivateContextGraph(contextGraphId: string): Promise<boolean>;
  /** False when this node is the owner's, and when the owner could not be asked. */
  refreshMetaFromCurator(contextGraphId: string, options: { beforeShare: CuratorMetaBeforeShare }): Promise<boolean>;
  readonly log: { warn(ctx: OperationContext, message: string): void };
}

interface GraphRequest {
  readonly startedAt: number;
  /** The request while it runs. It never rejects. */
  running?: Promise<boolean>;
  /** No request starts before this. */
  nextAt: number;
  /** The shortest pause after an answer: doubled by each one that is not stored. */
  idlePauseMs: number;
  /** The pause after the next request that runs into its limit. */
  slowPauseMs: number;
  /** When an answer last began to change this node's list. */
  changedAt?: number;
}

const requestsByAgent = new WeakMap<object, Map<string, GraphRequest>>();
const now = (): number => performance.now();

/** Whether the owner is one of this node's agents: by the graph's id, or by its metadata where the id is a plain name. */
async function isOwnersNode(agent: ShareMemberListAgent, contextGraphId: string): Promise<boolean> {
  const owner = deriveCuratorDidFromCgId(contextGraphId)?.toLowerCase();
  return [...agent.localAgents.keys()].some((address) => `did:dkg:agent:${address.toLowerCase()}` === owner)
    || agent.isCuratorOf(contextGraphId);
}

async function askOwner(
  agent: ShareMemberListAgent, contextGraphId: string, beforeShare: CuratorMetaBeforeShare,
): Promise<boolean> {
  const subject = `member list ${contextGraphId}`;
  try {
    const answered = !(await isOwnersNode(agent, contextGraphId))
      && await agent.isPrivateContextGraph(contextGraphId)
      && await agent.refreshMetaFromCurator(contextGraphId, { beforeShare });
    if (answered) forgetLogMessages(agent, subject);
    return answered;
  } catch (error) {
    const message = `Could not ask the owner of "${contextGraphId}" for its member list; shares use the list this node has: `
      + (error instanceof Error ? error.message : String(error));
    if (isNewLogMessage(agent, subject, message)) agent.log.warn(createOperationContext('share'), message);
    return false;
  }
}

function startRequest(
  agent: ShareMemberListAgent, contextGraphId: string, previous: GraphRequest | undefined,
): GraphRequest {
  const request: GraphRequest = {
    startedAt: now(),
    nextAt: 0,
    idlePauseMs: previous?.idlePauseMs ?? SHARE_MEMBER_LIST_MIN_PAUSE_MS / 2,
    slowPauseMs: previous?.slowPauseMs ?? SHARE_MEMBER_LIST_SLOW_PAUSE_MS,
    changedAt: previous?.changedAt,
  };
  let reached = false;
  const onReached = () => { reached = true; };
  const onAnswer = (isTaken: boolean) => {
    if (isTaken) request.changedAt = now();
    request.idlePauseMs = isTaken
      ? SHARE_MEMBER_LIST_MIN_PAUSE_MS
      : Math.min(request.idlePauseMs * 2, SHARE_MEMBER_LIST_UNCHANGED_PAUSE_MS);
  };
  request.running = askOwner(agent, contextGraphId, { onReached, onAnswer }).then((answered) => {
    const endedAt = now();
    const tookMs = endedAt - request.startedAt;
    request.running = undefined;
    if (answered) {
      request.slowPauseMs = SHARE_MEMBER_LIST_SLOW_PAUSE_MS;
      request.nextAt = endedAt
        + Math.min(Math.max(tookMs * PAUSE_PER_ANSWER_TIME, request.idlePauseMs), SHARE_MEMBER_LIST_MAX_PAUSE_MS);
    } else if (tookMs < BEFORE_SHARE_REQUEST_LIMIT_MS - TIMER_SLACK_MS) {
      request.nextAt = endedAt + SHARE_MEMBER_LIST_FAILED_PAUSE_MS;
    } else {
      request.nextAt = endedAt + request.slowPauseMs;
      if (reached) {
        request.slowPauseMs = Math.min(request.slowPauseMs * SLOW_PAUSE_GROWTH, SHARE_MEMBER_LIST_SLOW_MAX_PAUSE_MS);
      }
    }
    return answered;
  });
  return request;
}

/**
 * Ask the owner for the member list unless that happened a moment ago. True
 * when the owner's answer arrived while this share waited, so that what the
 * caller read before may be outdated.
 */
export async function refreshMemberListBeforeShare(
  host: object,
  contextGraphId: string,
): Promise<boolean> {
  const agent = host as ShareMemberListAgent;
  if (agent.subscribedContextGraphs?.get(contextGraphId)?.onChainId !== undefined) return false;
  let requests = requestsByAgent.get(agent);
  if (requests === undefined) requestsByAgent.set(agent, requests = new Map());
  let request = requests.get(contextGraphId);
  if (request === undefined || (request.running === undefined && now() >= request.nextAt)) {
    request = startRequest(agent, contextGraphId, request);
    rememberBounded(requests, contextGraphId, request, TRACKED_GRAPHS_MAX);
  }
  const { running } = request;
  const waitMs = request.startedAt + SHARE_MEMBER_LIST_WAIT_MS - now();
  if (running === undefined || waitMs <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      running,
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), waitMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * `read`, and once more when it was refused because the list moved under it
 * (`isListMoved`) and an answer of the owner changed the list meanwhile.
 */
export async function readAgainAfterMemberListChange<T>(
  agent: object,
  contextGraphId: string,
  read: (isRepeat: boolean) => Promise<T>,
  isListMoved: (error: unknown) => boolean,
): Promise<T> {
  const startedAt = now();
  try {
    return await read(false);
  } catch (error) {
    const request = requestsByAgent.get(agent)?.get(contextGraphId);
    if (request?.changedAt === undefined || request.changedAt < startedAt || !isListMoved(error)) throw error;
    // Only the rest of the local writes is left of a request that is still running.
    await request.running;
    return read(true);
  }
}
