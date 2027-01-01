// SPDX-License-Identifier: Apache-2.0

/**
 * Before a member shares into a private graph that is not registered, its node
 * asks the graph's owner for the member list, so that a member approved later
 * gets the share too. The store, the metadata projection, the refresh from the
 * owner and the recipient resolution are the real ones; the owner is a list of
 * rows and the transport to it a function.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  DKG_ONTOLOGY,
  type ContextGraphIdV1,
  type EvmAddressV1,
  type NetworkIdV1,
  type OperationContext,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';

import { untilOperationAborted } from '../src/bounded-operation.js';
import { hasActiveApprovedMemberDelegation } from '../src/context-graph-member-proof.js';
import { ContextGraphMetaProjection } from '../src/context-graph-meta-projection.js';
import { runCuratorMetaRefresh, type CuratorMetaRefreshOptions } from '../src/curator-meta-refresh.js';
import { BEFORE_SHARE_REQUEST_LIMIT_MS } from '../src/curator-meta-before-share.js';
import { META_REFRESH_COOLDOWN_MS } from '../src/dkg-agent-constants.js';
import { createListContextGraphsCacheInvalidatingStore } from '../src/dkg-agent-base.js';
import { ContextGraphMethods } from '../src/dkg-agent-context-graph.js';
import { ContextGraphRegistryMethods } from '../src/dkg-agent-cg-registry.js';
import { WorkspaceCryptoMethods } from '../src/dkg-agent-crypto.js';
import { OwnershipMethods } from '../src/dkg-agent-ownership.js';
import { AgentRegistryMethods } from '../src/dkg-agent-registry.js';
import { createProjectionMutationObserver } from '../src/internal/projection-mutation-observer.js';
import {
  SHARE_MEMBER_LIST_FAILED_PAUSE_MS,
  SHARE_MEMBER_LIST_MIN_PAUSE_MS,
  SHARE_MEMBER_LIST_SLOW_MAX_PAUSE_MS,
  SHARE_MEMBER_LIST_SLOW_PAUSE_MS,
  SHARE_MEMBER_LIST_UNCHANGED_PAUSE_MS,
  SHARE_MEMBER_LIST_WAIT_MS,
} from '../src/internal/share-member-list-refresh.js';
import { LocalContextGraphRegistrationStatusStore } from '../src/local-context-graph-registration-status.js';
import { SIGNED_DELEGATION_PREDICATE, signedPeerWalletsOf } from '../src/private-graph-member-proof.js';
import { readPrivateRosterGeneration, RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1 } from '../src/private-roster-version.js';
import { Rfc64CatalogAccessPolicyRegistryV1 } from '../src/rfc64/catalog-access-policy-v1.js';
import { composeRfc64UnregisteredCatalogAuthorityV1 } from '../src/rfc64/release-native-catalog-authority-v1.js';
import { fetchDurableMeta } from '../src/sync/requester/durable-meta-transport.js';
import { signedKeyQuads } from './_helpers/signed-private-keys.js';

const OWNER_PEER = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
const FIRST_PEER = '12D3KooWAbLiM6Xy2TfXtFpUrXqttnTSuctW8Lo1mkauaijsNrWw';
const LATE_PEER = '12D3KooWBzj7Hg2cKCdsKL6QcjC5UbLztKTvzCZQHaT4P4ZyJEAA';
const FOURTH_PEER = '12D3KooWCUmtMdmJuxp2YsJya4JASgt4tf7VeKAFrA4NZ415q2RS';
const [OWNER, FIRST, LATE, FOURTH] = ['a1', 'a2', 'a3', 'a4']
  .map((byte) => new ethers.Wallet(`0x${byte.repeat(32)}`)) as unknown as
  [ethers.HDNodeWallet, ethers.HDNodeWallet, ethers.HDNodeWallet, ethers.HDNodeWallet];
const peerOf = (address: string): string =>
  [OWNER_PEER, FIRST_PEER, LATE_PEER, FOURTH_PEER][[OWNER, FIRST, LATE, FOURTH].findIndex((wallet) => wallet.address === address)]!;
const GRAPH = `${OWNER.address.toLowerCase()}/late-member`;
const META = contextGraphMetaGraphUri(GRAPH);
/** The same graph under a plain name: only its metadata says who owns it. */
const PLAIN_NAME = 'late-member-plain';
const inGraph = (graph: string, rows: readonly Quad[]): Quad[] => rows.map((row) => ({
  ...row, subject: row.subject.replace(GRAPH, graph), graph: row.graph.replace(GRAPH, graph),
}));
const addressesOf = (...wallets: ethers.HDNodeWallet[]) => wallets.map(({ address }) => address).sort();

const rootRow = (predicate: string, object: string): Quad =>
  ({ subject: contextGraphDataGraphUri(GRAPH), predicate, object, graph: META });

/** What a node learns of a member's key from its profile. */
const keyOf = (wallet: ethers.HDNodeWallet): Quad[] =>
  signedKeyQuads(wallet, peerOf(wallet.address));

/** The owner's `_meta` of the graph with these members. */
function ownerRows(members: readonly ethers.HDNodeWallet[], revoked: readonly ethers.HDNodeWallet[] = []): Quad[] {
  return [
    rootRow(DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DKG_CONTEXT_GRAPH),
    rootRow(DKG_ONTOLOGY.DKG_ACCESS_POLICY, '"private"'),
    rootRow(DKG_ONTOLOGY.DKG_CREATOR, `did:dkg:agent:${OWNER_PEER}`),
    rootRow(DKG_ONTOLOGY.DKG_CURATOR, `did:dkg:agent:${OWNER.address}`),
    rootRow(DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, '"unregistered"'),
    ...members.map(({ address }) => rootRow(DKG_ONTOLOGY.DKG_ALLOWED_AGENT, `"${address}"`)),
    ...revoked.map(({ address }) => rootRow(DKG_ONTOLOGY.DKG_REVOKED_AGENT, `"${address}"`)),
    ...members.flatMap(({ address }) => {
      const subject = `did:dkg:agent-delegation:${GRAPH}:${address.toLowerCase()}`;
      return [
        { subject, predicate: DKG_ONTOLOGY.DKG_DELEGATION_AGENT, object: `"${address}"`, graph: META },
        { subject, predicate: DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT, object: '"1"', graph: META },
        { subject, predicate: DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER, object: `"${peerOf(address)}"`, graph: META },
      ];
    }),
  ];
}

const writesOf = (store: TripleStore) => (['insert', 'update', 'replaceSubjectProjection', 'deleteByPattern'] as const)
  .filter((name) => typeof store[name] === 'function').map((name) => vi.spyOn(store, name));

/** The rows with the version the owner gives the member roster. */
const versioned = (rows: readonly Quad[], version: number): Quad[] => [
  ...rows,
  rootRow(RFC64_PRIVATE_ROSTER_VERSION_PREDICATE_V1, `"${version}"^^<http://www.w3.org/2001/XMLSchema#integer>`),
];

const peerRow = (peer: string): Quad => rootRow(DKG_ONTOLOGY.DKG_ALLOWED_PEER, `"${peer}"`);

/** The owner's rows once the graph's registration on the chain has begun, and once it is done. */
const registering = (rows: readonly Quad[], status: 'pending' | 'registered'): Quad[] => [
  ...rows.filter(({ predicate }) => predicate !== DKG_ONTOLOGY.DKG_REGISTRATION_STATUS),
  rootRow(DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, `"${status}"`),
  ...(status === 'registered' ? [rootRow(`${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`, '"7"')] : []),
];

describe('the member list before a share', () => {
  const stores: OxigraphStore[] = [];
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] });
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await Promise.all(stores.splice(0).map((store) => store.close()));
  });

  it.each([DKG_ONTOLOGY.DKG_ALLOWED_AGENT, DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT])(
    'keeps a wallet-only graph using %s free of peer restrictions', async predicate => {
      const rows = ownerRows([OWNER, FIRST, LATE]).map(row =>
        row.predicate === DKG_ONTOLOGY.DKG_ALLOWED_AGENT ? { ...row, predicate } : row);
      const { invite, projection } = await invitationFixture(rows);
      await expect(invite(FIRST_PEER)).rejects.toMatchObject({
        code: 'CONTEXT_GRAPH_WALLET_MEMBERSHIP',
      });
      const persisted = await projection.get(GRAPH);
      expect(persisted.allowedPeers).toEqual([]);
      expect([...persisted.allowedAgents, ...persisted.participantAgents]).toHaveLength(3);
    },
  );

  it('still invites a peer to a public graph with wallet members', async () => {
    const rows = ownerRows([OWNER, FIRST]).map(row =>
      row.predicate === DKG_ONTOLOGY.DKG_ACCESS_POLICY ? { ...row, object: '"public"' } : row);
    const { invite, projection } = await invitationFixture(rows);
    await invite(FIRST_PEER);
    const persisted = await projection.get(GRAPH);
    expect(persisted.allowedPeers).toContain(FIRST_PEER);
  });

  it('keeps the curator when a private graph without wallet members gets its first peer', async () => {
    const { invite, projection } = await invitationFixture(ownerRows([]));
    await invite(FIRST_PEER);
    const persisted = await projection.get(GRAPH);
    expect([...persisted.allowedPeers].sort()).toEqual([OWNER_PEER, FIRST_PEER].sort());
  });

  /** The owner's rows after the owner invited these peers, one after the other, the way its node writes them. */
  async function afterPeerInvitations(rows: readonly Quad[], ...peers: readonly string[]): Promise<Quad[]> {
    const { store, invite } = await invitationFixture(rows);
    for (const peer of peers) await invite(peer);
    return readOwnerRows(store);
  }

  async function invitationFixture(rows: readonly Quad[]) {
    const store = new OxigraphStore();
    stores.push(store);
    await store.insert([...rows]);
    const ownersNode = {
      peerId: OWNER_PEER,
      store,
      log: { info: () => undefined, warn: () => undefined },
      contextGraphExists: async () => true,
      getContextGraphOwner: async () => `did:dkg:agent:${OWNER.address}`,
      assertCallerIsOwner: () => undefined,
      getCgMeta: (id: string) => new ContextGraphMetaProjection(store).get(id),
      getContextGraphAllowedPeers: ContextGraphRegistryMethods.prototype.getContextGraphAllowedPeers,
      invalidateListContextGraphsCache: () => undefined,
      warnIfAllowlistWriteOnPublicCg: async () => undefined,
      upsertContextGraphMember: () => undefined,
    };
    return {
      store,
      projection: new ContextGraphMetaProjection(store),
      invite: (peer: string) => ContextGraphMethods.prototype.inviteToContextGraph.call(ownersNode as never, GRAPH, peer),
    };
  }

  async function readOwnerRows(store: OxigraphStore): Promise<Quad[]> {
    const written = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${META}> { ?s ?p ?o } }`);
    if (written.type !== 'bindings') throw new Error('expected the rows of the owner');
    return written.bindings.map((row) => ({ subject: row['s']!, predicate: row['p']!, object: row['o']!, graph: META }));
  }

  /** The first member's node. It joined when the list was the owner and itself. */
  async function memberNode(keys: readonly ethers.HDNodeWallet[] = [OWNER, FIRST, LATE], graph = GRAPH) {
    const inner = new OxigraphStore();
    stores.push(inner);
    let projection!: ContextGraphMetaProjection;
    const store = createListContextGraphsCacheInvalidatingStore(
      inner, () => undefined, createProjectionMutationObserver(() => projection),
    );
    projection = new ContextGraphMetaProjection(store);
    await store.insert([
      ...inGraph(graph, ownerRows([OWNER, FIRST])),
      ...keys.flatMap(keyOf),
    ]);
    const owner = {
      rows: ownerRows([OWNER, FIRST]),
      /** What the request meets on its way to the owner. */
      transport: async (): Promise<void> => undefined,
    };
    // Like the real one, it stops as soon as its caller gives up.
    const fetchSyncPages = vi.fn(async (...args: unknown[]) => {
      await untilOperationAborted(owner.transport(), (args[7] as { signal?: AbortSignal }).signal);
      return { quads: inGraph(graph, owner.rows), checkpointKey: 'late-member', resumedFromOffset: 0, completed: true };
    });
    /** What this node holds of the graph's metadata. */
    const storedRows = async (): Promise<Quad[]> => {
      const metaGraph = contextGraphMetaGraphUri(graph);
      const rows = await inner.query(`SELECT ?s ?p ?o WHERE { GRAPH <${metaGraph}> { ?s ?p ?o } }`);
      if (rows.type !== 'bindings') throw new Error('expected the stored rows');
      return rows.bindings.map((row) => ({ subject: row['s']!, predicate: row['p']!, object: row['o']!, graph: metaGraph }));
    };
    const host = {
      peerId: FIRST_PEER,
      store,
      contextGraphMetaProjection: projection,
      fetchSyncPages,
      transportKind: 'legacy-unregistered' as string,
      getOwnCgMetaFacts: (id: string) => projection.getOwnMetaFacts(id),
      peerAdvertisesProtocol: async (): Promise<boolean | undefined> => undefined,
      /** Whether the peer proves that it is a node of the owner. */
      askForCuratorNodeProof: vi.fn(async (_peer: string, _graph: string, _signal: AbortSignal) => false),
      ensureAgentsInOnDemandPhonebook: vi.fn(async (_wallets: readonly string[]) => new Set<string>()),
      curatorPeerId: OWNER_PEER,
      metaRefreshTimestamps: new Map<string, number>(),
      node: { libp2p: { getConnections: () => [{ remotePeer: { toString: () => OWNER_PEER } }] } },
      /** Only without a connection to the owner. It gives up with its caller. */
      peerResolver: {
        connect: vi.fn((_peer: string, options: { signal?: AbortSignal }) =>
          untilOperationAborted(new Promise<{ status: string }>(() => undefined), options.signal)),
      },
      runContextGraphSyncWithBackpressure: <T>(
        _ctx: OperationContext, _graph: string, _lane: string, _label: string, work: () => Promise<T>,
      ) => work(),
      oversizeTombstoneLog: { record: () => undefined },
      invalidateListContextGraphsCache: () => undefined,
      subscribedContextGraphs: new Map<string, { onChainId?: string }>([[graph, {}]]),
      localAgents: new Map<string, unknown>([[FIRST.address, {}]]),
      get localApprovedAgentByCG(): Map<string, string> {
        return new Map(host.transportKind === 'approved-private-replica' ? [[graph, FIRST.address.toLowerCase()]] : []);
      },
      getCgMeta: (id: string, options?: { signal?: AbortSignal }) => projection.get(id, options),
      getContextGraphCurator: OwnershipMethods.prototype.getContextGraphCurator,
      getContextGraphCreator: OwnershipMethods.prototype.getContextGraphCreator,
      getContextGraphOwner: OwnershipMethods.prototype.getContextGraphOwner,
      isCuratorOf: AgentRegistryMethods.prototype.isCuratorOf,
      syncCheckpoints: new Map<string, number>(),
      log: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
      loadSwmSenderKeyState: async () => undefined,
      isPrivateContextGraph: async () => true,
      resolveCuratorPeerId: async () => host.curatorPeerId,
      refreshMetaFromCurator: (id: string, options: CuratorMetaRefreshOptions) =>
        runCuratorMetaRefresh(host, id, options),
      // As the real one decides: a graph bound to the chain takes its members from there, and an
      // approved member may share while its copy proves its approval, calls the graph unregistered
      // and allows its peer.
      resolveSwmTransportAuthority: vi.fn(async () => {
        if (host.transportKind === 'plaintext') return { kind: 'plaintext' };
        if (host.transportKind === 'private-roster') {
          return { kind: 'private-roster', participantAgents: addressesOf(OWNER, FIRST) };
        }
        if (host.subscribedContextGraphs.get(graph)?.onChainId !== undefined) {
          return { kind: 'private-roster', participantAgents: addressesOf(OWNER, FIRST, LATE) };
        }
        if (host.transportKind === 'legacy-unregistered') return { kind: 'legacy-unregistered' };
        const { allowedPeers } = await projection.get(graph);
        const status = await new LocalContextGraphRegistrationStatusStore({
          store, markProjectionDirty: () => undefined,
        }).read(graph);
        const isApproved = hasActiveApprovedMemberDelegation(
          graph, await storedRows(), { approvedAgentAddress: FIRST.address, expectedDelegateePeerId: host.peerId },
        );
        return isApproved && status === 'unregistered' && (allowedPeers.length === 0 || allowedPeers.includes(host.peerId))
          ? { kind: 'approved-private-replica', allowedPeers }
          : { kind: 'unavailable', reason: 'finalized-name-absence-unaccepted', detail: 'no current proof' };
      }),
      getContextGraphAllowedPeers: async () => null,
      resolveWorkspaceAgentRecipientsForCurrentAuthority:
        WorkspaceCryptoMethods.prototype.resolveWorkspaceAgentRecipientsForCurrentAuthority,
    };
    // The owner's wallet has signed a sync request on that peer, so nobody has to ask for a proof.
    signedPeerWalletsOf(host).note(graph, OWNER_PEER, OWNER.address);
    /** The agents a share made now is encrypted for and sent to. */
    const share = async (): Promise<string[]> => {
      const { recipients } = await WorkspaceCryptoMethods.prototype.resolveWorkspaceRecipientsGated
        .call(host as never, { contextGraphId: graph });
      return [...new Set(recipients.map(({ agentAddress }) => ethers.getAddress(agentAddress)))].sort();
    };
    return { host, owner, share, store, storedRows, requests: () => fetchSyncPages.mock.calls.length };
  }

  /** Whether `work` settles without the clock moving. */
  async function settlesAtOnce(work: Promise<unknown>): Promise<boolean> {
    let settled = false;
    void work.finally(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(0);
    for (let turn = 0; turn < 50 && !settled; turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
    return settled;
  }

  it.each(['legacy-unregistered', 'approved-private-replica'])(
    'sends a share to a member approved after this one, right after another refresh (%s)', async (kind) => {
      const { host, owner, share } = await memberNode();
      host.transportKind = kind;
      host.metaRefreshTimestamps.set(GRAPH, Date.now());
      owner.rows = ownerRows([OWNER, FIRST, LATE]);

      expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
    },
  );

  describe('from a peer that has not shown yet that it is a node of the owner', () => {
    const unshownPeer = async () => {
      const node = await memberNode();
      signedPeerWalletsOf(node.host).note(GRAPH, OWNER_PEER, FIRST.address);
      node.owner.rows = ownerRows([OWNER, FIRST, LATE]);
      return node;
    };

    it('takes the list once the peer proves it, and shares with the list this node has until then', async () => {
      const { host, share, storedRows } = await unshownPeer();
      const before = await storedRows();
      for (let turn = 0; turn < 3; turn += 1) {
        expect(await share()).toEqual(addressesOf(OWNER, FIRST));
        vi.advanceTimersByTime(SHARE_MEMBER_LIST_FAILED_PAUSE_MS);
      }
      expect(await storedRows()).toEqual(before);
      expect(host.askForCuratorNodeProof).toHaveBeenCalledTimes(3);
      expect(host.askForCuratorNodeProof).toHaveBeenLastCalledWith(OWNER_PEER, GRAPH, expect.any(AbortSignal));
      expect(host.log.info.mock.calls.filter(([, message]) => String(message).includes('has not shown')), 'one line').toHaveLength(1);

      host.askForCuratorNodeProof.mockResolvedValue(true);
      expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
      vi.advanceTimersByTime(SHARE_MEMBER_LIST_MIN_PAUSE_MS);
      await share();
      expect(host.askForCuratorNodeProof, 'the proof still holds').toHaveBeenCalledTimes(4);
    });

    it('asks a peer that does not support the question nothing, and the share waits for nothing', async () => {
      const { host, owner, share } = await unshownPeer();
      host.peerAdvertisesProtocol = async () => false;
      owner.transport = () => new Promise(() => undefined);
      const waiting = share();
      expect(await settlesAtOnce(waiting)).toBe(true);
      expect(await waiting).toEqual(addressesOf(OWNER, FIRST));
      expect(host.askForCuratorNodeProof).not.toHaveBeenCalled();
    });

    it('asks for the proof beside the list, and waits no longer than for the list when it is silent', async () => {
      const { host, share, requests } = await unshownPeer();
      host.askForCuratorNodeProof.mockImplementation((_peer, _graph, signal) => (
        untilOperationAborted(new Promise<boolean>(() => undefined), signal)));
      const waiting = share();
      await vi.waitFor(() => {
        expect(host.askForCuratorNodeProof).toHaveBeenCalledTimes(1);
        expect(requests()).toBe(1);
      });
      await vi.advanceTimersByTimeAsync(SHARE_MEMBER_LIST_WAIT_MS);
      expect(await waiting).toEqual(addressesOf(OWNER, FIRST));
      await vi.advanceTimersByTimeAsync(BEFORE_SHARE_REQUEST_LIMIT_MS);
      expect(await settlesAtOnce(share()), 'no share waits again in the pause').toBe(true);
      expect(requests()).toBe(1);
    });

    it('leaves the other refreshes as they are', async () => {
      const { host } = await unshownPeer();
      expect(await host.refreshMetaFromCurator(GRAPH, {})).toBe(true);
      expect(host.askForCuratorNodeProof).not.toHaveBeenCalled();
      expect((await host.getCgMeta(GRAPH)).allowedAgents).toContain(LATE.address);
    });
  });

  it('leaves the pause of the other refreshes alone, so an unknown author is still looked up at once', async () => {
    const { host, owner, share, requests } = await memberNode();
    expect(await share()).toEqual(addressesOf(OWNER, FIRST));
    owner.rows = ownerRows([OWNER, FIRST, LATE]);
    expect(await host.refreshMetaFromCurator(GRAPH, {})).toBe(true);
    expect(requests()).toBe(2);
    expect(await host.refreshMetaFromCurator(GRAPH, {}), 'these keep their own pause').toBe(false);
    vi.advanceTimersByTime(META_REFRESH_COOLDOWN_MS);
    expect(await host.refreshMetaFromCurator(GRAPH, {})).toBe(true);
  });

  it('asks once for fifty shares at a time, and again only after the pause', async () => {
    const { owner, share, requests } = await memberNode();
    let answer!: () => void;
    owner.transport = () => new Promise((resolve) => { answer = resolve; });
    owner.rows = ownerRows([OWNER, FIRST, LATE]);
    const shares = Array.from({ length: 50 }, share);
    await vi.waitFor(() => expect(requests()).toBe(1));
    answer();
    for (const recipients of await Promise.all(shares)) expect(recipients).toEqual(addressesOf(OWNER, FIRST, LATE));

    expect(await settlesAtOnce(share()), 'a share in the pause waits for nothing').toBe(true);
    expect(requests()).toBe(1);
    owner.transport = async () => undefined;
    vi.advanceTimersByTime(SHARE_MEMBER_LIST_MIN_PAUSE_MS);
    await share();
    expect(requests()).toBe(2);
  });

  it('sends the share with the list it has when the owner does not answer in time, and uses a late answer', async () => {
    const { owner, share, requests } = await memberNode();
    let answer!: () => void;
    owner.transport = () => new Promise((resolve) => { answer = resolve; });
    owner.rows = ownerRows([OWNER, FIRST, LATE]);
    const first = share();
    await vi.waitFor(() => expect(requests()).toBe(1));
    await vi.advanceTimersByTimeAsync(SHARE_MEMBER_LIST_WAIT_MS - 500);
    const second = share();
    expect(await settlesAtOnce(Promise.race([first, second])), 'both still wait').toBe(false);
    await vi.advanceTimersByTimeAsync(500);
    expect(await first).toEqual(addressesOf(OWNER, FIRST));
    expect(await second, 'no longer than the first').toEqual(addressesOf(OWNER, FIRST));
    expect(await settlesAtOnce(share()), 'the wait is over for every later share').toBe(true);

    answer();
    await vi.waitFor(async () => expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE)));
    expect(requests()).toBe(1);
  });

  it('makes no share wait again while the owner is offline, until the longer pause is over', async () => {
    const { owner, share, requests } = await memberNode();
    owner.transport = () => new Promise((_resolve, reject) => { setTimeout(() => reject(new Error('dial failed')), 2_000); });
    const first = share();
    await vi.waitFor(() => expect(requests()).toBe(1));
    await vi.advanceTimersByTimeAsync(SHARE_MEMBER_LIST_WAIT_MS);
    expect(await first).toEqual(addressesOf(OWNER, FIRST));
    await vi.advanceTimersByTimeAsync(2_000 - SHARE_MEMBER_LIST_WAIT_MS);
    await vi.advanceTimersByTimeAsync(SHARE_MEMBER_LIST_FAILED_PAUSE_MS - 1_000);
    expect(await settlesAtOnce(share())).toBe(true);
    expect(requests()).toBe(1);

    owner.transport = async () => undefined;
    owner.rows = ownerRows([OWNER, FIRST, LATE]);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
    expect(requests()).toBe(2);
  });

  it('logs an owner that cannot be asked, or whose answer is not taken, once an hour and at each change', async () => {
    const { host, owner, share } = await memberNode();
    const lines = (level: 'warn' | 'info', text: string) => host.log[level].mock.calls
      .filter(([, message]: [unknown, string]) => message.includes(text)).length;
    const shares = async (count: number) => {
      for (let turn = 0; turn < count; turn += 1) {
        await share();
        vi.advanceTimersByTime(SHARE_MEMBER_LIST_UNCHANGED_PAUSE_MS);
      }
    };
    const refresh = host.refreshMetaFromCurator;
    const failing = vi.fn(async () => { throw new Error('no route'); });
    host.refreshMetaFromCurator = failing;
    await shares(3);
    expect(failing).toHaveBeenCalledTimes(3);
    expect(lines('warn', 'Could not ask the owner')).toBe(1);

    host.refreshMetaFromCurator = refresh;
    owner.rows = ownerRows([OWNER]);
    await shares(3);
    expect(lines('info', 'stays as it is before a share')).toBe(1);
    owner.rows = ownerRows([OWNER], [FIRST]);
    await shares(2);
    expect(lines('info', 'stays as it is before a share')).toBe(2);
    vi.advanceTimersByTime(60 * 60_000);
    await shares(2);
    expect(lines('info', 'stays as it is before a share')).toBe(3);
  });

  it('no longer sends to a removed member', async () => {
    const { owner, share } = await memberNode();
    owner.rows = ownerRows([OWNER, FIRST, LATE]);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));

    // The owner writes the revocation first and takes the member off the list after it.
    for (const rows of [ownerRows([OWNER, FIRST, LATE], [LATE]), ownerRows([OWNER, FIRST], [LATE])]) {
      owner.rows = rows;
      vi.advanceTimersByTime(SHARE_MEMBER_LIST_MIN_PAUSE_MS);
      expect(await share()).toEqual(addressesOf(OWNER, FIRST));
    }
  });

  /** The refreshes that other callers start, past their own pause. */
  const ordinaryRefresh = (host: { refreshMetaFromCurator(graph: string, options: CuratorMetaRefreshOptions): Promise<boolean> }) =>
    host.refreshMetaFromCurator(GRAPH, { force: true });

  it('shares with the others while the key of a new member is missing, and with it once the key is here', async () => {
    const { host, owner, share, store, requests } = await memberNode([OWNER, FIRST]);
    owner.rows = ownerRows([OWNER, FIRST, LATE]);
    for (const asked of [1, 2]) {
      expect(await share()).toEqual(addressesOf(OWNER, FIRST));
      expect(requests()).toBe(asked);
      vi.advanceTimersByTime(SHARE_MEMBER_LIST_UNCHANGED_PAUSE_MS);
    }
    const held = await store.query(`SELECT ?s ?o WHERE { GRAPH <${META}> { ?s ?p ?o } }`);
    expect(JSON.stringify(held).toLowerCase(), 'neither its member row nor its delegation is stored')
      .not.toContain(LATE.address.slice(2).toLowerCase());
    // The share itself never asked for the key: it did not wait for it.
    expect(host.ensureAgentsInOnDemandPhonebook.mock.calls).toEqual([
      [[LATE.address.toLowerCase()]], [[LATE.address.toLowerCase()]],
    ]);
    expect(host.log.warn.mock.calls.filter(([, message]) => String(message).includes('new member')), 'one warning')
      .toHaveLength(1);

    await store.insert(keyOf(LATE));
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
  });

  it('leaves out a new member whose key no allowed peer advertises, and adds it with its peer', async () => {
    const { host, owner, share } = await memberNode();
    host.transportKind = 'approved-private-replica';
    owner.rows = [...ownerRows([OWNER, FIRST, LATE]), ...[OWNER_PEER, FIRST_PEER].map(peerRow)];
    expect(await share()).toEqual(addressesOf(OWNER, FIRST));

    owner.rows = [...owner.rows, peerRow(LATE_PEER)];
    vi.advanceTimersByTime(SHARE_MEMBER_LIST_MIN_PAUSE_MS);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
  });

  it.each([
    ['this node\'s own', LATE_PEER, FIRST_PEER],
    ['another member\'s', FIRST_PEER, LATE_PEER],
  ])('still reaches every member when the owner\'s existing node list leaves out %s peer', async (_whose, invited, leftOut) => {
    const { host, owner, share } = await memberNode();
    host.transportKind = 'approved-private-replica';
    owner.rows = ownerRows([OWNER, FIRST, LATE]);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));

    owner.rows = await afterPeerInvitations([...ownerRows([OWNER, FIRST, LATE]), peerRow(OWNER_PEER)], invited);
    expect(owner.rows.filter(({ predicate }) => predicate === DKG_ONTOLOGY.DKG_ALLOWED_PEER).map(({ object }) => object).sort())
      .toEqual([`"${OWNER_PEER}"`, `"${invited}"`].sort());
    vi.advanceTimersByTime(SHARE_MEMBER_LIST_MIN_PAUSE_MS);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
    expect((await host.getCgMeta(GRAPH)).allowedPeers).toEqual([]);

    // With everybody invited nobody loses anything, and the answer is taken.
    owner.rows = await afterPeerInvitations([...ownerRows([OWNER, FIRST, LATE]), peerRow(OWNER_PEER)], invited, leftOut);
    vi.advanceTimersByTime(SHARE_MEMBER_LIST_UNCHANGED_PAUSE_MS);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
    expect([...(await host.getCgMeta(GRAPH)).allowedPeers].sort()).toEqual([OWNER_PEER, FIRST_PEER, LATE_PEER].sort());
  });

  it('waits with a new member who comes together with such a list of allowed peers', async () => {
    const { host, owner, share } = await memberNode();
    host.transportKind = 'approved-private-replica';
    owner.rows = await afterPeerInvitations([...ownerRows([OWNER, FIRST, LATE]), peerRow(OWNER_PEER)], LATE_PEER);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST));
    owner.rows = await afterPeerInvitations([...ownerRows([OWNER, FIRST, LATE]), peerRow(OWNER_PEER)], LATE_PEER, FIRST_PEER);
    vi.advanceTimersByTime(SHARE_MEMBER_LIST_MIN_PAUSE_MS);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
  });

  it('takes the allowed peers when only a removed member would lose its way', async () => {
    const { host, owner, share } = await memberNode();
    host.transportKind = 'approved-private-replica';
    owner.rows = ownerRows([OWNER, FIRST, LATE]);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
    owner.rows = await afterPeerInvitations([...ownerRows([OWNER, FIRST], [LATE]), peerRow(OWNER_PEER)], FIRST_PEER);
    vi.advanceTimersByTime(SHARE_MEMBER_LIST_MIN_PAUSE_MS);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST));
    expect([...(await host.getCgMeta(GRAPH)).allowedPeers].sort()).toEqual([OWNER_PEER, FIRST_PEER].sort());
  });

  it.each(['pending', 'registered'] as const)(
    'shares on when the owner\'s answer says that the graph\'s registration is %s, which another refresh stores', async (status) => {
      const { host, owner, share, store } = await memberNode();
      host.transportKind = 'approved-private-replica';
      const storedStatus = () => new LocalContextGraphRegistrationStatusStore({
        store, markProjectionDirty: () => undefined,
      }).read(GRAPH);
      owner.rows = registering(ownerRows([OWNER, FIRST, LATE]), status);
      expect(await share()).toEqual(addressesOf(OWNER, FIRST));
      expect(await storedStatus()).toBe('unregistered');
      expect(host.subscribedContextGraphs.get(GRAPH)?.onChainId).toBeUndefined();

      expect(await ordinaryRefresh(host)).toBe(true);
      expect(await storedStatus()).toBe(status);
      expect(host.subscribedContextGraphs.get(GRAPH)?.onChainId).toBe(status === 'registered' ? '7' : undefined);
    },
  );

  it('takes an answer whole or not at all: one new member without a key keeps the other one waiting', async () => {
    const { owner, share, store, storedRows } = await memberNode();
    const before = await storedRows();
    owner.rows = ownerRows([OWNER, FIRST, LATE, FOURTH]);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST));
    expect(await storedRows()).toEqual(before);

    await store.insert(keyOf(FOURTH));
    vi.advanceTimersByTime(SHARE_MEMBER_LIST_MIN_PAUSE_MS);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE, FOURTH));
    const key = (row: Quad) => `${row.subject} ${row.predicate} ${row.object}`;
    expect((await storedRows()).map(key).sort()).toEqual(owner.rows.map(key).sort());
  });

  it.each([
    ['no members', ownerRows([])],
    ['the owner alone', ownerRows([OWNER])],
    ['a member missing without a removal', ownerRows([OWNER, FIRST])],
    ['this node\'s own member removed', ownerRows([OWNER, LATE], [FIRST])],
  ].flatMap(([what, rows]) => ['legacy-unregistered', 'approved-private-replica'].map((kind) => [what, kind, rows] as const)))(
    'shares with the list it has when the owner\'s answer names %s (%s)', async (_what, kind, rows) => {
      const { host, owner, share, storedRows } = await memberNode();
      host.transportKind = kind;
      owner.rows = ownerRows([OWNER, FIRST, LATE]);
      expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
      const before = await storedRows();

      owner.rows = rows as Quad[];
      vi.advanceTimersByTime(SHARE_MEMBER_LIST_MIN_PAUSE_MS);
      expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
      expect(await storedRows()).toEqual(before);
    },
  );

  const listed = (address: string) => ({ predicate, object }: Quad) =>
    predicate === DKG_ONTOLOGY.DKG_ALLOWED_AGENT && object === `"${address}"`;
  it.each([
    ['writes the addresses in lower case', (row: Quad) => (row.predicate === DKG_ONTOLOGY.DKG_ALLOWED_AGENT
      ? { ...row, object: row.object.toLowerCase() } : row)],
    ['lists a member who stays as a participant', (row: Quad) => (listed(OWNER.address)(row)
      ? { ...row, predicate: DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT } : row)],
  ])('recognises the members it has when the answer %s', async (_how, change) => {
    const { host, owner, share } = await memberNode();
    host.transportKind = 'approved-private-replica';
    owner.rows = ownerRows([OWNER, FIRST, LATE]).map(change);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
  });

  it('leaves an answer in which this node would lose its approval', async () => {
    const isOwnDelegation = ({ subject }: Quad) => subject.endsWith(`:${FIRST.address.toLowerCase()}`);
    for (const change of [
      // The proof of an approval needs the member among the allowed agents.
      (row: Quad) => (listed(FIRST.address)(row) ? { ...row, predicate: DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT } : row),
      // The same agent was approved again on another node.
      (row: Quad) => (isOwnDelegation(row) && row.predicate === DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER
        ? { ...row, object: `"${FOURTH_PEER}"` } : row),
    ]) {
      const { host, owner, share } = await memberNode();
      host.transportKind = 'approved-private-replica';
      owner.rows = ownerRows([OWNER, FIRST, LATE]).map(change);
      expect(await share()).toEqual(addressesOf(OWNER, FIRST));
    }
  });

  it('takes the changed delegation of a member who stays', async () => {
    const { host, owner, share, storedRows } = await memberNode();
    host.transportKind = 'approved-private-replica';
    const changed = (row: Quad) => row.subject.endsWith(`:${OWNER.address.toLowerCase()}`)
      && row.predicate === DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT;
    owner.rows = ownerRows([OWNER, FIRST, LATE]).map((row) => (changed(row) ? { ...row, object: '"2"' } : row));
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
    expect((await storedRows()).filter(changed).map(({ object }) => object)).toEqual(['"2"']);
  });

  it('never leaves a member list that the registry of accepted rosters refuses', async () => {
    const { host, owner, share, store } = await memberNode();
    host.transportKind = 'approved-private-replica';
    const registry = new Rfc64CatalogAccessPolicyRegistryV1({
      localAgentAddress: FIRST.address.toLowerCase() as EvmAddressV1,
      resolveRemoteAgentAddress: async () => null,
    });
    /** Accepts the roster of the stored rows, as the refresh of the authority does. It throws when that is refused. */
    const acceptStoredRoster = async (): Promise<string[]> => {
      const meta = await host.getCgMeta(GRAPH);
      const revoked = new Set(meta.revokedAgents.map((address) => address.toLowerCase()));
      const { policy, policyDigest, roster } = composeRfc64UnregisteredCatalogAuthorityV1({
        networkId: 'otp:31337' as NetworkIdV1,
        contextGraphId: GRAPH as ContextGraphIdV1,
        ownerAddress: OWNER.address.toLowerCase() as EvmAddressV1,
        accessPolicy: 1,
        publishPolicy: 0,
        publishAuthorityAccountId: '0',
        memberAddresses: [...meta.allowedAgents, ...meta.participantAgents]
          .map((address) => address.toLowerCase())
          .filter((address) => !revoked.has(address)) as EvmAddressV1[],
        rosterVersion: await readPrivateRosterGeneration(store, GRAPH),
      });
      return registry.acceptAuthoritativeCurrent({ policy, policyDigest, roster })
        .roster!.members.map(({ agentAddress }) => ethers.getAddress(agentAddress)).sort();
    };

    for (const [rows, expected] of [
      [versioned(ownerRows([OWNER, FIRST]), 10), [OWNER, FIRST]],
      // The owner writes the new member first and raises the version after it.
      [versioned(ownerRows([OWNER, FIRST, LATE]), 10), [OWNER, FIRST]],
      [versioned(ownerRows([OWNER, FIRST, LATE]), 11), [OWNER, FIRST, LATE]],
      // An older answer.
      [versioned(ownerRows([OWNER, FIRST, LATE]), 10), [OWNER, FIRST, LATE]],
      [versioned(ownerRows([OWNER, FIRST], [LATE]), 12), [OWNER, FIRST]],
    ] as const) {
      owner.rows = rows;
      vi.advanceTimersByTime(SHARE_MEMBER_LIST_UNCHANGED_PAUSE_MS);
      expect(await share()).toEqual(addressesOf(...expected));
      expect(await acceptStoredRoster()).toEqual(addressesOf(...expected));
    }
  });

  it('keeps a removed member off the list when an older list row arrives with a sync', async () => {
    const { owner, share, store, requests } = await memberNode();
    owner.rows = ownerRows([OWNER, FIRST, LATE]);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
    owner.rows = ownerRows([OWNER, FIRST], [LATE]);
    vi.advanceTimersByTime(SHARE_MEMBER_LIST_MIN_PAUSE_MS);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST));

    await store.insert([rootRow(DKG_ONTOLOGY.DKG_ALLOWED_AGENT, `"${LATE.address}"`)]);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST));
    expect(requests(), 'without asking the owner again').toBe(2);
  });

  it.each(['a share', 'another refresh'])('keeps a stored removal when %s brings a newer list that has the member again', async (who) => {
    const { host, owner, share, storedRows } = await memberNode();
    owner.rows = versioned(ownerRows([OWNER, FIRST], [LATE]), 10);
    expect(await ordinaryRefresh(host)).toBe(true);

    owner.rows = versioned(ownerRows([OWNER, FIRST, LATE]), 11);
    if (who === 'another refresh') expect(await ordinaryRefresh(host)).toBe(true);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST));
    const rows = await storedRows();
    expect(await readPrivateRosterGeneration(host.store, GRAPH), 'the newer list is stored').toBe('11');
    expect(rows.filter(({ predicate }) => predicate === DKG_ONTOLOGY.DKG_REVOKED_AGENT).map(({ object }) => object))
      .toEqual([`"${LATE.address}"`]);
  });

  /** When the owner's node removed the late member and took it back, as that node states it. */
  const atTime = (name: 'revokedAgentAt' | 'readmittedAgentAt', atMs: number): Quad =>
    rootRow(`https://dkg.network/ontology#${name}`, `"${LATE.address.toLowerCase()} ${atMs}"`);

  it.each([['here', [OWNER, FIRST, LATE]], ['missing', [OWNER, FIRST]]] as const)(
    'shares with a member who is invited again, once its key is here, when the key is %s', async (_where, keys) => {
      const { host, owner, share, store } = await memberNode(keys);
      const at = Date.now();
      owner.rows = versioned([...ownerRows([OWNER, FIRST], [LATE]), atTime('revokedAgentAt', at)], 10);
      expect(await ordinaryRefresh(host)).toBe(true);
      expect(await share()).toEqual(addressesOf(OWNER, FIRST));

      owner.rows = versioned([...ownerRows([OWNER, FIRST, LATE]), atTime('readmittedAgentAt', at + 1)], 11);
      vi.advanceTimersByTime(SHARE_MEMBER_LIST_UNCHANGED_PAUSE_MS);
      if (keys.length === 2) {
        expect(await share()).toEqual(addressesOf(OWNER, FIRST));
        expect(host.ensureAgentsInOnDemandPhonebook.mock.calls).toEqual([[[LATE.address.toLowerCase()]]]);
        await store.insert(keyOf(LATE));
        vi.advanceTimersByTime(SHARE_MEMBER_LIST_UNCHANGED_PAUSE_MS);
      }
      expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
    },
  );

  it('takes in an invitation that is all that is new in the answer, once', async () => {
    const { host, owner, share, store } = await memberNode();
    const at = Date.now();
    owner.rows = versioned(ownerRows([OWNER, FIRST, LATE]), 10);
    expect(await ordinaryRefresh(host)).toBe(true);
    owner.rows = [...owner.rows, atTime('readmittedAgentAt', at)];
    const writes = writesOf(store);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
    expect(writes.flatMap(({ mock }) => mock.calls)).not.toEqual([]);

    writes.forEach((write) => write.mockClear());
    vi.advanceTimersByTime(SHARE_MEMBER_LIST_UNCHANGED_PAUSE_MS);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
    expect(writes.flatMap(({ mock }) => mock.calls)).toEqual([]);
  });

  it('writes nothing for an answer that lacks a removal with its time, or that names an older one', async () => {
    const { host, owner, share, store } = await memberNode();
    const at = Date.now();
    const [removal, removedAt] = [rootRow(DKG_ONTOLOGY.DKG_REVOKED_AGENT, `"${LATE.address}"`), atTime('revokedAgentAt', at)];
    owner.rows = versioned(ownerRows([OWNER, FIRST]), 10);
    expect(await ordinaryRefresh(host)).toBe(true);
    await store.insert([removal, removedAt]);
    const writes = writesOf(store);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST));
    expect(writes.flatMap(({ mock }) => mock.calls), 'the owner has not heard of the removal').toEqual([]);

    owner.rows = versioned([...ownerRows([OWNER, FIRST, LATE]), atTime('readmittedAgentAt', at + 1)], 11);
    expect(await ordinaryRefresh(host)).toBe(true);
    // Another node of the owner that has not heard of the invitation.
    owner.rows = [...owner.rows, removal, removedAt];
    writes.forEach((write) => write.mockClear());
    vi.advanceTimersByTime(SHARE_MEMBER_LIST_UNCHANGED_PAUSE_MS);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
    expect(writes.flatMap(({ mock }) => mock.calls), 'the removal is older').toEqual([]);
  });

  it('keeps a removal that the answer does not name, as long as the agent is not listed', async () => {
    const { owner, share, store } = await memberNode();
    await store.insert([
      rootRow(DKG_ONTOLOGY.DKG_ALLOWED_AGENT, `"${LATE.address}"`),
      rootRow(DKG_ONTOLOGY.DKG_REVOKED_AGENT, `"${LATE.address}"`),
    ]);
    owner.rows = ownerRows([OWNER, FIRST]);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST));
    await store.insert([rootRow(DKG_ONTOLOGY.DKG_ALLOWED_AGENT, `"${LATE.address}"`)]);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST));
  });

  it('stores a removal when nothing else of the list changed', async () => {
    const { owner, share, store } = await memberNode();
    owner.rows = ownerRows([OWNER, FIRST], [LATE]);
    await share();
    const stored = await store.query(
      `ASK { GRAPH <${META}> { ?graph <${DKG_ONTOLOGY.DKG_REVOKED_AGENT}> "${LATE.address}" } }`,
    );
    expect(stored).toMatchObject({ type: 'boolean', value: true });
  });

  it.each([['its id', GRAPH], ['its metadata', PLAIN_NAME]])(
    'uses the list it has on every node of the owner, whom the graph names in %s', async (_where, graph) => {
      const { host, owner, share, store, requests } = await memberNode(undefined, graph);
      // The graph's home is another node of the owner's (`OWNER_PEER`), and still lists the member removed here.
      host.localAgents.set(OWNER.address, {});
      await store.insert(inGraph(graph, [rootRow(DKG_ONTOLOGY.DKG_REVOKED_AGENT, `"${LATE.address}"`)]));
      owner.rows = ownerRows([OWNER, FIRST, LATE]);
      expect(await share()).toEqual(addressesOf(OWNER, FIRST));
      expect(requests()).toBe(0);
      const kept = await store.query(
        `ASK { GRAPH <${contextGraphMetaGraphUri(graph)}> { ?graph <${DKG_ONTOLOGY.DKG_REVOKED_AGENT}> "${LATE.address}" } }`,
      );
      expect(kept).toMatchObject({ type: 'boolean', value: true });

      // Without the owner's agent the same node asks.
      host.localAgents.delete(OWNER.address);
      vi.advanceTimersByTime(SHARE_MEMBER_LIST_FAILED_PAUSE_MS);
      await share();
      expect(requests()).toBe(1);
    },
  );

  it('gives up a slow request at its limit, lets the other refreshes go on, and pauses longer', async () => {
    const { host, owner, share, requests } = await memberNode();
    owner.transport = () => new Promise(() => undefined);
    owner.rows = ownerRows([OWNER, FIRST, LATE]);
    const first = share();
    await vi.waitFor(() => expect(requests()).toBe(1));
    const other = host.refreshMetaFromCurator(GRAPH, {});
    await vi.advanceTimersByTimeAsync(SHARE_MEMBER_LIST_WAIT_MS);
    expect(await first).toEqual(addressesOf(OWNER, FIRST));
    expect(requests(), 'the other one waits its turn').toBe(1);

    owner.transport = async () => undefined;
    owner.rows = ownerRows([OWNER, FIRST]);
    await vi.advanceTimersByTimeAsync(BEFORE_SHARE_REQUEST_LIMIT_MS - SHARE_MEMBER_LIST_WAIT_MS);
    expect(await other).toBe(true);
    expect(requests()).toBe(2);
    await vi.advanceTimersByTimeAsync(SHARE_MEMBER_LIST_SLOW_PAUSE_MS - 1_000);
    await share();
    expect(requests(), 'still in the longer pause').toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    await share();
    expect(requests()).toBe(3);
  });

  it('asks a reached owner whose answers take too long less and less often, and often again after an answer', async () => {
    const { owner, share, requests } = await memberNode();
    const minute = 60_000;
    let asked = 0;
    const askInVain = async (pause: number) => {
      owner.transport = () => new Promise(() => undefined);
      const waiting = share();
      asked += 1;
      await vi.waitFor(() => expect(requests()).toBe(asked));
      await vi.advanceTimersByTimeAsync(BEFORE_SHARE_REQUEST_LIMIT_MS);
      expect(await waiting).toEqual(addressesOf(OWNER, FIRST));
      await vi.advanceTimersByTimeAsync(pause - 1_000);
      await share();
      expect(requests(), `in the pause of ${pause / minute} minutes`).toBe(asked);
      await vi.advanceTimersByTimeAsync(1_000);
    };
    for (const pause of [2 * minute, 6 * minute, 18 * minute, 30 * minute, 30 * minute]) await askInVain(pause);
    expect(SHARE_MEMBER_LIST_SLOW_MAX_PAUSE_MS).toBe(30 * minute);

    owner.transport = async () => undefined;
    await share();
    asked += 1;
    expect(requests()).toBe(asked);
    await vi.advanceTimersByTimeAsync(SHARE_MEMBER_LIST_UNCHANGED_PAUSE_MS);
    await askInVain(SHARE_MEMBER_LIST_SLOW_PAUSE_MS);
  });

  it.each([['all', 60_000], ['most', 3_000]])(
    'does not count a lookup that waited for its turn for %s of its time as a slow owner', async (_what, turnMs) => {
      const { host, owner, share, requests } = await memberNode();
      const lookups = vi.spyOn(host, 'runContextGraphSyncWithBackpressure');
      owner.transport = () => new Promise(() => undefined);
      for (const asked of [1, 2, 3]) {
        // A recovery of the graph reads its metadata from the owner.
        const recovery = fetchDurableMeta(host, OWNER_PEER, GRAPH, { kind: 'recovery', deadline: Date.now() + 120_000 },
          () => new Promise((resolve) => { setTimeout(() => resolve({} as never), turnMs); }));
        const waiting = share();
        await vi.waitFor(() => expect(lookups).toHaveBeenCalledTimes(asked));
        await vi.advanceTimersByTimeAsync(BEFORE_SHARE_REQUEST_LIMIT_MS);
        expect(await waiting).toEqual(addressesOf(OWNER, FIRST));
        await vi.advanceTimersByTimeAsync(SHARE_MEMBER_LIST_SLOW_PAUSE_MS);
        await recovery;
      }
      expect(requests()).toBe(turnMs < BEFORE_SHARE_REQUEST_LIMIT_MS ? 3 : 0);
      owner.transport = async () => undefined;
      owner.rows = ownerRows([OWNER, FIRST, LATE]);
      expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
    },
  );

  it('does not lengthen the pause while the owner can\'t be reached, so that it is found soon after it is back', async () => {
    const { host, owner, share, requests } = await memberNode();
    const { getConnections } = host.node.libp2p;
    host.node.libp2p.getConnections = () => [];
    for (const dialled of [1, 2, 3]) {
      const waiting = share();
      await vi.waitFor(() => expect(host.peerResolver.connect).toHaveBeenCalledTimes(dialled));
      await vi.advanceTimersByTimeAsync(BEFORE_SHARE_REQUEST_LIMIT_MS);
      expect(await waiting).toEqual(addressesOf(OWNER, FIRST));
      await vi.advanceTimersByTimeAsync(SHARE_MEMBER_LIST_SLOW_PAUSE_MS);
    }
    expect(requests()).toBe(0);
    host.node.libp2p.getConnections = getConnections;
    owner.rows = ownerRows([OWNER, FIRST, LATE]);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
  });

  it('asks less often while the answers change nothing, and often again after a change', async () => {
    const { owner, share, requests } = await memberNode();
    await share();
    let pause = SHARE_MEMBER_LIST_MIN_PAUSE_MS;
    for (let asked = 1; asked < 8; asked += 1) {
      vi.advanceTimersByTime(pause - 1);
      await share();
      expect(requests(), `in the pause of ${pause} ms`).toBe(asked);
      if (asked === 7) owner.rows = ownerRows([OWNER, FIRST, LATE]);
      vi.advanceTimersByTime(1);
      await share();
      expect(requests(), `after the pause of ${pause} ms`).toBe(asked + 1);
      pause = Math.min(pause * 2, SHARE_MEMBER_LIST_UNCHANGED_PAUSE_MS);
    }
    vi.advanceTimersByTime(SHARE_MEMBER_LIST_MIN_PAUSE_MS);
    await share();
    expect(requests()).toBe(9);
  });

  it('reads the list once more when a late answer changes it under the share', async () => {
    const { host, owner, share, requests } = await memberNode();
    let answer!: () => void;
    owner.transport = () => new Promise((resolve) => { answer = resolve; });
    owner.rows = ownerRows([OWNER, FIRST, LATE]);
    const first = share();
    await vi.waitFor(() => expect(requests()).toBe(1));
    // The check after the keys are read is the second look at the transport.
    const readTransport = host.resolveSwmTransportAuthority.getMockImplementation()!;
    host.resolveSwmTransportAuthority.mockImplementationOnce(async () => {
      const revision = host.contextGraphMetaProjection.readAuthorityFactsRevision;
      answer();
      await vi.waitFor(() => {
        expect(host.contextGraphMetaProjection.readAuthorityFactsRevision).not.toBe(revision);
        expect(host.log.info).toHaveBeenCalled();
      });
      return readTransport();
    });
    await vi.advanceTimersByTimeAsync(SHARE_MEMBER_LIST_WAIT_MS);
    expect(await first).toEqual(addressesOf(OWNER, FIRST, LATE));
  });

  it('writes nothing when the answer changes nothing', async () => {
    const { host, owner, share, store, requests } = await memberNode();
    const spies = writesOf(store);
    const revision = host.contextGraphMetaProjection.readAuthorityFactsRevision;
    owner.rows = [...ownerRows([OWNER, FIRST])].reverse();
    await share();
    expect(requests()).toBe(1);
    for (const spy of spies) expect(spy, spy.getMockName()).not.toHaveBeenCalled();
    expect(host.contextGraphMetaProjection.readAuthorityFactsRevision).toBe(revision);

    owner.rows = ownerRows([OWNER, FIRST, LATE]);
    vi.advanceTimersByTime(SHARE_MEMBER_LIST_MIN_PAUSE_MS);
    await share();
    expect(spies.some((spy) => spy.mock.calls.length > 0)).toBe(true);
  });

  it('writes nothing for a signed delegation that this node does not store', async () => {
    const { host, owner, share, store, storedRows, requests } = await memberNode();
    Object.assign(host, { chain: { deploymentId: 'evm:31337:0x01' } });
    const listed = ownerRows([OWNER, FIRST]);
    const held = await storedRows();
    // Its signature is not the member's.
    owner.rows = [...listed, {
      subject: `did:dkg:agent-delegation:${GRAPH}:${FIRST.address.toLowerCase()}`, predicate: SIGNED_DELEGATION_PREDICATE,
      object: `"issuedAt=1&peer=${FIRST_PEER}&signature=0x${'11'.repeat(65)}"`, graph: META,
    }];
    const spies = writesOf(store);
    await share();
    expect(requests()).toBe(1);
    for (const spy of spies) expect(spy, spy.getMockName()).not.toHaveBeenCalled();
    expect(await storedRows()).toEqual(held);
  });

  it('asks nobody on the owner\'s node, for a registered graph and for a public one', async () => {
    for (const change of [
      { curatorPeerId: FIRST_PEER },
      { transportKind: 'private-roster' },
      { transportKind: 'plaintext' },
      { isPrivateContextGraph: async () => false },
      // Registered here, while the reading of the chain doesn't say so.
      ...['legacy-unregistered', 'approved-private-replica'].map((kind) => ({
        subscribedContextGraphs: new Map([[GRAPH, { onChainId: '7' }]]),
        resolveSwmTransportAuthority: async () => ({ kind, allowedPeers: [] }),
      })),
    ]) {
      const node = await memberNode();
      Object.assign(node.host, change);
      await node.share();
      expect(node.requests(), JSON.stringify(change)).toBe(0);
    }
  });
});
