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
 * What a share pays for it is bounded:
 *  - one request per graph at a time. The shares that start while it runs wait
 *    for the same answer, and none of them longer than
 *    {@link SHARE_MEMBER_LIST_WAIT_MS} from the start of the request;
 *  - after the answer there is a pause without requests, in which shares use
 *    the list as it is, at no cost. It grows with the time the answer took,
 *    because the owner sends the graph's whole metadata, which grows with the
 *    number of shared assets;
 *  - after a failure (the owner is offline, or doesn't answer) the pause is
 *    longer. An owner that doesn't answer never stops a share: it goes out
 *    with the list this node has.
 * A request that outlasts the wait goes on, and the next share uses its result.
 */

import { createOperationContext, type OperationContext } from '@origintrail-official/dkg-core';

import { rememberBounded } from '../bounded-map.js';

/**
 * Below the time in which a promote repeats a recipient read that met a change
 * (`PROMOTE_RECIPIENT_RETRY_BUDGET_MS`): a list that arrives just after the
 * wait can move the recipients under the read.
 */
export const SHARE_MEMBER_LIST_WAIT_MS = 1_500;
export const SHARE_MEMBER_LIST_MIN_PAUSE_MS = 3_000;
export const SHARE_MEMBER_LIST_MAX_PAUSE_MS = 5 * 60_000;
export const SHARE_MEMBER_LIST_FAILED_PAUSE_MS = 30_000;
/** The pause after an answer, in multiples of the time it took: at most a twentieth of the time goes into requests. */
const PAUSE_PER_ANSWER_TIME = 20;
const TRACKED_GRAPHS_MAX = 1_024;

/** What this needs of the agent, whose log is protected there. */
interface ShareMemberListAgent {
  isPrivateContextGraph(contextGraphId: string): Promise<boolean>;
  /** False when this node is the owner's, and when the owner could not be asked. */
  refreshMetaFromCurator(contextGraphId: string, options: { beforeShare: true }): Promise<boolean>;
  readonly log: { warn(ctx: OperationContext, message: string): void };
}

interface GraphRequest {
  readonly startedAt: number;
  /** The request while it runs. It never rejects. */
  running?: Promise<boolean>;
  /** No request starts before this. */
  nextAt: number;
}

const requestsByAgent = new WeakMap<object, Map<string, GraphRequest>>();
const now = (): number => performance.now();

async function askOwner(agent: ShareMemberListAgent, contextGraphId: string): Promise<boolean> {
  try {
    return await agent.isPrivateContextGraph(contextGraphId)
      && await agent.refreshMetaFromCurator(contextGraphId, { beforeShare: true });
  } catch (error) {
    agent.log.warn(
      createOperationContext('share'),
      `Could not ask the owner of "${contextGraphId}" for its member list; shares use the list this node has: `
      + (error instanceof Error ? error.message : String(error)),
    );
    return false;
  }
}

function startRequest(agent: ShareMemberListAgent, contextGraphId: string): GraphRequest {
  const request: GraphRequest = { startedAt: now(), nextAt: 0 };
  request.running = askOwner(agent, contextGraphId).then((answered) => {
    const endedAt = now();
    request.running = undefined;
    request.nextAt = endedAt + (answered
      ? Math.min(
        Math.max((endedAt - request.startedAt) * PAUSE_PER_ANSWER_TIME, SHARE_MEMBER_LIST_MIN_PAUSE_MS),
        SHARE_MEMBER_LIST_MAX_PAUSE_MS,
      )
      : SHARE_MEMBER_LIST_FAILED_PAUSE_MS);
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
  agent: object,
  contextGraphId: string,
): Promise<boolean> {
  let requests = requestsByAgent.get(agent);
  if (requests === undefined) requestsByAgent.set(agent, requests = new Map());
  let request = requests.get(contextGraphId);
  if (request === undefined || (request.running === undefined && now() >= request.nextAt)) {
    request = startRequest(agent as ShareMemberListAgent, contextGraphId);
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
