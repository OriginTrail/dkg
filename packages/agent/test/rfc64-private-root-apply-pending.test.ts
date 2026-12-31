// SPDX-License-Identifier: Apache-2.0
//
// A member's root write into a private graph, received by the node that created
// the graph while that node cannot settle its authority over the graph.
//
// On a node with private access-policy authority, the graph's catalog carries
// its root scope while the graph's authority is active, and the legacy member
// lane is closed (#2858). The node that created the graph keeps its accepted
// authority active through a refresh that has not finished, for instance while
// its member roster cannot be read from the chain, yet its catalog cannot take
// a write from a member it cannot confirm. Such a write was declined for good,
// and its sender dropped it. It is now declined for now, so that its sender
// offers it again: once the refresh has ended, the catalog owns the root scope
// and the write is declined for good, or the member lane takes it. The node
// applies nothing it cannot authorize meanwhile.
//
// The authority's progress is the node's own (its refresh runs for real, with
// the roster read stubbed); what the graph's catalog selection projects from it
// is stubbed, as `rfc64-private-root-legacy-lane.test.ts` stubs it.

import { afterAll, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { NoChainAdapter, type ContextGraphAuthoritySnapshot } from '@origintrail-official/dkg-chain';
import { contextGraphDataUri } from '@origintrail-official/dkg-core';
import type { DKGAgent } from '../src/index.js';
import { FANOUT_RESPONSE_REJECTED, FANOUT_RESPONSE_RETRYABLE } from '../src/swm/substrate-fanout.js';
import { encodeRootlessWorkspaceRequest } from '../../publisher/test/_helpers/rootless-workspace.js';
import { createRfc64RolloutAgentHarness, RFC64_ROLLOUT_AUTHOR as AUTHOR } from './_helpers/rfc64-rollout-agent-harness.js';

const MEMBER = '0x2222222222222222222222222222222222222222';
const MEMBER_PEER = '12D3KooWPendingRootAuthorityMember';

const { startAgent, cleanup } = createRfc64RolloutAgentHarness();
afterAll(cleanup);

type TransportState = 'catalog-active' | 'catalog-blocked';

interface Curator {
  config: DKGAgent['config'];
  localContextGraphProvenance: { recordLocalCreate(contextGraphId: string): void };
  resolveRfc64VerifiedPrivateRosterV1(contextGraphId: string): Promise<readonly string[] | null>;
  rfc64LegacySwmGossipAllowedForContextGraph(contextGraphId: string): boolean;
  resolveRfc64CatalogReceiverAuthorityV1(contextGraphId: string): unknown;
  getCgMeta(contextGraphId: string): Promise<Record<string, unknown>>;
  getOwnCgMetaFacts(contextGraphId: string): Promise<Record<string, unknown>>;
  listLocalAgents(): Array<{ agentAddress: string }>;
  getOrCreateSharedMemoryHandler(): {
    legacyApplyAllowedOracle(contextGraphId: string, subGraphName: string | null): Promise<boolean | null>;
  };
}

/** The graph's finalized chain authority: a private graph that AUTHOR owns. */
function finalizedPrivateAuthority(contextGraphId: string): ContextGraphAuthoritySnapshot {
  return Object.freeze({
    chainId: '20430',
    governanceContract: '0x3333333333333333333333333333333333333333',
    contextGraphId: '9',
    owner: AUTHOR,
    active: true,
    accessPolicy: 1,
    publishPolicy: 0,
    publishAuthority: AUTHOR,
    publishAuthorityAccountId: '0',
    participantAgents: Object.freeze([]),
    nameHash: ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase(),
    ownershipEra: '0',
    policyVersion: '0',
    rosterVersion: '0',
    sourceBlockNumber: '42',
    sourceBlockHash: `0x${'44'.repeat(32)}`,
  });
}

/** The graph's `_meta` as this node holds it: a private graph whose members are `members`. */
function privateGraphMeta(members: readonly string[]) {
  return {
    accessPolicy: 'private',
    allowedAgents: [...members],
    participantAgents: [],
    curators: [],
    creators: [],
    revokedAgents: [],
    ownRegistration: { accessPolicy: 'private', curators: [] },
  };
}

/** The graph's catalog selection in `state`: active while the node's authority is accepted, or kept through a refresh. */
function receiverAuthority(contextGraphId: string, state: TransportState) {
  return {
    contextGraphId,
    selected: false,
    eligible: true,
    active: state === 'catalog-active',
    mode: 'catalog',
    killSwitchActive: false,
    legacySyncAllowed: false,
    track2Enabled: true,
    authoringAllowed: true,
    reconciliationLane: 'catalog-apply',
  };
}

/**
 * The node that created private graph `<AUTHOR>/<name>`, with private
 * access-policy authority and the graph's authority accepted from the chain.
 */
async function curatorWithAcceptedAuthority(name: string) {
  const contextGraphId = `${AUTHOR}/${name}`;
  const authority = finalizedPrivateAuthority(contextGraphId);
  const chainAdapter = new NoChainAdapter();
  Reflect.set(chainAdapter, 'contextGraphAuthorityIndexRevisionReader', {
    resolveFinalizedContextGraphIdsByNameHashes: vi.fn(async () => new Map()),
    readContextGraphAuthorityIndexSnapshots: vi.fn(async () => new Map([['9', authority]])),
    readContextGraphAuthorityIndexRevisions: vi.fn(async () => new Map()),
    whenIdle: vi.fn(async () => undefined),
  });
  const agent = await startAgent({ name, config: { chainAdapter } });
  const curator = agent as unknown as Curator;
  curator.localContextGraphProvenance.recordLocalCreate(contextGraphId);
  agent.recordDiscoveredContextGraph(contextGraphId, {
    name: contextGraphId,
    onChainId: '9',
    onChainHash: authority.nameHash,
  });
  agent.subscribeToContextGraph(contextGraphId);
  await agent.whenRfc64CatalogResponsibilitiesIdleV1();
  const signal = new AbortController().signal;
  // The graph's member roster, as the node verifies it: its creator and the member.
  const roster = vi.spyOn(curator, 'resolveRfc64VerifiedPrivateRosterV1').mockResolvedValue([AUTHOR, MEMBER]);
  await expect(agent.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId, signal))
    .resolves.toMatchObject({ source: 'finalized-chain' });

  curator.config.rfc64CatalogAccessPolicyAuthority = { localAgentAddress: AUTHOR } as never;
  // Legacy SWM is closed for the graph; its catalog carries the root scope
  // while the graph's authority is active (the refresh fence decides that).
  vi.spyOn(curator, 'rfc64LegacySwmGossipAllowedForContextGraph').mockReturnValue(false);
  let transport: TransportState = 'catalog-active';
  vi.spyOn(curator, 'resolveRfc64CatalogReceiverAuthorityV1')
    .mockImplementation(() => receiverAuthority(contextGraphId, transport));
  // The node is a member of the graph by its own `_meta`, as its creator is.
  const getCgMeta = vi.spyOn(curator, 'getCgMeta').mockResolvedValue(privateGraphMeta([AUTHOR, MEMBER]));
  const getOwnCgMetaFacts = vi.spyOn(curator, 'getOwnCgMetaFacts')
    .mockResolvedValue(privateGraphMeta([AUTHOR, MEMBER]));
  vi.spyOn(curator, 'listLocalAgents').mockReturnValue([{ agentAddress: AUTHOR }]);

  const gate = curator.getOrCreateSharedMemoryHandler();
  let writes = 0;
  return {
    agent,
    contextGraphId,
    roster,
    getCgMeta,
    getOwnCgMetaFacts,
    /** One refresh of the graph's authority, as the node's refresh loop runs it. */
    refresh: async () => {
      const request = (await agent.createRfc64CatalogAuthorityRefreshRequestsV1([contextGraphId], signal))
        .get(contextGraphId);
      return agent.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId, signal, request);
    },
    setTransport: (state: TransportState) => { transport = state; },
    /** The node's legacy-apply gate for the graph's root scope. */
    decide: () => gate.legacyApplyAllowedOracle(contextGraphId, null),
    /** A member's root write into the graph, as the member's node sends it. */
    memberRootWrite: () => {
      writes += 1;
      return encodeRootlessWorkspaceRequest({
        contextGraphId,
        nquads: new TextEncoder().encode(
          `<urn:test:pending-root-authority:${writes}> <http://schema.org/name> "Member root write" `
            + `<${contextGraphDataUri(contextGraphId)}> .`,
        ),
        publisherPeerId: MEMBER_PEER,
        shareOperationId: `pending-root-authority-${name}-${writes}`,
        timestampMs: Date.now(),
      });
    },
  };
}

describe('a member root write into a private graph whose creator cannot settle its authority yet', () => {
  it('is declined for now through an unfinished refresh, and for good once the catalog owns the root scope again', async () => {
    const curator = await curatorWithAcceptedAuthority('pending-root-accepted-again');
    const write = curator.memberRootWrite();

    // Settled: the catalog carries the root scope, the member lane is closed.
    await expect(curator.decide()).resolves.toBe(false);
    await expect(curator.agent.handleSwmUpdate(write, MEMBER_PEER)).resolves.toEqual(FANOUT_RESPONSE_REJECTED);

    // The member roster cannot be read from the chain: the refresh does not
    // finish, and the node keeps its accepted authority meanwhile.
    curator.roster.mockResolvedValue(null);
    await expect(curator.refresh()).rejects.toMatchObject({ code: 'registered-private-roster-unresolved' });
    await expect(curator.decide()).resolves.toBeNull();
    await expect(curator.agent.handleSwmUpdate(write, MEMBER_PEER)).resolves.toEqual(FANOUT_RESPONSE_RETRYABLE);

    // The roster can be read again: the refresh accepts the same authority, the
    // catalog owns the root scope, and the write offered again is declined for good.
    curator.roster.mockResolvedValue([AUTHOR, MEMBER]);
    await expect(curator.refresh()).resolves.toMatchObject({ source: 'finalized-chain' });
    await expect(curator.decide()).resolves.toBe(false);
    await expect(curator.agent.handleSwmUpdate(write, MEMBER_PEER)).resolves.toEqual(FANOUT_RESPONSE_REJECTED);
  });

  it('is declined for now through an unfinished refresh, and admitted on the member lane once the refresh ends without the authority', async () => {
    const curator = await curatorWithAcceptedAuthority('pending-root-lane-opens');
    curator.roster.mockResolvedValue(null);
    await expect(curator.refresh()).rejects.toMatchObject({ code: 'registered-private-roster-unresolved' });
    await expect(curator.decide()).resolves.toBeNull();
    await expect(curator.agent.handleSwmUpdate(curator.memberRootWrite(), MEMBER_PEER))
      .resolves.toEqual(FANOUT_RESPONSE_RETRYABLE);

    // A refresh fails for good: the node parks the authority, the refresh fence
    // suspends the catalog, and the member lane takes the graph's root writes.
    curator.roster.mockRejectedValue(new Error('roster read failed'));
    await expect(curator.refresh()).rejects.toThrow('roster read failed');
    expect(curator.agent.rfc64CatalogAuthorityRefreshFailureReasonV1(curator.contextGraphId))
      .toBe('authority-resolution-failed');
    curator.setTransport('catalog-blocked');
    await expect(curator.decide()).resolves.toBe(true);
  });

  it('is admitted on the member lane when the refresh ends without the authority while the node reads its membership', async () => {
    const curator = await curatorWithAcceptedAuthority('pending-root-lane-opens-during-read');
    curator.roster.mockResolvedValue(null);
    await expect(curator.refresh()).rejects.toMatchObject({ code: 'registered-private-roster-unresolved' });
    await expect(curator.decide()).resolves.toBeNull();

    // The refresh fails for good while the node reads its own `_meta` for the
    // next write: the write is decided by the lane as it is once that is read.
    curator.getOwnCgMetaFacts.mockImplementationOnce(async () => {
      curator.roster.mockRejectedValue(new Error('roster read failed'));
      await expect(curator.refresh()).rejects.toThrow('roster read failed');
      curator.setTransport('catalog-blocked');
      return privateGraphMeta([AUTHOR, MEMBER]);
    });
    await expect(curator.decide()).resolves.toBe(true);
    await expect(curator.decide()).resolves.toBe(true);
  });

  it('is declined for now while the node cannot read its own membership of the graph', async () => {
    const curator = await curatorWithAcceptedAuthority('pending-root-membership-unread');
    // The authority is parked: the member lane decides the graph's root writes.
    curator.roster.mockRejectedValue(new Error('roster read failed'));
    await expect(curator.refresh()).rejects.toThrow('roster read failed');
    curator.setTransport('catalog-blocked');
    await expect(curator.decide()).resolves.toBe(true);

    // The node cannot read its own `_meta` for now.
    curator.getOwnCgMetaFacts.mockRejectedValue(new Error('store unavailable'));
    await expect(curator.decide()).resolves.toBeNull();
    await expect(curator.agent.handleSwmUpdate(curator.memberRootWrite(), MEMBER_PEER))
      .resolves.toEqual(FANOUT_RESPONSE_RETRYABLE);

    // A node that is not a member of the graph declines for good.
    curator.getCgMeta.mockResolvedValue(privateGraphMeta([MEMBER]));
    curator.getOwnCgMetaFacts.mockResolvedValue(privateGraphMeta([MEMBER]));
    await expect(curator.decide()).resolves.toBe(false);
    await expect(curator.agent.handleSwmUpdate(curator.memberRootWrite(), MEMBER_PEER))
      .resolves.toEqual(FANOUT_RESPONSE_REJECTED);
  });
});
