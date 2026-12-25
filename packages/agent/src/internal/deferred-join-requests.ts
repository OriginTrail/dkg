// SPDX-License-Identifier: Apache-2.0

/**
 * Join requests a curator left unanswered, because it could not read what the
 * decision depends on.
 *
 * The requester's outbox sends such a request again by itself, and each send
 * tries up to three times. A minute without an answer from the chain can
 * therefore use up the join ingress limits, and a request over a limit is
 * refused: the outbox takes that for the curator's decision, and the requester
 * for a rejection. The limits stay as they are, but over a limit a sender the
 * curator left without an answer gets none again, so the request stays queued.
 */

import { DEFAULT_PROTOCOL_OUTBOX_MAX_AGE_MS } from '@origintrail-official/dkg-core';
import { RETRYABLE_JOIN_ADMISSION_ERROR_NAME } from '../context-graph-join-admission-key-read.js';

/** Two per request, its agent and its carrier peer. Beyond that the oldest are forgotten. */
const MAX_REMEMBERED_SENDERS = 20_000;

/** Per agent: the graph and its sender, and until when its outbox may repeat the request. */
const deferredSenders = new WeakMap<object, Map<string, number>>();

const senderKey = (contextGraphId: string, sender: string) => `${contextGraphId}\0${sender.toLowerCase()}`;

function remember(agent: object, key: string): void {
  let senders = deferredSenders.get(agent);
  if (senders === undefined) deferredSenders.set(agent, senders = new Map());
  // Written anew, so the map's order is the order of the last deferral.
  senders.delete(key);
  senders.set(key, Date.now() + DEFAULT_PROTOCOL_OUTBOX_MAX_AGE_MS);
  if (senders.size > MAX_REMEMBERED_SENDERS) senders.delete(senders.keys().next().value!);
}

/** Decide a join request, and remember its senders when it is left unanswered. */
export async function decideJoinRequest<T>(
  agent: object,
  request: { contextGraphId: string; agentAddress: string; carrierPeerId: string },
  decide: () => Promise<T>,
): Promise<T> {
  try {
    return await decide();
  } catch (error) {
    if (error instanceof Error && error.name === RETRYABLE_JOIN_ADMISSION_ERROR_NAME) {
      remember(agent, senderKey(request.contextGraphId, request.agentAddress));
      remember(agent, senderKey(request.contextGraphId, request.carrierPeerId));
    }
    throw error;
  }
}

/**
 * Apply a join ingress limit to `sender`, a carrier peer or a requesting
 * agent. Its refusal is final, unless the curator still owes the sender an
 * answer for this graph.
 */
export function applyJoinIngressLimit<T>(
  agent: object,
  contextGraphId: string,
  sender: string,
  limit: () => T,
): T {
  try {
    return limit();
  } catch (error) {
    const key = senderKey(contextGraphId, sender);
    if (!(error instanceof Error) || (deferredSenders.get(agent)?.get(key) ?? 0) <= Date.now()) throw error;
    const unanswered = new Error(error.message, { cause: error });
    unanswered.name = RETRYABLE_JOIN_ADMISSION_ERROR_NAME;
    throw unanswered;
  }
}
