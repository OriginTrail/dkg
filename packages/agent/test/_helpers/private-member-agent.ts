// SPDX-License-Identifier: Apache-2.0

import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import { DKG_ONTOLOGY as D, contextGraphDataGraphUri, contextGraphMetaGraphUri } from '@origintrail-official/dkg-core';
import type { Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { vi } from 'vitest';
import { RFC64_ROLLOUT_DEPLOYMENT, type createRfc64RolloutAgentHarness } from './rfc64-rollout-agent-harness.js';

export const GRAPH = 'members-only';
export const OWNER = `0x${'4b'.repeat(20)}`;
export const CURATOR_PEER = '12D3KooWHgiPDA9sub2NCvWnCM1hAgK6YcXZYBzi7hALYMHGtgxm';
export const MEMBER = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const ROSTER_VERSION = 'https://dkg.network/ontology#rfc64RosterVersion';

/**
 * A started agent whose owner approved it for a private graph that is not
 * registered on chain, with the graph's definition stored. Only the chain is
 * scripted: it knows no such name, unless `chain` answers for it.
 */
export async function startPrivateMember(harness: ReturnType<typeof createRfc64RolloutAgentHarness>, chain: object = {}) {
  const lookups = vi.fn(async () => new Map());
  const agent = await harness.startAgent({
    name: 'private-member',
    config: {
      rfc64CatalogDeploymentProfile: RFC64_ROLLOUT_DEPLOYMENT,
      chainAdapter: Object.assign(new NoChainAdapter(), {
        resolveContextGraphIdByNameHash: async () => null,
        contextGraphAuthorityIndexRevisionReader: {
          resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: lookups,
          whenIdle: async () => undefined,
          readContextGraphAuthorityIndexRevisions: async () => new Map(),
        },
      }, chain),
    },
  });
  const member = (await agent.registerAgent('member', {
    publicKey: ethers.SigningKey.computePublicKey(MEMBER.signingKey.publicKey, true),
  })).agentAddress.toLowerCase();
  (Reflect.get(agent, 'localApprovedAgentByCG') as Map<string, string>).set(GRAPH, member);
  const join = {
    status: 'approved' as const, requestGeneration: `0x${'12'.repeat(32)}`,
    curatorPeerId: CURATOR_PEER, curatorAgentAddress: OWNER, curatorAuthorityEra: '0',
  };
  await agent.writeRequesterJoinRequestState(GRAPH, member, join);
  const issuedAt = Date.now() - 1_000;
  const facts = (subject: string, rows: [string, string][]): Quad[] => rows
    .map(([predicate, object]) => ({ graph: contextGraphMetaGraphUri(GRAPH), subject, predicate, object }));
  const rootFacts = (rows: [string, string][]) => facts(contextGraphDataGraphUri(GRAPH), rows);
  /** The graph's metadata as its owner states it, with these members besides the owner and this node's agent. */
  const definition = (others: readonly string[] = [], version?: number): Quad[] => [
    ...rootFacts([
      [D.RDF_TYPE, D.DKG_CONTEXT_GRAPH],
      [D.DKG_ACCESS_POLICY, '"private"'],
      [D.DKG_CREATOR, `did:dkg:agent:${CURATOR_PEER}`],
      [D.DKG_CURATOR, `did:dkg:agent:${OWNER}`],
      [D.DKG_REGISTRATION_STATUS, '"unregistered"'],
      ...[OWNER, member, ...others].map((address): [string, string] => [D.DKG_ALLOWED_AGENT, `"${address}"`]),
      ...(version === undefined ? [] : [[ROSTER_VERSION, `"${version}"^^<http://www.w3.org/2001/XMLSchema#integer>`]] as [string, string][]),
    ]),
    ...facts(`did:dkg:agent-delegation:${GRAPH}:${member}`, [
      [D.DKG_DELEGATION_AGENT, `"${member}"`],
      [D.DKG_DELEGATION_ISSUED_AT, `"${issuedAt}"`],
      [D.DKG_ALLOWED_DELEGATEE_PEER, `"${agent.peerId}"`],
    ]),
  ];
  await agent.store.insert(definition());
  return {
    agent, member, lookups, join, definition, rootFacts,
    /** As a join leaves it: subscribed, with the definition, and with nothing proven yet. */
    follow: async () => {
      (Reflect.get(agent, 'subscribedContextGraphs') as Map<string, object>).set(GRAPH, {
        subscribed: true, pendingMeta: true, metaSynced: true, synced: false, syncMode: 'always-on',
      });
      agent.subscribeToContextGraph(GRAPH);
      await agent.reconcileRfc64CatalogAccessAuthorityV1(GRAPH, undefined, { kind: 'finalized-absence' });
    },
  };
}
