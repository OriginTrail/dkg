// SPDX-License-Identifier: Apache-2.0

/** How a node stores its own join requests, and what came of them. */

import { createHash } from 'node:crypto';
import { escapeSparqlLiteral } from '@origintrail-official/dkg-core';
import { stripLiteral } from './dkg-agent-utils.js';
import type { ApprovedJoinSubscription } from './context-graph-subscription-policy.js';

export type RequesterJoinRequestStatus = 'pending' | 'approved' | 'rejected';

/**
 * Who sent a request, and who chose its agent:
 * - `manual`: the user did both.
 * - `automatic`: the node did both, for a subscription (#2862). Its approval
 *   must not go beyond that subscription.
 * - `manual-retry`: the node sent a pending request of the user's again, for a
 *   subscription. The agent stays the user's choice, and the approval
 *   subscribes the graph as the approval of theirs would, unless they have left
 *   it by then.
 */
export type JoinRequestOrigin = 'manual' | 'automatic' | 'manual-retry';

export interface RequesterJoinRequestState {
  requestGeneration: string;
  status: RequesterJoinRequestStatus;
  origin: JoinRequestOrigin;
  /** Invite-supplied curator authorised to decide this exact generation. */
  curatorPeerId?: string;
  /** Curator address authenticated by the approval sender for this generation. */
  curatorAgentAddress?: string;
  /** Ownership generation paired with curatorAgentAddress. */
  curatorAuthorityEra?: string;
  /**
   * When the request was last sent, in ms since the epoch. Stored with it, before
   * it goes out, so that neither a restart nor a new subscription shortens the
   * time it gets for a decision. Absent on a request of an earlier version.
   */
  sentAt?: number;
  /**
   * When it was signed, in ms since the epoch. With this the node can sign the
   * same request again, of the same generation. Absent like `sentAt`.
   */
  issuedAtMs?: number;
}

/** What tells one of this node's own requests for a graph from another. */
export interface RequesterJoinRequestSummary {
  readonly agentAddress: string;
  readonly status: RequesterJoinRequestStatus;
  /** Whether the user chose the agent, also when the node sent the request again. */
  readonly agentChosenByUser: boolean;
  /** As in {@link RequesterJoinRequestState}. */
  readonly sentAt?: number;
}

export function requesterJoinRequestSummary(
  agentAddress: string, { status, origin, sentAt }: RequesterJoinRequestState,
): RequesterJoinRequestSummary {
  return { agentAddress, status, agentChosenByUser: origin !== 'automatic', ...(sentAt === undefined ? {} : { sentAt }) };
}

/**
 * The request the user stands by: the last one they made by hand that no
 * curator rejected. Its agent is the graph's, also after an approval of a
 * request that the node sent by itself. A request of an earlier version has no
 * time and counts as the oldest; of two with the same time the first in
 * `requests` counts.
 */
export function joinRequestOfUser(
  requests: readonly RequesterJoinRequestSummary[],
): RequesterJoinRequestSummary | undefined {
  let last: RequesterJoinRequestSummary | undefined;
  for (const request of requests) {
    if (!request.agentChosenByUser || request.status === 'rejected') continue;
    if (last === undefined || (request.sentAt ?? 0) > (last.sentAt ?? 0)) last = request;
  }
  return last;
}

/** What became of a curator's decision, judged and written under the lock of the request it names. */
export type RequesterJoinDecision =
  /** `subscription`: how the graph is subscribed with it, now and until that is done. */
  | { readonly kind: 'approved'; readonly subscription: ApprovedJoinSubscription }
  | { readonly kind: 'rejected' }
  /** An approval nobody waits for: the node sent the request by itself, and the user has left the graph. */
  | { readonly kind: 'withdrawn' }
  /** Of another generation or curator, or decided otherwise before. */
  | { readonly kind: 'stale' };

/** Why a request that the node wanted to send by itself was not sent. */
export type AutomaticJoinRequestDropped =
  /** The curator decided on the one before it meanwhile. */
  | { readonly kind: 'decided'; readonly status: 'approved' | 'rejected' }
  /** The user sent a request of their own meanwhile, so this one is no longer the next. */
  | { readonly kind: 'superseded' };

/**
 * Whether a request may go on record in place of `previous`, and as whose.
 * Asked under the lock of the request, right before it is written. Only one that
 * the node wants to send by itself is ever dropped.
 */
export type JoinRequestAdmission = (previous: RequesterJoinRequestState | null) =>
  Promise<{ readonly kind: 'admitted'; readonly origin: JoinRequestOrigin } | AutomaticJoinRequestDropped>;

/** The user's own request always goes on record. */
export const admitJoinRequestOfUser: JoinRequestAdmission = async () => ({ kind: 'admitted', origin: 'manual' });

/**
 * Whether what the node is about to do by itself (ask, or go on with an
 * approval) is still next, given all of its requests for the graph.
 */
export type IsNextJoinRequest = (requests: readonly RequesterJoinRequestSummary[]) => boolean;

const JOIN_REQUEST_GENERATION_RE = /^0x[0-9a-f]{64}$/i;

export function isJoinRequestGeneration(value: unknown): value is string {
  return typeof value === 'string' && JOIN_REQUEST_GENERATION_RE.test(value);
}

// Requester-side decisions must never live in a context graph's `_meta`
// graph: durable-meta sync deliberately serves curator-owned join-request
// subjects. This graph uses a non-CG namespace and is therefore local runtime
// state, outside every durable/SWM/catalog sync plan.
export const REQUESTER_JOIN_STATE_GRAPH = 'urn:dkg:local:requester-join-state';
export const REQUESTER_JOIN_STATE_STATUS = 'urn:dkg:local:requester-join-state:status';
export const REQUESTER_JOIN_STATE_GENERATION = 'urn:dkg:local:requester-join-state:generation';
export const REQUESTER_JOIN_STATE_CURATOR = 'urn:dkg:local:requester-join-state:curator-peer-id';
export const REQUESTER_JOIN_STATE_CURATOR_AGENT =
  'urn:dkg:local:requester-join-state:curator-agent-address';
export const REQUESTER_JOIN_STATE_CURATOR_ERA =
  'urn:dkg:local:requester-join-state:curator-authority-era';
/** Not stored for a `manual` request: one of an earlier version, which knew no other, has no such row either. */
export const REQUESTER_JOIN_STATE_ORIGIN = 'urn:dkg:local:requester-join-state:origin';
export const REQUESTER_JOIN_STATE_SENT_AT = 'urn:dkg:local:requester-join-state:sent-at-ms';
export const REQUESTER_JOIN_STATE_ISSUED_AT = 'urn:dkg:local:requester-join-state:issued-at-ms';

export function requesterJoinStateKey(contextGraphId: string, agentAddress: string): string {
  return `${contextGraphId}\u0000${agentAddress.toLowerCase()}`;
}

export function requesterJoinStateSubject(contextGraphId: string, agentAddress: string): string {
  const digest = createHash('sha256')
    .update(requesterJoinStateKey(contextGraphId, agentAddress))
    .digest('hex');
  return `urn:dkg:local:requester-join-state:${digest}`;
}

/** The curator that signed an approval, as a state keeps it, or null when it names none. */
export function curatorBindingOfRequest(
  { agentAddress, authorityEra }: { readonly agentAddress: string; readonly authorityEra: string },
): Required<Pick<RequesterJoinRequestState, 'curatorAgentAddress' | 'curatorAuthorityEra'>> | null {
  const curatorAgentAddress = agentAddress.trim().toLowerCase();
  const curatorAuthorityEra = authorityEra.trim();
  return /^0x[0-9a-f]{40}$/u.test(curatorAgentAddress) && /^(0|[1-9][0-9]*)$/u.test(curatorAuthorityEra)
    ? { curatorAgentAddress, curatorAuthorityEra } : null;
}

/** The stored states of `subjects`, each with its subject as `?request`. */
export function requesterJoinStateQuery(subjects: readonly string[]): string {
  return `SELECT ?status ?generation ?curatorPeerId ?curatorAgentAddress ?curatorAuthorityEra ?origin ?sentAt ?issuedAt ?request WHERE {
    VALUES ?request { ${subjects.map((subject) => `<${subject}>`).join(' ')} }
    GRAPH <${REQUESTER_JOIN_STATE_GRAPH}> {
      ?request <${REQUESTER_JOIN_STATE_STATUS}> ?status ;
               <${REQUESTER_JOIN_STATE_GENERATION}> ?generation .
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_CURATOR}> ?curatorPeerId . }
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_CURATOR_AGENT}> ?curatorAgentAddress . }
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_CURATOR_ERA}> ?curatorAuthorityEra . }
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_ORIGIN}> ?origin . }
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_SENT_AT}> ?sentAt . }
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_ISSUED_AT}> ?issuedAt . }
    }
  }`;
}

/** The state in one row of {@link requesterJoinStateQuery}, or null for one this version cannot use. */
export function requesterJoinStateFromRow(row: Readonly<Record<string, string>>): RequesterJoinRequestState | null {
  const value = (name: string) => stripLiteral(row[name] ?? '').trim();
  const status = value('status');
  const requestGeneration = value('generation');
  if (
    (status !== 'pending' && status !== 'approved' && status !== 'rejected')
    || !isJoinRequestGeneration(requestGeneration)
  ) return null;
  const curatorPeerId = value('curatorPeerId');
  const curatorBinding = curatorBindingOfRequest({
    agentAddress: value('curatorAgentAddress'), authorityEra: value('curatorAuthorityEra'),
  });
  const origin = value('origin');
  const time = (name: string) => (/^[0-9]{1,15}$/u.test(value(name)) ? Number(value(name)) : undefined);
  const sentAt = time('sentAt');
  const issuedAtMs = time('issuedAt');
  return {
    status,
    requestGeneration,
    origin: origin === 'automatic' || origin === 'manual-retry' ? origin : 'manual',
    ...(curatorPeerId ? { curatorPeerId } : {}),
    ...curatorBinding,
    ...(sentAt === undefined ? {} : { sentAt }),
    ...(issuedAtMs === undefined ? {} : { issuedAtMs }),
  };
}

/** The stored rows of a state: predicate and literal, for its subject. */
export function requesterJoinStateRows(state: RequesterJoinRequestState): Array<readonly [predicate: string, object: string]> {
  const { curatorPeerId, curatorAgentAddress, curatorAuthorityEra, sentAt, issuedAtMs } = state;
  return [
    [REQUESTER_JOIN_STATE_STATUS, `"${state.status}"`],
    [REQUESTER_JOIN_STATE_GENERATION, `"${state.requestGeneration}"`],
    ...(curatorPeerId
      ? [[REQUESTER_JOIN_STATE_CURATOR, `"${escapeSparqlLiteral(curatorPeerId)}"`] as const]
      : []),
    ...(curatorAgentAddress && curatorAuthorityEra ? [
      [REQUESTER_JOIN_STATE_CURATOR_AGENT, `"${curatorAgentAddress}"`] as const,
      [REQUESTER_JOIN_STATE_CURATOR_ERA, `"${curatorAuthorityEra}"`] as const,
    ] : []),
    ...(state.origin === 'manual' ? [] : [[REQUESTER_JOIN_STATE_ORIGIN, `"${state.origin}"`] as const]),
    ...(sentAt === undefined ? [] : [[REQUESTER_JOIN_STATE_SENT_AT, `"${sentAt}"`] as const]),
    ...(issuedAtMs === undefined ? [] : [[REQUESTER_JOIN_STATE_ISSUED_AT, `"${issuedAtMs}"`] as const]),
  ];
}
