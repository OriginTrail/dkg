// SPDX-License-Identifier: Apache-2.0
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
export async function localRoster(agent: DKGAgent, contextGraphId: string, readRevision: () => string): Promise<readonly string[] | null> {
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
