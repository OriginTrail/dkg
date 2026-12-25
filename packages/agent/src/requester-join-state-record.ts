// SPDX-License-Identifier: Apache-2.0

/** How a node stores its own join requests, and what came of them. */

import { createHash } from 'node:crypto';
import { escapeSparqlLiteral } from '@origintrail-official/dkg-core';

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
