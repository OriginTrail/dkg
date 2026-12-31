// SPDX-License-Identifier: Apache-2.0
import type { ContextGraphMetaRecord } from './context-graph-meta-record.js';

export function cloneMetaRecord(record: ContextGraphMetaRecord): ContextGraphMetaRecord {
  return {
    ...record,
    creators: [...record.creators],
    curators: [...record.curators],
    allowedPeers: [...record.allowedPeers],
    allowedAgents: [...record.allowedAgents],
    participantAgents: [...record.participantAgents],
    participantIdentityIds: [...record.participantIdentityIds],
    revokedAgents: [...record.revokedAgents],
    ownRegistration: { ...record.ownRegistration, curators: [...record.ownRegistration.curators] },
    delegations: record.delegations.map((delegation) => ({
      ...delegation,
      agents: [...delegation.agents],
      allowedPeers: [...delegation.allowedPeers],
      allowedKeys: [...delegation.allowedKeys],
      expiresAtValues: [...delegation.expiresAtValues],
      signed: [...delegation.signed],
    })),
    subGraphs: record.subGraphs.map((subGraph) => ({ ...subGraph })),
  };
}
