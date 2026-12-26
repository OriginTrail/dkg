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

/** Beyond this many requests the oldest are forgotten. */
const MAX_OWED_REQUESTS = 10_000;

interface SignedJoinRequest {
  readonly contextGraphId: string;
  readonly agentAddress: string;
  readonly carrierPeerId: string;
  /** Tells one signed request of an agent from the next: the outbox may repeat both. */
  readonly requestGeneration: string;
}

/** Per agent: the requests still owed an answer, and until when an outbox may repeat them. */
const owedAnswers = new WeakMap<object, Map<string, { senders: readonly string[]; until: number }>>();

function owedBy(agent: object) {
  let owed = owedAnswers.get(agent);
  if (owed === undefined) owedAnswers.set(agent, owed = new Map());
  return owed;
}

/** Decide a join request, and remember it for as long as it is left unanswered. */
export async function decideJoinRequest<T>(
  agent: object,
  { contextGraphId, agentAddress, carrierPeerId, requestGeneration }: SignedJoinRequest,
  decide: () => Promise<T>,
): Promise<T> {
  const owed = owedBy(agent);
  const senders = [agentAddress.toLowerCase(), carrierPeerId];
  const key = [contextGraphId, ...senders, requestGeneration].join('\0');
  let unanswered = false;
  try {
    return await decide();
  } catch (error) {
    unanswered = error instanceof Error && error.name === RETRYABLE_JOIN_ADMISSION_ERROR_NAME;
    throw error;
  } finally {
    // Removed first, so the map's order is the order of the last deferral.
    owed.delete(key);
    if (unanswered) {
      owed.set(key, { senders, until: Date.now() + DEFAULT_PROTOCOL_OUTBOX_MAX_AGE_MS });
      if (owed.size > MAX_OWED_REQUESTS) owed.delete(owed.keys().next().value!);
    }
  }
}

/**
 * Apply a join ingress limit to `sender`, a carrier peer or a requesting
 * agent. Its refusal is final, unless the curator still owes the sender an
 * answer. The limits count a sender's requests for all graphs together, so an
 * answer owed for any of them counts here.
 */
export function applyJoinIngressLimit<T>(agent: object, sender: string, limit: () => T): T {
  try {
    return limit();
  } catch (error) {
    const now = Date.now();
    const isOwed = [...owedBy(agent).values()].some(({ senders, until }) => (
      until > now && (senders[0] === sender.toLowerCase() || senders[1] === sender)
    ));
    if (!(error instanceof Error) || !isOwed) throw error;
    const unanswered = new Error(error.message, { cause: error });
    unanswered.name = RETRYABLE_JOIN_ADMISSION_ERROR_NAME;
    throw unanswered;
  }
}
