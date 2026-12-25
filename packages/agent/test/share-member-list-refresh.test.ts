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
  type OperationContext,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';

import { ContextGraphMetaProjection } from '../src/context-graph-meta-projection.js';
import { runCuratorMetaRefresh, type CuratorMetaRefreshOptions } from '../src/curator-meta-refresh.js';
import { META_REFRESH_COOLDOWN_MS } from '../src/dkg-agent-constants.js';
import { createListContextGraphsCacheInvalidatingStore } from '../src/dkg-agent-base.js';
import { WorkspaceCryptoMethods } from '../src/dkg-agent-crypto.js';
import { createProjectionMutationObserver } from '../src/internal/projection-mutation-observer.js';
import {
  SHARE_MEMBER_LIST_FAILED_PAUSE_MS,
  SHARE_MEMBER_LIST_MIN_PAUSE_MS,
  SHARE_MEMBER_LIST_WAIT_MS,
} from '../src/internal/share-member-list-refresh.js';
import { signedKeyQuads } from './_helpers/signed-private-keys.js';

const OWNER_PEER = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
const [OWNER, FIRST, LATE] = ['a1', 'a2', 'a3'].map((byte) => new ethers.Wallet(`0x${byte.repeat(32)}`)) as unknown as
  [ethers.HDNodeWallet, ethers.HDNodeWallet, ethers.HDNodeWallet];
const GRAPH = `${OWNER.address.toLowerCase()}/late-member`;
const META = contextGraphMetaGraphUri(GRAPH);
const addressesOf = (...wallets: ethers.HDNodeWallet[]) => wallets.map(({ address }) => address).sort();

const rootRow = (predicate: string, object: string): Quad =>
  ({ subject: contextGraphDataGraphUri(GRAPH), predicate, object, graph: META });

/** The owner's `_meta` of the graph with these members. */
function ownerRows(members: readonly ethers.HDNodeWallet[], revoked: readonly ethers.HDNodeWallet[] = []): Quad[] {
  return [
    rootRow(DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DKG_CONTEXT_GRAPH),
    rootRow(DKG_ONTOLOGY.DKG_ACCESS_POLICY, '"private"'),
    rootRow(DKG_ONTOLOGY.DKG_CREATOR, `did:dkg:agent:${OWNER_PEER}`),
    rootRow(DKG_ONTOLOGY.DKG_CURATOR, `did:dkg:agent:${OWNER.address}`),
    ...members.map(({ address }) => rootRow(DKG_ONTOLOGY.DKG_ALLOWED_AGENT, `"${address}"`)),
    ...revoked.map(({ address }) => rootRow(DKG_ONTOLOGY.DKG_REVOKED_AGENT, `"${address}"`)),
    ...members.flatMap(({ address }) => {
      const subject = `did:dkg:agent-delegation:${GRAPH}:${address.toLowerCase()}`;
      return [
        { subject, predicate: DKG_ONTOLOGY.DKG_DELEGATION_AGENT, object: `"${address}"`, graph: META },
        { subject, predicate: DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT, object: '"1"', graph: META },
      ];
    }),
  ];
}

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

  /** The first member's node. It joined when the list was the owner and itself. */
  async function memberNode() {
    const inner = new OxigraphStore();
    stores.push(inner);
    let projection!: ContextGraphMetaProjection;
    const store = createListContextGraphsCacheInvalidatingStore(
      inner, () => undefined, createProjectionMutationObserver(() => projection),
    );
    projection = new ContextGraphMetaProjection(store);
    await store.insert([
      ...ownerRows([OWNER, FIRST]),
      ...[OWNER, FIRST, LATE].flatMap((wallet, index) => signedKeyQuads(wallet, `12D3KooWMember${index}`)),
    ]);
    const owner = {
      rows: ownerRows([OWNER, FIRST]),
      /** What the request meets on its way to the owner. */
      transport: async (): Promise<void> => undefined,
    };
    const fetchSyncPages = vi.fn(async () => {
      await owner.transport();
      return { quads: [...owner.rows], checkpointKey: 'late-member', resumedFromOffset: 0, completed: true };
    });
    const host = {
      peerId: '12D3KooWMember1',
      store,
      contextGraphMetaProjection: projection,
      fetchSyncPages,
      transportKind: 'legacy-unregistered' as string,
      curatorPeerId: OWNER_PEER,
      metaRefreshTimestamps: new Map<string, number>(),
      node: { libp2p: { getConnections: () => [{ remotePeer: { toString: () => OWNER_PEER } }] } },
      runContextGraphSyncWithBackpressure: <T>(
        _ctx: OperationContext, _graph: string, _lane: string, _label: string, work: () => Promise<T>,
      ) => work(),
      oversizeTombstoneLog: { record: () => undefined },
      invalidateListContextGraphsCache: () => undefined,
      subscribedContextGraphs: new Map([[GRAPH, {}]]),
      syncCheckpoints: new Map<string, number>(),
      log: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
      loadSwmSenderKeyState: async () => undefined,
      isPrivateContextGraph: async () => true,
      resolveCuratorPeerId: async () => host.curatorPeerId,
      refreshMetaFromCurator: (graph: string, options: CuratorMetaRefreshOptions) =>
        runCuratorMetaRefresh(host, graph, options),
      resolveSwmTransportAuthority: vi.fn(async () => (host.transportKind === 'private-roster'
        ? { kind: 'private-roster', participantAgents: addressesOf(OWNER, FIRST) }
        : { kind: host.transportKind, allowedPeers: [] })),
      getContextGraphAllowedPeers: async () => null,
      resolveWorkspaceAgentRecipientsForCurrentAuthority:
        WorkspaceCryptoMethods.prototype.resolveWorkspaceAgentRecipientsForCurrentAuthority,
    };
    /** The agents a share made now is encrypted for and sent to. */
    const share = async (): Promise<string[]> => {
      const { recipients } = await WorkspaceCryptoMethods.prototype.resolveWorkspaceRecipientsGated
        .call(host as never, { contextGraphId: GRAPH });
      return [...new Set(recipients.map(({ agentAddress }) => ethers.getAddress(agentAddress)))].sort();
    };
    return { host, owner, share, store, requests: () => fetchSyncPages.mock.calls.length };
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
    owner.transport = () => new Promise((_resolve, reject) => { setTimeout(() => reject(new Error('dial failed')), 5_000); });
    const first = share();
    await vi.waitFor(() => expect(requests()).toBe(1));
    await vi.advanceTimersByTimeAsync(SHARE_MEMBER_LIST_WAIT_MS);
    expect(await first).toEqual(addressesOf(OWNER, FIRST));
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(SHARE_MEMBER_LIST_FAILED_PAUSE_MS - 5_000);
    expect(await settlesAtOnce(share())).toBe(true);
    expect(requests()).toBe(1);

    owner.transport = async () => undefined;
    owner.rows = ownerRows([OWNER, FIRST, LATE]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
    expect(requests()).toBe(2);
  });

  it('no longer sends to a removed member, and sends to it again once it is approved again', async () => {
    const { owner, share } = await memberNode();
    owner.rows = ownerRows([OWNER, FIRST, LATE]);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));

    // The owner writes the revocation first and takes the member off the list after it.
    for (const rows of [ownerRows([OWNER, FIRST, LATE], [LATE]), ownerRows([OWNER, FIRST], [LATE])]) {
      owner.rows = rows;
      vi.advanceTimersByTime(SHARE_MEMBER_LIST_MIN_PAUSE_MS);
      expect(await share()).toEqual(addressesOf(OWNER, FIRST));
    }

    owner.rows = ownerRows([OWNER, FIRST, LATE]);
    vi.advanceTimersByTime(SHARE_MEMBER_LIST_MIN_PAUSE_MS);
    expect(await share()).toEqual(addressesOf(OWNER, FIRST, LATE));
  });

  it('writes nothing when the answer changes nothing', async () => {
    const { host, owner, share, store, requests } = await memberNode();
    const writes = ['insert', 'update', 'replaceSubjectProjection', 'deleteByPattern'] as const;
    const spies = writes.filter((name) => typeof store[name] === 'function').map((name) => vi.spyOn(store, name));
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

  it('asks nobody on the owner\'s node, for a registered graph and for a public one', async () => {
    for (const change of [
      { curatorPeerId: '12D3KooWMember1' },
      { transportKind: 'private-roster' },
      { transportKind: 'plaintext' },
      { isPrivateContextGraph: async () => false },
    ]) {
      const node = await memberNode();
      Object.assign(node.host, change);
      await node.share();
      expect(node.requests(), JSON.stringify(change)).toBe(0);
    }
  });
});
