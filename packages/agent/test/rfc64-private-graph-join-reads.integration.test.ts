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
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { DKGAgent } from '../src/index.js';
import { computeRfc64AppliedInventoryDigestV1 } from
  '../src/rfc64/public-catalog-inventory-completeness-v1.js';
import {
  RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_PROTOCOL_V1,
  RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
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
/** Each author in a graph has a list of its own; the curator's node holds them all. */
const AUTHORS = [
  CURATOR_WALLET,
  new ethers.Wallet(`0x${'65'.repeat(32)}`),
  new ethers.Wallet(`0x${'66'.repeat(32)}`),
].map((wallet) => ({
  address: wallet.address.toLowerCase() as EvmAddressV1,
  signMessage: (digest: Uint8Array) => wallet.signMessage(digest),
}));
const LISTS = AUTHORS.map(({ address }) => address);
const MEMBERS = [...LISTS, MEMBER];
const harness = createRfc64RolloutAgentHarness();

afterEach(async () => {
  try { await harness.cleanup(); } finally { vi.restoreAllMocks(); }
});

/** Nodes that know which agent a peer is, and a chain that only knows the graph's members. */
function network() {
  const agents = new Map<string, EvmAddressV1>();
  const counts = new Map<string, { asked: number; reads: number }>();
  const chain = { members: MEMBERS };
  async function start(name: string, agentAddress: EvmAddressV1): Promise<DKGAgent> {
    const count = { asked: 0, reads: 0 };
    counts.set(name, count);
    let read: Promise<EvmAddressV1[]> | undefined;
    const node = await harness.startAgent({
      name: `member-list-reads-${name}`,
      config: { rfc64CatalogDeploymentProfile: RFC64_ROLLOUT_DEPLOYMENT },
      beforeStart: (agent) => {
        vi.spyOn(agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
        vi.spyOn(agent.networkAdmissionCoordinator, 'isRejectedPeer').mockReturnValue(false);
        // Only what a test starts is counted, not what a new connection starts by itself.
        vi.spyOn(agent, 'prepareRfc64CatalogConnectionReplayV1').mockReturnValue(null);
        vi.spyOn(agent, 'listLocalAgents').mockReturnValue([
          { agentAddress, name, mode: 'custodial' },
        ] as unknown as ReturnType<DKGAgent['listLocalAgents']>);
        vi.spyOn(agent, 'resolveRfc64CatalogRemoteAgentAddressV1')
          .mockImplementation(async (peerId) => agents.get(peerId) ?? null);
        vi.spyOn(agent, 'isLocalFirstUnregisteredContextGraph').mockResolvedValue(false);
        vi.spyOn(agent, 'hasConfirmedMetaState').mockResolvedValue(true);
        // Questions that come together share one read, as they do on the way to the chain.
        vi.spyOn(agent, 'getMemberRecoveryRosterSource').mockImplementation(() => {
          count.asked += 1;
          read ??= new Promise((resolve) => {
            setTimeout(() => {
              read = undefined;
              count.reads += 1;
              resolve([...chain.members]);
            }, 0);
          });
          return read;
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
    /** How often a node asked for the list since the last call, and in how many reads. */
    takeCount(name: string): { asked: number; reads: number } {
      const count = counts.get(name)!;
      const taken = { ...count };
      Object.assign(count, { asked: 0, reads: 0 });
      return taken;
    },
  };
}

/** Accept the graph's first member list, or a later one, as a node does once it has verified it. */
function accept(node: DKGAgent, rosterVersion: string, memberAddresses: EvmAddressV1[]) {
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
  const input = { policy, policyDigest, roster };
  if (rosterVersion === '0') node.acceptRfc64CatalogAccessSnapshotV1(input);
  else (node as any).rfc64PublicCatalogServiceV1.acceptAuthoritativePolicySnapshot(input);
  return input;
}

function scopeOf(authorAddress: EvmAddressV1): AuthorCatalogScopeV1 {
  return {
    networkId: NETWORK_ID,
    contextGraphId: GRAPH,
    governanceChainId: null,
    governanceContractAddress: null,
    ownershipTransitionDigest: null,
    subGraphName: null,
    authorAddress,
    era: '0',
    bucketCount: '1',
  } as AuthorCatalogScopeV1;
}

/** Store every author's list at the curator, without telling anyone. */
async function storeLists(curator: DKGAgent): Promise<Rfc64PublicCatalogHeadAnnouncementV1[]> {
  const announcements: Rfc64PublicCatalogHeadAnnouncementV1[] = [];
  for (const author of AUTHORS) {
    const scope = scopeOf(author.address);
    const { announcement, headObjectDigest } = await curator.publishAuthorCatalogGenesisV1({
      scope,
      author,
      peers: [],
      issuedAt: '1773900000000' as TimestampMsV1,
      catalogIssuerDelegationEffectiveAt: '1773899999000' as TimestampMsV1,
      catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
    });
    const catalogScopeDigest = computeAuthorCatalogScopeDigestV1(scope);
    (curator as any).rfc64PersistenceV1.inventory.compareAndSwapAppliedCatalogHeadV1({
      catalogScopeDigest,
      authorAddress: author.address,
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
  it('is asked for a few times per list while a node joins, whatever the number of peers and pieces', async () => {
    const { chain, start, takeCount } = network();
    const curator = await start('curator', CURATOR);
    const member = await start('member', MEMBER);
    // Two members that have no lists yet, and two nodes that aren't in the graph.
    const others = await Promise.all([
      start('second-author', LISTS[1]!),
      start('third-author', LISTS[2]!),
    ]);
    const outsiders = await Promise.all(['3', '4'].map((digit) =>
      start(`outsider-${digit}`, `0x${digit.repeat(40)}` as EvmAddressV1)));
    for (const node of [curator, member, ...others]) accept(node, '0', MEMBERS);
    const announcements = await storeLists(curator);
    for (const peer of [...outsiders, ...others, curator]) {
      await member.node.libp2p.dial(multiaddr(peer.multiaddrs.find((address) => address.includes('/tcp/'))!));
    }
    const askPeers = async () => {
      takeCount('member');
      await member.requestRfc64CatalogHeadReplaysFromConnectedPeersV1(GRAPH);
      await curator.whenRfc64CatalogHeadDeliveryIdleV1();
      await member.whenRfc64PublicCatalogReceiverIdleV1();
      return LISTS.filter((authorAddress) => member.readRfc64AppliedCatalogHeadV1({
        catalogScopeDigest: computeAuthorCatalogScopeDigestV1(scopeOf(authorAddress)),
        authorAddress,
      }) !== null);
    };

    // The chain that the new member's node asks doesn't name it yet.
    chain.members = LISTS;
    expect(await askPeers()).toEqual([]);
    // It is let in with the first question after that.
    chain.members = MEMBERS;
    // An answer counts for five seconds. They don't pass here, however slow the machine is.
    vi.spyOn(performance, 'now').mockReturnValue(performance.now());
    expect(await askPeers()).toEqual(LISTS);
    // Two peers are asked for their lists at the same time, the others go by the same answer. Then
    // five times for each list: when the member's node hears of it, before and after it asks for the
    // newest version, when it gets that version's head, and when it fetches the list.
    expect(takeCount('member').asked).toBeLessThanOrEqual(2 + 5 * announcements.length);
  }, 90_000);

  it('is read once for all the lists that a peer has asked for, and for all the peers that one list is announced to', async () => {
    const { agents, start, takeCount } = network();
    const curator = await start('curator', CURATOR);
    const { policyDigest } = accept(curator, '0', MEMBERS);
    const announcements = await storeLists(curator);
    // More than the node tells at the same time: the later ones go by the answer for the first ones.
    const members = Array.from({ length: 20 }, (_, index) => `12D3KooWMember${index}`);
    for (const peerId of members) agents.set(peerId, MEMBER);
    agents.set('12D3KooWOutsider', '0x3333333333333333333333333333333333333333' as EvmAddressV1);
    const send = vi.spyOn((curator as any).router, 'send').mockResolvedValue(Uint8Array.of(1));
    const told = () => send.mock.calls
      .filter(([, protocol]) => protocol === RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_PROTOCOL_V1)
      .map(([peerId]) => peerId);

    // The lists of all graphs, as after a new connection, and those of the graph it asked for.
    for (const requested of [undefined, {
      kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
      networkId: NETWORK_ID,
      contextGraphId: GRAPH,
      policyDigest,
    }]) {
      takeCount('curator');
      send.mockClear();
      expect(await curator.reannounceRfc64CatalogHeadsToPeerV1(members[0]!, requested))
        .toMatchObject({ announced: LISTS.length, failed: 0 });
      expect(told()).toEqual(LISTS.map(() => members[0]));
      expect(takeCount('curator')).toEqual({ asked: 1, reads: 1 });
    }

    send.mockClear();
    const peers = ['12D3KooWOutsider', ...members];
    expect(await curator.announceRfc64PublicCatalogHeadV1({ announcement: announcements[0]!, peers }))
      .toMatchObject({ announcedPeers: members, failedPeers: [{ peerId: '12D3KooWOutsider' }] });
    expect(takeCount('curator').reads).toBe(1);

    send.mockClear();
    curator.deliverRfc64CatalogHeadV1({ announcement: announcements[0]!, peers });
    await curator.whenRfc64CatalogHeadDeliveryIdleV1();
    expect(told().sort()).toEqual([...members].sort());
    // A list that was handed off instead is no exchange: the node asks twice for each member, when
    // it chooses whom to tell and when it tells them. Nothing is asked for the outsider.
    expect(takeCount('curator').asked).toBe(2 * members.length);
  }, 60_000);

  it('counts as soon as another one is accepted, also between two lists for one peer', async () => {
    const { agents, start } = network();
    const curator = await start('curator', CURATOR);
    accept(curator, '0', MEMBERS);
    const announcements = await storeLists(curator);
    const member = '12D3KooWMember';
    agents.set(member, MEMBER);
    const send = vi.spyOn((curator as any).router, 'send').mockResolvedValue(Uint8Array.of(1));

    // The member is removed while the curator tells it of the first list.
    send.mockImplementationOnce(async () => {
      accept(curator, '1', LISTS);
      return Uint8Array.of(1);
    });
    // The peer's answer came after the removal, so the first list counts as failed, too. The others don't go out.
    expect(await curator.reannounceRfc64CatalogHeadsToPeerV1(member)).toMatchObject({ announced: 0, failed: LISTS.length });
    expect(send).toHaveBeenCalledTimes(1);
    expect((await curator.announceRfc64PublicCatalogHeadV1({ announcement: announcements[1]!, peers: [member] })).failedPeers)
      .toMatchObject([{ peerId: member, error: expect.stringContaining('catalog-transport-policy-denied') }]);

    // It is added again.
    send.mockClear();
    accept(curator, '2', MEMBERS);
    expect(await curator.reannounceRfc64CatalogHeadsToPeerV1(member))
      .toMatchObject({ announced: LISTS.length, failed: 0 });
    expect(send).toHaveBeenCalledTimes(LISTS.length);
  }, 60_000);
});
