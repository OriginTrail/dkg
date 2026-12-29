// SPDX-License-Identifier: Apache-2.0

/**
 * How often a node reads a private graph's member list from the chain while
 * lists of assets go from member to member. These reads share the node's
 * budget of chain requests with the checks of the assets it has fetched.
 */
import { multiaddr } from '@multiformats/multiaddr';
import {
  computeAuthorCatalogScopeDigestV1,
  type AuthorCatalogScopeV1,
  type ContextGraphIdV1,
  type EvmAddressV1,
  type TimestampMsV1,
} from '@origintrail-official/dkg-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DKGAgent } from '../src/index.js';
import { computeRfc64AppliedInventoryDigestV1 } from
  '../src/rfc64/public-catalog-inventory-completeness-v1.js';
import {
  RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_PROTOCOL_V1,
  type Rfc64PublicCatalogHeadAnnouncementV1,
} from '../src/rfc64/public-catalog-transport-v1.js';
import { composeRfc64UnregisteredCatalogAuthorityV1 } from
  '../src/rfc64/release-native-catalog-authority-v1.js';
import {
  RFC64_ROLLOUT_AUTHOR as CURATOR,
  RFC64_ROLLOUT_AUTHOR_WALLET as CURATOR_WALLET,
  RFC64_ROLLOUT_DEPLOYMENT,
  RFC64_ROLLOUT_NETWORK_ID as NETWORK_ID,
  createRfc64RolloutAgentHarness,
} from './_helpers/rfc64-rollout-agent-harness.js';

const MEMBER = '0x2222222222222222222222222222222222222222' as EvmAddressV1;
const GRAPH = `${CURATOR}/private-graph` as ContextGraphIdV1;
const LISTS = ['first', 'second', 'third'];
const harness = createRfc64RolloutAgentHarness();

afterEach(async () => {
  try { await harness.cleanup(); } finally { vi.restoreAllMocks(); }
});

/** Nodes that know which agent a peer is, and a chain that only knows the graph's members. */
function network() {
  const agents = new Map<string, EvmAddressV1>();
  const reads = new Map<string, number>();
  const chain = { members: [CURATOR, MEMBER] };
  async function start(name: string, agentAddress: EvmAddressV1): Promise<DKGAgent> {
    const node = await harness.startAgent({
      name: `member-list-reads-${name}`,
      config: {
        rfc64CatalogDeploymentProfile: RFC64_ROLLOUT_DEPLOYMENT,
        rfc64CatalogAccessPolicyAuthority: {
          localAgentAddress: agentAddress,
          resolveRemoteAgentAddress: async (peerId) => agents.get(peerId) ?? null,
        },
      },
      beforeStart: (agent) => {
        vi.spyOn(agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
        vi.spyOn(agent.networkAdmissionCoordinator, 'isRejectedPeer').mockReturnValue(false);
        vi.spyOn(agent, 'isLocalFirstUnregisteredContextGraph').mockResolvedValue(false);
        vi.spyOn(agent, 'hasConfirmedMetaState').mockResolvedValue(true);
        vi.spyOn(agent, 'getMemberRecoveryRosterSource').mockImplementation(async () => {
          reads.set(name, (reads.get(name) ?? 0) + 1);
          return [...chain.members];
        });
      },
    });
    agents.set(node.peerId, agentAddress);
    return node;
  }
  return {
    agents,
    chain,
    start,
    /** The reads of a node since the last question about them. */
    takeReads(name: string): number {
      const count = reads.get(name) ?? 0;
      reads.set(name, 0);
      return count;
    },
  };
}

/** Accept a member list, as a node does with the one it has verified. */
function accept(node: DKGAgent, rosterVersion: string, memberAddresses: EvmAddressV1[]): void {
  const { policy, policyDigest, roster } = composeRfc64UnregisteredCatalogAuthorityV1({
    networkId: NETWORK_ID,
    contextGraphId: GRAPH,
    ownerAddress: CURATOR,
    accessPolicy: 1,
    publishPolicy: 0,
    publishAuthorityAccountId: '0',
    memberAddresses,
    rosterVersion,
  });
  node.acceptRfc64CatalogAccessSnapshotV1({ policy, policyDigest, roster });
}

function scopeOf(list: string): AuthorCatalogScopeV1 {
  return {
    networkId: NETWORK_ID,
    contextGraphId: GRAPH,
    governanceChainId: null,
    governanceContractAddress: null,
    ownershipTransitionDigest: null,
    subGraphName: list,
    authorAddress: CURATOR,
    era: '0',
    bucketCount: '1',
  } as AuthorCatalogScopeV1;
}

/** Store the curator's lists at the curator, without telling anyone. */
async function publishLists(curator: DKGAgent): Promise<Rfc64PublicCatalogHeadAnnouncementV1[]> {
  const announcements: Rfc64PublicCatalogHeadAnnouncementV1[] = [];
  for (const list of LISTS) {
    const scope = scopeOf(list);
    const { announcement, headObjectDigest } = await curator.publishAuthorCatalogGenesisV1({
      scope,
      author: {
        address: CURATOR,
        signMessage: (digest: Uint8Array) => CURATOR_WALLET.signMessage(digest),
      },
      peers: [],
      issuedAt: '1773900000000' as TimestampMsV1,
      catalogIssuerDelegationEffectiveAt: '1773899999000' as TimestampMsV1,
      catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
    });
    const catalogScopeDigest = computeAuthorCatalogScopeDigestV1(scope);
    (curator as any).rfc64PersistenceV1.inventory.compareAndSwapAppliedCatalogHeadV1({
      catalogScopeDigest,
      authorAddress: CURATOR,
      expectedCurrentCatalogHeadDigest: null,
      currentCatalogHeadDigest: headObjectDigest,
      appliedInventoryDigest: computeRfc64AppliedInventoryDigestV1({ catalogScopeDigest, rows: [] }),
      catalogVersion: announcement.catalogVersion,
      inventoryRowCount: '0',
    });
    announcements.push(announcement);
  }
  return announcements;
}

describe('a private graph\'s member list', () => {
  it('is read once per exchange while a node joins, whatever the number of peers and pieces', async () => {
    const { chain, start, takeReads } = network();
    const curator = await start('curator', CURATOR);
    const member = await start('member', MEMBER);
    const strangers = await Promise.all([1, 2, 3, 4].map((n) =>
      start(`stranger-${n}`, `0x${String(n + 2).repeat(40)}` as EvmAddressV1)));
    for (const node of [curator, member]) accept(node, '0', [CURATOR, MEMBER]);
    const announcements = await publishLists(curator);
    for (const peer of [...strangers, curator]) {
      await member.node.libp2p.dial(multiaddr(peer.multiaddrs.find((address) => address.includes('/tcp/'))!));
    }
    const askPeers = async () => {
      takeReads('member');
      await member.requestRfc64CatalogHeadReplaysFromConnectedPeersV1(GRAPH);
      await curator.whenRfc64CatalogHeadDeliveryIdleV1();
      await member.whenRfc64PublicCatalogReceiverIdleV1();
      return LISTS.filter((list) => member.readRfc64AppliedCatalogHeadV1({
        catalogScopeDigest: computeAuthorCatalogScopeDigestV1(scopeOf(list)),
        authorAddress: CURATOR,
      }) !== null);
    };

    // The chain that the new member's node asks doesn't name it yet.
    chain.members = [CURATOR];
    expect(await askPeers()).toEqual([]);
    // It is let in with the first question after that.
    chain.members = [CURATOR, MEMBER];
    expect(await askPeers()).toEqual(LISTS);
    // One read for asking all five peers; one each for hearing of a list and for fetching it.
    expect(takeReads('member')).toBe(1 + 2 * announcements.length);
  }, 90_000);

  it('is read once for all the lists that a peer has asked for, and for all the peers of one list', async () => {
    const { agents, start, takeReads } = network();
    const curator = await start('curator', CURATOR);
    accept(curator, '0', [CURATOR, MEMBER]);
    const announcements = await publishLists(curator);
    const members = ['12D3KooWMemberOne', '12D3KooWMemberTwo', '12D3KooWMemberThree'];
    for (const peerId of members) agents.set(peerId, MEMBER);
    agents.set('12D3KooWStranger', '0x3333333333333333333333333333333333333333' as EvmAddressV1);
    const send = vi.spyOn((curator as any).router, 'send').mockResolvedValue(Uint8Array.of(1));
    const told = () => send.mock.calls
      .filter(([, protocol]) => protocol === RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_PROTOCOL_V1)
      .map(([peerId]) => peerId);

    takeReads('curator');
    expect(await curator.reannounceRfc64CatalogHeadsToPeerV1(members[0]!))
      .toMatchObject({ announced: LISTS.length, failed: 0 });
    expect(told()).toEqual(LISTS.map(() => members[0]));
    expect(takeReads('curator')).toBe(1);

    send.mockClear();
    const peers = ['12D3KooWStranger', ...members];
    expect(await curator.announceRfc64PublicCatalogHeadV1({ announcement: announcements[0]!, peers }))
      .toMatchObject({ announcedPeers: members, failedPeers: [{ peerId: '12D3KooWStranger' }] });
    expect(takeReads('curator')).toBe(1);

    send.mockClear();
    curator.deliverRfc64CatalogHeadV1({ announcement: announcements[0]!, peers });
    await curator.whenRfc64CatalogHeadDeliveryIdleV1();
    expect(told().sort()).toEqual([...members].sort());
    expect(takeReads('curator')).toBe(1);
  }, 60_000);

  it('counts as soon as another one is accepted, also between two lists for one peer', async () => {
    const { agents, start } = network();
    const curator = await start('curator', CURATOR);
    accept(curator, '0', [CURATOR, MEMBER]);
    await publishLists(curator);
    const member = '12D3KooWMember';
    agents.set(member, MEMBER);
    const send = vi.spyOn((curator as any).router, 'send').mockResolvedValue(Uint8Array.of(1));

    // The member is removed while the curator tells it of the first list.
    send.mockImplementationOnce(async () => {
      accept(curator, '1', [CURATOR]);
      return Uint8Array.of(1);
    });
    await curator.reannounceRfc64CatalogHeadsToPeerV1(member).catch(() => undefined);
    expect(send).toHaveBeenCalledTimes(1);

    // It is added again.
    send.mockClear();
    accept(curator, '2', [CURATOR, MEMBER]);
    expect(await curator.reannounceRfc64CatalogHeadsToPeerV1(member))
      .toMatchObject({ announced: LISTS.length, failed: 0 });
    expect(send).toHaveBeenCalledTimes(LISTS.length);
  }, 60_000);
});
