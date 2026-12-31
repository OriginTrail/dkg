// SPDX-License-Identifier: Apache-2.0

export interface ContextGraphSubGraphMeta {
  uri: string;
  name: string;
  createdBy: string;
  createdAt?: string;
  description?: string;
}

export interface ContextGraphDelegationMeta {
  uri: string;
  agents: string[];
  allowedPeers: string[];
  allowedKeys: string[];
  expiresAtValues: string[];
  /** Delegations with their agent's signature (`encodeSignedDelegation`), the only ones that admit anyone. */
  signed: string[];
}

/** What a graph's own `_meta` says about its registration, apart from what the shared graphs add. */
export interface OwnContextGraphRegistrationFacts {
  /** The graph is defined there, as private graphs are. A public graph is defined in the shared ontology graph. */
  declared?: boolean;
  accessPolicy?: string;
  onChainId?: string;
  curators: string[];
}

export interface ContextGraphMetaRecord {
  id: string;
  uri: string;
  declared: boolean;
  isSystem: boolean;
  name?: string;
  description?: string;
  creator?: string;
  creators: string[];
  curator?: string;
  curators: string[];
  accessPolicy?: string;
  createdAt?: string;
  registrationStatus?: string;
  allowedPeers: string[];
  allowedAgents: string[];
  participantAgents: string[];
  participantIdentityIds: string[];
  revokedAgents: string[];
  delegations: ContextGraphDelegationMeta[];
  onChainId?: string;
  ownRegistration: OwnContextGraphRegistrationFacts;
  subGraphs: ContextGraphSubGraphMeta[];
  hasAgentGate: boolean;
  hasPeerGate: boolean;
  hasLegacyParticipantGate: boolean;
}
