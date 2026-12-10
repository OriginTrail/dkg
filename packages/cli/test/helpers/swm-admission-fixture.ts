import { DKGAgent } from '@origintrail-official/dkg-agent';

/** Real admission methods with scenario-owned membership facts. */
export function swmAdmissionFixture(privateMember: (id: string) => Promise<boolean> = async () => false) {
  return {
    canApplyLegacySharedMemoryForScopeV1: DKGAgent.prototype.canApplyLegacySharedMemoryForScopeV1,
    rfc64LegacySwmApplyAllowedForScope: DKGAgent.prototype.rfc64LegacySwmApplyAllowedForScope,
    canUseLegacySharedMemorySyncForContextGraphV1: DKGAgent.prototype.canUseLegacySharedMemorySyncForContextGraphV1,
    rfc64PrivateRootLegacyLaneAuthorityIdV1: () => 'cg-private-member',
    resolvePrivateRootSwmLegacyLaneV1: async (id: string) => ({ outcome: await privateMember(id) ? 'allowed' : 'denied' }),
    rfc64PrivateRootSwmOnLegacyLaneV1: privateMember,
  };
}
