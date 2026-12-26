// SPDX-License-Identifier: Apache-2.0

/** How a node stores its own join requests, and what came of them. */

import { createHash } from 'node:crypto';
import { escapeSparqlLiteral } from '@origintrail-official/dkg-core';
import { stripLiteral } from './dkg-agent-utils.js';
import type { ContextGraphSyncMode } from './dkg-agent-types.js';

export type RequesterJoinRequestStatus = 'pending' | 'approved' | 'rejected';

export interface RequesterJoinRequestState {
  requestGeneration: string;
  status: RequesterJoinRequestStatus;
  /** Invite-supplied curator authorised to decide this exact generation. */
  curatorPeerId?: string;
  /** Curator address authenticated by the approval sender for this generation. */
  curatorAgentAddress?: string;
  /** Ownership generation paired with curatorAgentAddress. */
  curatorAuthorityEra?: string;
  /**
   * The node sent this request by itself, for a subscription (#2862). Its
   * approval must not go beyond that subscription. Absent on a request the
   * user made.
   */
  automatic?: true;
}

/** What tells one of this node's own requests for a graph from another. */
export interface RequesterJoinRequestSummary {
  readonly agentAddress: string;
  readonly status: RequesterJoinRequestStatus;
  /** As in {@link RequesterJoinRequestState}. */
  readonly automatic?: true;
}

/** What became of a curator's decision, judged and written under the lock of the request it names. */
export type RequesterJoinDecision =
  /** `syncMode`: how the graph is subscribed with it (`approvedJoinSyncMode`), as of the decision. */
  | { readonly kind: 'approved'; readonly request: RequesterJoinRequestState; readonly syncMode: ContextGraphSyncMode }
  | { readonly kind: 'rejected' }
  /** An approval nobody waits for: the node sent the request by itself, and the user has left the graph. */
  | { readonly kind: 'withdrawn' }
  /** Of another generation or curator, or decided otherwise before. */
  | { readonly kind: 'stale' };

/** What became of a new request of this node's own, judged and written under the same lock. */
export type RequesterJoinRequestStart =
  /** `previous`: the state it replaced. */
  | { readonly kind: 'started'; readonly previous: RequesterJoinRequestState | null }
  /** One the node repeats by itself is not recorded over a decision. */
  | { readonly kind: 'decided'; readonly status: 'approved' | 'rejected' };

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
export const REQUESTER_JOIN_STATE_AUTOMATIC = 'urn:dkg:local:requester-join-state:automatic';

export function requesterJoinStateKey(contextGraphId: string, agentAddress: string): string {
  return `${contextGraphId}\u0000${agentAddress.toLowerCase()}`;
}

export function requesterJoinStateSubject(contextGraphId: string, agentAddress: string): string {
  const digest = createHash('sha256')
    .update(requesterJoinStateKey(contextGraphId, agentAddress))
    .digest('hex');
  return `urn:dkg:local:requester-join-state:${digest}`;
}

/** The stored states of `subjects`, each with its subject as `?request`. */
export function requesterJoinStateQuery(subjects: readonly string[]): string {
  return `SELECT ?status ?generation ?curatorPeerId ?curatorAgentAddress ?curatorAuthorityEra ?automatic ?request WHERE {
    VALUES ?request { ${subjects.map((subject) => `<${subject}>`).join(' ')} }
    GRAPH <${REQUESTER_JOIN_STATE_GRAPH}> {
      ?request <${REQUESTER_JOIN_STATE_STATUS}> ?status ;
               <${REQUESTER_JOIN_STATE_GENERATION}> ?generation .
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_CURATOR}> ?curatorPeerId . }
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_CURATOR_AGENT}> ?curatorAgentAddress . }
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_CURATOR_ERA}> ?curatorAuthorityEra . }
      OPTIONAL { ?request <${REQUESTER_JOIN_STATE_AUTOMATIC}> ?automatic . }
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
  const curatorAgentAddress = value('curatorAgentAddress').toLowerCase();
  const curatorAuthorityEra = value('curatorAuthorityEra');
  const hasValidCuratorBinding = /^0x[0-9a-f]{40}$/u.test(curatorAgentAddress)
    && /^(0|[1-9][0-9]*)$/u.test(curatorAuthorityEra);
  return {
    status,
    requestGeneration,
    ...(curatorPeerId ? { curatorPeerId } : {}),
    ...(hasValidCuratorBinding ? { curatorAgentAddress, curatorAuthorityEra } : {}),
    ...(value('automatic') === 'true' ? { automatic: true } : {}),
  };
}

/** The stored rows of a state: predicate and literal, for its subject. */
export function requesterJoinStateRows(state: RequesterJoinRequestState): Array<readonly [predicate: string, object: string]> {
  const { curatorPeerId, curatorAgentAddress, curatorAuthorityEra } = state;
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
    ...(state.automatic === true ? [[REQUESTER_JOIN_STATE_AUTOMATIC, '"true"'] as const] : []),
  ];
}
