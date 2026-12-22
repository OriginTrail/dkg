import { contextGraphDataUri } from '@origintrail-official/dkg-core';
export const CALLER_ADDRESS = '0x1111111111111111111111111111111111111111';
export const IDS = Array.from({ length: 24 }, (_, index) => `bounded-list-${index}`);

export function projectedMeta(id: string) {
  return {
    id,
    uri: contextGraphDataUri(id),
    declared: true,
    isSystem: false,
    name: id,
    creators: [],
    curators: [],
    allowedPeers: [],
    allowedAgents: [],
    participantAgents: [],
    participantIdentityIds: [],
    revokedAgents: [],
    subGraphs: [],
    hasAgentGate: false,
    hasPeerGate: false,
    hasLegacyParticipantGate: false,
  };
}
