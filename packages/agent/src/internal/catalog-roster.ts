// SPDX-License-Identifier: Apache-2.0
import { CONTEXT_GRAPH_AUTHORITY_RPC_SITES as CG_AUTH_RPC_SITES, withRpcUsageSite, type ContextGraphAuthorityReadOptions } from '@origintrail-official/dkg-chain';
import { isApprovedPrivateReplicaDelegationActive, type resolveApprovedPrivateReplicaAuthority } from '../approved-private-replica.js';
import { ethers } from 'ethers';
import type { EvmAddressV1 } from '@origintrail-official/dkg-core';
import type { DKGAgent } from '../dkg-agent.js';
import type { AuthorityReadResult } from './authority-read-result.js';

export function verifiedRoster(
  result: AuthorityReadResult<readonly string[] | null>,
): AuthorityReadResult<readonly EvmAddressV1[] | null> {
  if (result.kind === 'unavailable') return result;
  const gate = result.value;
  if (gate === null || gate.length === 0) return { kind: 'answered', value: null };
  const members = new Set<EvmAddressV1>();
  for (const candidate of gate) {
    if (!ethers.isAddress(candidate) || candidate === ethers.ZeroAddress) continue;
    members.add(candidate.toLowerCase() as EvmAddressV1);
  }
  return { kind: 'answered', value: members.size === 0 ? null : Object.freeze([...members].sort()) };
}

/** Only admit locally declared members while the same local authority is current. */
async function localRoster(agent: RosterReads, contextGraphId: string, readRevision: () => string): Promise<readonly string[] | null> {
  const revision = readRevision();
  const merged = await agent.getLocalMetadataMemberRecoveryGate(contextGraphId);
  const own = await agent.getOwnCgMetaFacts(contextGraphId);
  if (
    !await agent.isLocalFirstUnregisteredContextGraph(contextGraphId)
    || readRevision() !== revision
  ) return null;
  return merged === null ? null : intersectLocalRoster(merged, own);
}

export function intersectLocalRoster(
  merged: readonly string[], own: { allowedAgents: Iterable<string>; participantAgents: Iterable<string> },
): string[] {
  const named = new Set(
    [...own.allowedAgents, ...own.participantAgents]
      .map((address) => address.toLowerCase()),
  );
  return merged.filter((address) => named.has(address.toLowerCase()));
}

type RosterKeys = 'getLocalMetadataMemberRecoveryGate' | 'getOwnCgMetaFacts'
  | 'isLocalFirstUnregisteredContextGraph' | 'readAcceptedRfc64CatalogAccessSnapshotV1'
  | 'readRfc64RegisteredAuthoritySnapshotV1' | 'hasConfirmedMetaState' | 'readMemberRecoveryRoster';
type RosterReads = { [K in RosterKeys]: OmitThisParameter<DKGAgent[K]> };

interface RosterDependencies {
  agent: RosterReads;
  readRevision(): string;
  approvedAgent(): string | undefined;
  resolveReplica(graph: string, address: string, current: () => boolean,
    metadataCurrent: () => boolean): ReturnType<typeof resolveApprovedPrivateReplicaAuthority>;
}

export async function readPrivateRosterGate(
  deps: RosterDependencies, contextGraphId: string, options: Pick<ContextGraphAuthorityReadOptions, 'freshness'>,
): Promise<AuthorityReadResult<readonly string[] | null>> {
  // The creator's explicit local-first registration marker already proves
  // this graph has no chain roster. Reading the general member-recovery
  // authority here would ask the accepted catalog policy we are currently
  // rotating to authorize its own successor. A concurrent admission can
  // then make that read return unavailable and strand the new member behind
  // the old policy. Read the creator's own confirmed _meta instead, while
  // keeping merged revocations effective and fencing registration changes.
  const localFirst = await deps.agent.isLocalFirstUnregisteredContextGraph(contextGraphId);
  const accepted = deps.agent.readAcceptedRfc64CatalogAccessSnapshotV1(contextGraphId);
  const approvedAgent = deps.approvedAgent();
  let approvedReplicaGate: readonly string[] | undefined;
  if (
    !localFirst
    && approvedAgent !== undefined
    && accepted?.policy.accessPolicy === 1
    && accepted.policy.source.kind === 'owner-signed-unregistered'
  ) {
    const revision = deps.readRevision();
    const approved = await deps.resolveReplica(
      contextGraphId,
      approvedAgent,
      () => deps.approvedAgent()?.toLowerCase()
        === approvedAgent.toLowerCase(),
      () => deps.readRevision() === revision,
    ).catch(() => null);
    if (
      approved?.kind === 'unregistered-private-replica'
      && approved.authority.ownerAddress === accepted.policy.source.ownerAddress
    ) {
      // The approved-member proof authenticates this replica's own private
      // definition. Check finalized name absence independently, then read
      // the effective local roster and fence both sources again after the
      // store awaits. The general recovery helper would ask the accepted
      // catalog policy to authorize the roster needed to authorize that
      // same catalog transport, leaving cold approved replicas stuck.
      const before = await deps.agent.readRfc64RegisteredAuthoritySnapshotV1(contextGraphId, undefined, options)
        .catch(() => undefined);
      if (before === undefined) return { kind: 'answered', value: null };
      if (before === null) {
        const merged = await deps.agent.getLocalMetadataMemberRecoveryGate(contextGraphId)
          .catch(() => null);
        const own = await deps.agent.getOwnCgMetaFacts(contextGraphId)
          .catch(() => null);
        const after = await deps.agent.readRfc64RegisteredAuthoritySnapshotV1(contextGraphId, undefined, options)
          .catch(() => undefined);
        if (
          merged === null
          || own === null
          || after !== null
          || deps.readRevision() !== revision
          || deps.approvedAgent()?.toLowerCase()
            !== approvedAgent.toLowerCase()
          || deps.agent.readAcceptedRfc64CatalogAccessSnapshotV1(contextGraphId)
            ?.policyDigest !== accepted.policyDigest
          // The clock is the one thing the fences above cannot see.
          || !isApprovedPrivateReplicaDelegationActive(approved.authority)
        ) return { kind: 'answered', value: null };
        approvedReplicaGate = intersectLocalRoster(merged, own);
      }
    }
  }
  if (approvedReplicaGate === undefined
    && !await deps.agent.hasConfirmedMetaState(contextGraphId).catch(() => false)) {
    return { kind: 'answered', value: null };
  }
  if (approvedReplicaGate !== undefined) return { kind: 'answered', value: approvedReplicaGate };
  if (localFirst) {
    const value = await localRoster(deps.agent, contextGraphId,
      () => deps.readRevision(),
    ).catch(() => null);
    return { kind: 'answered', value };
  }
  return await withRpcUsageSite(CG_AUTH_RPC_SITES.rfc64Roster,
    () => deps.agent.readMemberRecoveryRoster(contextGraphId),
  ).catch(() => ({ kind: 'answered' as const, value: null }));
}
