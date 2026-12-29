// SPDX-License-Identifier: Apache-2.0

/** How a node stores its own join requests, and what came of them. */

import { createHash } from 'node:crypto';
import { escapeSparqlLiteral } from '@origintrail-official/dkg-core';
import type { QueryOptions, TripleStore } from '@origintrail-official/dkg-storage';
import { stripLiteral } from './dkg-agent-utils.js';

export type RequesterJoinRequestStatus = 'pending' | 'approved' | 'rejected';

/**
 * Who sent a request, and who chose its agent:
 * - `manual`: the user did both.
 * - `automatic`: the node did both, for a subscription (#2862). Its approval
 *   must not go beyond that subscription.
 * - `manual-retry`: the node sent a pending request of the user's again, for a
 *   subscription, or tried to. The agent stays the user's choice, and the approval
 *   subscribes the graph as the approval of theirs would, unless they have left
 *   it by then (`noteUserGraphChange`).
 */
export type JoinRequestOrigin = 'manual' | 'automatic' | 'manual-retry';

export interface RequesterJoinRequestState {
  requestGeneration: string;
  status: RequesterJoinRequestStatus;
  origin: JoinRequestOrigin;
  /** Invite-supplied curator authorised to decide this exact generation. */
  curatorPeerId?: string;
  /**
   * All peers that the node sent this generation to, once there are several:
   * each may decide it (`mayDecideJoinRequest`), also after a restart. Absent
   * on one that went to one peer, as a `manual` request does as a rule.
   */
  sentToPeerIds?: readonly string[];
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
  /**
   * Its place among the user's choices of an agent for the graph: 1 is the
   * first, and the highest is their last. The node keeps it when it sends the
   * request again. Not a time, because a clock can be set back. Absent on an
   * `automatic` request, and like `sentAt`.
   */
  choice?: number;
  /**
   * On a request of the user's: their last clear of all subscriptions before they
   * asked for the graph ({@link REQUESTER_JOIN_STATE_LAST_CLEAR}). A later clear
   * left this graph too. The node keeps it when it sends the request again.
   * Absent on a request of an earlier version, until the node sends it again:
   * for such a one nobody knows whether the user has left since.
   */
  wantedSince?: string;
}

/** What tells one of this node's own requests for a graph from another. */
export interface RequesterJoinRequestSummary {
  readonly agentAddress: string;
  readonly status: RequesterJoinRequestStatus;
  /** Whether the user chose the agent, also when the node sent the request again. */
  readonly agentChosenByUser: boolean;
  /** These two as in {@link RequesterJoinRequestState}. */
  readonly sentAt?: number;
  readonly choice?: number;
}

export function requesterJoinRequestSummary(
  agentAddress: string, { status, origin, sentAt, choice }: RequesterJoinRequestState,
): RequesterJoinRequestSummary {
  return {
    agentAddress, status, agentChosenByUser: origin !== 'automatic',
    ...(sentAt === undefined ? {} : { sentAt }), ...(choice === undefined ? {} : { choice }),
  };
}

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
/** One literal, with a space between the peer ids. */
export const REQUESTER_JOIN_STATE_SENT_TO = 'urn:dkg:local:requester-join-state:sent-to-peer-ids';
export const REQUESTER_JOIN_STATE_CURATOR_AGENT =
  'urn:dkg:local:requester-join-state:curator-agent-address';
export const REQUESTER_JOIN_STATE_CURATOR_ERA =
  'urn:dkg:local:requester-join-state:curator-authority-era';
/** Not stored for a `manual` request: one of an earlier version, which knew no other, has no such row either. */
export const REQUESTER_JOIN_STATE_ORIGIN = 'urn:dkg:local:requester-join-state:origin';
export const REQUESTER_JOIN_STATE_SENT_AT = 'urn:dkg:local:requester-join-state:sent-at-ms';
export const REQUESTER_JOIN_STATE_ISSUED_AT = 'urn:dkg:local:requester-join-state:issued-at-ms';
export const REQUESTER_JOIN_STATE_CHOICE = 'urn:dkg:local:requester-join-state:choice';
/**
 * On a request {@link RequesterJoinRequestState.wantedSince}. On the subject of a
 * graph ({@link requesterJoinGraphSubject}) the same for the user's own
 * subscription of it, or {@link GRAPH_LEFT} once they have left it.
 */
export const REQUESTER_JOIN_STATE_WANTED_SINCE = 'urn:dkg:local:requester-join-state:wanted-since';
export const GRAPH_LEFT = 'left';
/** On {@link REQUESTER_JOIN_ALL_GRAPHS}: an id for the user's last clear of all subscriptions, a new one each time. */
export const REQUESTER_JOIN_STATE_LAST_CLEAR = 'urn:dkg:local:requester-join-state:last-clear';
export const REQUESTER_JOIN_ALL_GRAPHS = 'urn:dkg:local:requester-join-state:all-graphs';
/** In place of that id when the user has never cleared them. */
export const NEVER_CLEARED = 'never';

const NAME_HASH_RE = /^0x[0-9a-f]{64}$/i;
const joinStateKeyAsGiven = (contextGraphId: string, agentAddress: string) => `${contextGraphId}\u0000${agentAddress.toLowerCase()}`;
const joinStateSubject = (key: string) => `urn:dkg:local:requester-join-state:${createHash('sha256').update(key).digest('hex')}`;

/** Of one agent for one graph. The hash of a graph's name is the same id with capitals, as it is for `contextGraphWireId`. */
export function requesterJoinStateKey(contextGraphId: string, agentAddress: string): string {
  return joinStateKeyAsGiven(NAME_HASH_RE.test(contextGraphId) ? contextGraphId.toLowerCase() : contextGraphId, agentAddress);
}

export function requesterJoinStateSubject(contextGraphId: string, agentAddress: string): string {
  return joinStateSubject(requesterJoinStateKey(contextGraphId, agentAddress));
}

/**
 * That one first, and then where an earlier version can have it for a hash: under the hash with capitals, and under
 * `contextGraphId` as it is given. One that was typed with only some capitals is found by the same spelling alone.
 */
export function requesterJoinStateSubjects(contextGraphId: string, agentAddress: string): [string, ...string[]] {
  const subject = requesterJoinStateSubject(contextGraphId, agentAddress);
  if (!NAME_HASH_RE.test(contextGraphId)) return [subject];
  const ofEarlierVersions = [`0x${contextGraphId.slice(2).toUpperCase()}`, contextGraphId]
    .map((spelling) => joinStateSubject(joinStateKeyAsGiven(spelling, agentAddress)));
  return [subject, ...new Set(ofEarlierVersions.filter((other) => other !== subject))];
}

/**
 * Not a row of a request, because it outlives what happens to one: a request
 * that did not go out gets back the state from before it. `wireId` is the hash
 * of the graph's name (`contextGraphWireId`), so that it is one row whether the
 * user knows the graph by its name or only by the hash.
 */
export function requesterJoinGraphSubject(wireId: string): string {
  return `urn:dkg:local:requester-join-state:graph:${wireId}`;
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

/**
 * The stored states by subject, without those that this version cannot use. An answer of the store that can't be read is
 * no "nobody has asked".
 */
export async function readRequesterJoinStates(
  store: Pick<TripleStore, 'query'>, subjects: readonly string[], options?: QueryOptions,
): Promise<ReadonlyMap<string, RequesterJoinRequestState>> {
  const result = await store.query(requesterJoinStateQuery(subjects), options);
  if (result.type !== 'bindings') throw new Error('the join requests of this node could not be read');
  const states = new Map<string, RequesterJoinRequestState>();
  for (const row of result.bindings) {
    const state = requesterJoinStateFromRow(row);
    if (state) states.set(row['request'] ?? '', state);
  }
  return states;
}

/** The agent's request for the graph among `states`: that of an earlier version only when there is no newer one to use. */
export function requesterJoinStateAmong(
  states: ReadonlyMap<string, RequesterJoinRequestState>, contextGraphId: string, agentAddress: string,
): RequesterJoinRequestState | null {
  return requesterJoinStateSubjects(contextGraphId, agentAddress).map((subject) => states.get(subject)).find(Boolean) ?? null;
}

function requesterJoinStateQuery(subjects: readonly string[]): string {
  return `SELECT ?status ?generation ?curatorPeerId ?sentTo ?curatorAgentAddress ?curatorAuthorityEra ?origin ?sentAt ?issuedAt ?choice ?wantedSince ?request WHERE {
    VALUES ?request { ${subjects.map((subject) => `<${subject}>`).join(' ')} }
    GRAPH <${REQUESTER_JOIN_STATE_GRAPH}> {
      ?request <${REQUESTER_JOIN_STATE_STATUS}> ?status ;
               <${REQUESTER_JOIN_STATE_GENERATION}> ?generation .
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_CURATOR}> ?curatorPeerId . }
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_SENT_TO}> ?sentTo . }
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_CURATOR_AGENT}> ?curatorAgentAddress . }
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_CURATOR_ERA}> ?curatorAuthorityEra . }
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_ORIGIN}> ?origin . }
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_SENT_AT}> ?sentAt . }
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_ISSUED_AT}> ?issuedAt . }
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_CHOICE}> ?choice . }
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_WANTED_SINCE}> ?wantedSince . }
    }
  }`;
}

/** The state in one row of {@link requesterJoinStateQuery}, or null for one this version cannot use. */
function requesterJoinStateFromRow(row: Readonly<Record<string, string>>): RequesterJoinRequestState | null {
  const value = (name: string) => stripLiteral(row[name] ?? '').trim();
  const status = value('status');
  const requestGeneration = value('generation');
  if (
    (status !== 'pending' && status !== 'approved' && status !== 'rejected')
    || !isJoinRequestGeneration(requestGeneration)
  ) return null;
  const curatorPeerId = value('curatorPeerId');
  const sentToPeerIds = value('sentTo').split(' ').filter(Boolean);
  const curatorBinding = curatorBindingOfRequest({
    agentAddress: value('curatorAgentAddress'), authorityEra: value('curatorAuthorityEra'),
  });
  const origin = value('origin');
  const count = (name: string) => (/^[0-9]{1,15}$/u.test(value(name)) ? Number(value(name)) : undefined);
  const sentAt = count('sentAt');
  const issuedAtMs = count('issuedAt');
  const choice = count('choice');
  return {
    status,
    requestGeneration,
    origin: origin === 'automatic' || origin === 'manual-retry' ? origin : 'manual',
    ...(curatorPeerId ? { curatorPeerId } : {}),
    ...(sentToPeerIds.length === 0 ? {} : { sentToPeerIds }),
    ...curatorBinding,
    ...(sentAt === undefined ? {} : { sentAt }),
    ...(issuedAtMs === undefined ? {} : { issuedAtMs }),
    ...(choice === undefined ? {} : { choice }),
    ...(value('wantedSince') ? { wantedSince: value('wantedSince') } : {}),
  };
}

/** The stored rows of a state: predicate and literal, for its subject. */
export function requesterJoinStateRows(state: RequesterJoinRequestState): Array<readonly [predicate: string, object: string]> {
  const { curatorPeerId, sentToPeerIds, curatorAgentAddress, curatorAuthorityEra, sentAt, issuedAtMs, choice } = state;
  return [
    [REQUESTER_JOIN_STATE_STATUS, `"${state.status}"`],
    [REQUESTER_JOIN_STATE_GENERATION, `"${state.requestGeneration}"`],
    ...(curatorPeerId
      ? [[REQUESTER_JOIN_STATE_CURATOR, `"${escapeSparqlLiteral(curatorPeerId)}"`] as const]
      : []),
    ...(sentToPeerIds === undefined ? [] : [[REQUESTER_JOIN_STATE_SENT_TO, `"${escapeSparqlLiteral(sentToPeerIds.join(' '))}"`] as const]),
    ...(curatorAgentAddress && curatorAuthorityEra ? [
      [REQUESTER_JOIN_STATE_CURATOR_AGENT, `"${curatorAgentAddress}"`] as const,
      [REQUESTER_JOIN_STATE_CURATOR_ERA, `"${curatorAuthorityEra}"`] as const,
    ] : []),
    ...(state.origin === 'manual' ? [] : [[REQUESTER_JOIN_STATE_ORIGIN, `"${state.origin}"`] as const]),
    ...(sentAt === undefined ? [] : [[REQUESTER_JOIN_STATE_SENT_AT, `"${sentAt}"`] as const]),
    ...(issuedAtMs === undefined ? [] : [[REQUESTER_JOIN_STATE_ISSUED_AT, `"${issuedAtMs}"`] as const]),
    ...(choice === undefined ? [] : [[REQUESTER_JOIN_STATE_CHOICE, `"${choice}"`] as const]),
    ...(state.wantedSince === undefined ? [] : [[REQUESTER_JOIN_STATE_WANTED_SINCE, `"${escapeSparqlLiteral(state.wantedSince)}"`] as const]),
  ];
}
