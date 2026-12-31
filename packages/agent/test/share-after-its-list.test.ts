// SPDX-License-Identifier: Apache-2.0

/**
 * An author's share and the author's next list go to the other nodes at the same time. A node that is applying a list
 * refuses the share for now, and the share comes again about half a minute later: often after the list has brought it.
 *
 * Two connected agents with their stores, shares through the assertion interface, the inventory, the lists and their
 * delivery are real. The chain only says which contracts there are. The test holds the share back and hands it to the
 * member's node later, in the form that the author's node has sent it in.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  contextGraphSharedMemoryMetaUri, decodeGossipEnvelope, decodeWorkspacePublishRequest, type AuthorCatalogScopeV1,
} from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DKGAgent } from '../src/index.js';
import { SharesAfterTheirListV1, type AppliedListsNodeV1 } from '../src/internal/share-after-its-list.js';
import { acquireRfc64LegacySwmBoundaryReceiverLeaseV1, readRfc64LegacySwmBoundaryCountV1 } from '../src/rfc64/legacy-swm-boundary-v1.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { NETWORK_ID } from './support/rfc64-local-catalog-repair-fixture.js';

const KAV10 = '0x4444444444444444444444444444444444444444';
const OWNER = `0x${'c1'.repeat(20)}`;
const CG = `${OWNER}/late`;
const TEXT = 'https://schema.org/text';
const TAKEN = expect.objectContaining({ applied: true });
const agents: DKGAgent[] = [];
const tempDirs: string[] = [];

type Persistence = NonNullable<ReturnType<AppliedListsNodeV1['persistence']>>;
type Reads = Persistence['controlObjects']['getContentByDigest'];
/** What the test looks at behind the agent's own methods. */
const insideOf = (agent: DKGAgent) => agent as unknown as {
  rfc64PersistenceV1: Persistence; rfc64PublicCatalogServiceV1: NonNullable<ReturnType<AppliedListsNodeV1['service']>>;
};
/** The same stored lists, with a look at every read of one of their parts. */
function watched(persistence: Persistence, look: (read: Reads) => Reads): Persistence {
  const { controlObjects } = persistence;
  const over = <T extends object>(target: T, own: Partial<T>) => new Proxy({} as T, {
    get: (_, key) => {
      const value: unknown = Reflect.get(key in own ? own : target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return over(persistence, { controlObjects: over(controlObjects, { getContentByDigest: look(digest => controlObjects.getContentByDigest(digest)) }) });
}
type Handler = { handle(data: Uint8Array, from: string): Promise<{ applied: boolean; retryable?: boolean; reason?: string }> };
const handlerOf = (agent: DKGAgent) => (agent as unknown as { getOrCreateSharedMemoryHandler(): Handler }).getOrCreateSharedMemoryHandler();

afterEach(async () => {
  vi.restoreAllMocks();
  for (const agent of agents.splice(0)) await agent.stop().catch(() => undefined);
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function startAgent(name: string, peers: readonly string[] = []) {
  const dataDir = await mkdtemp(join(tmpdir(), `dkg-late-share-${name}-`));
  tempDirs.push(dataDir);
  const chain = new MockChainAdapter(NETWORK_ID, OWNER);
  vi.spyOn(chain, 'getEvmChainId').mockResolvedValue(20430n);
  vi.spyOn(chain, 'getKnowledgeAssetsLifecycleAddress').mockResolvedValue(KAV10);
  const agent = await DKGAgent.create({
    name, dataDir, listenHost: '127.0.0.1', listenPort: 0, bootstrapPeers: [], nodeRole: 'edge', store: new OxigraphStore(),
    chainAdapter: chain, kaNumberAllocator: makeTestKaNumberAllocator(),
    syncSharedMemoryOnConnect: false, syncReconcilerEnabled: false, vmReconcilerEnabled: false, syncOnConnectEnabled: false,
    durableSyncEnabled: false, agentProfileHeartbeatMs: 0,
    rfc64CatalogDeploymentProfile: { networkId: NETWORK_ID, assertedAtChainId: '20430', assertedAtKav10Address: KAV10 } as never,
    rfc64PublicCatalogAutoPublish: { peers, catalogIssuerDelegationExpiresAt: '1893456000000' as never },
  });
  agents.push(agent);
  await agent.start();
  return agent;
}

describe('a share that arrives after its author\'s list', () => {
  let author: DKGAgent;
  let member: DKGAgent;
  let as: { agentAddress: string; authorAgentAddress: string };
  /** The shares as the author's node has sent them, in turn. */
  let sent: Uint8Array[];
  let written: Set<string>;

  beforeEach(async () => {
    member = await startAgent('member');
    author = await startAgent('author', [member.peerId]);
    for (const agent of [author, member]) {
      agent.acceptOpenContextGraphPolicyV1({ networkId: NETWORK_ID, contextGraphId: CG, ownerAddress: OWNER } as never);
    }
    // As in a private graph, where the members' nodes take shares beside the lists.
    vi.spyOn(member, 'rfc64LegacySwmApplyAllowedForScope').mockReturnValue(true);
    sent = [];
    written = new Set();
    const encode = author.encodeWorkspaceGossipMessage.bind(author);
    vi.spyOn(author, 'encodeWorkspaceGossipMessage').mockImplementation(async (...args) => {
      const message = await encode(...args);
      sent.push(message);
      return message;
    });
    await member.connectTo(author.multiaddrs.find(address => address.includes('/tcp/'))!);
    const { agentAddress } = await author.registerAgent('author');
    as = { agentAddress, authorAgentAddress: agentAddress };
  });

  /** A new asset with this text, or a share of the same asset with one text more. */
  async function write(name: string, text: string) {
    if (written.has(name)) await author.assertion.pullFrom(CG, name, 'swm', { ...as, onConflict: 'replace' });
    else await author.assertion.create(CG, name, as);
    written.add(name);
    await author.assertion.write(CG, name, [{ subject: `urn:${name}`, predicate: TEXT, object: `"${text}"` }], as);
  }
  async function listArrives() {
    await author.awaitInFlightRfc64SwmInventoryObserversV1();
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    await author.whenRfc64CatalogHeadDeliveryIdleV1();
    await member.whenRfc64PublicCatalogReceiverIdleV1();
  }
  /** The author shares, and the author's list brings the share to the member's node first. */
  async function shareComesWithTheList(name: string, text: string) {
    await write(name, text);
    await author.assertion.promote(CG, name, as);
    await listArrives();
    expect(sent.length).toBeGreaterThan(0);
    return sent.at(-1)!;
  }
  /** The author shares, and this share's list waits until `listMayLeave` is called. */
  async function shareComesBeforeItsList(name: string, text: string) {
    let listMayLeave = () => {};
    const released = new Promise<void>((resolve) => { listMayLeave = resolve; });
    const makeList = author.reconcileRfc64PublicCatalogFromSwmInventoryV1.bind(author);
    const lists = vi.spyOn(author, 'reconcileRfc64PublicCatalogFromSwmInventoryV1').mockImplementation(async (params) => {
      await released;
      return makeList(params);
    });
    await write(name, text);
    await author.assertion.promote(CG, name, as);
    return { share: sent.at(-1)!, list: async () => { listMayLeave(); await listArrives(); lists.mockRestore(); } };
  }
  const shareArrives = (share: Uint8Array) => handlerOf(member).handle(share, author.peerId);
  const markers = () => readRfc64LegacySwmBoundaryCountV1(member, CG);
  async function texts() {
    const found = await member.store.query(`SELECT ?text { GRAPH ?graph { ?s <${TEXT}> ?text } FILTER(CONTAINS(STR(?graph), "/_shared_memory/")) } ORDER BY ?text`);
    return found.type === 'bindings' ? found.bindings.map(({ text }) => JSON.parse(text!) as string) : [];
  }
  const heads = async () => {
    const found = await member.store.query(`SELECT DISTINCT ?head { GRAPH <${contextGraphSharedMemoryMetaUri(CG)}> { ?head <http://dkg.io/ontology/shareOperationId> ?o } }`);
    return found.type === 'bindings' ? found.bindings.filter(({ head }) => head?.includes('#dkg-swm-head')).length : 0;
  };

  it('is stored without a marker, so that the node still has all of the list', async () => {
    const share = await shareComesWithTheList('a', 'one');
    expect({ texts: await texts(), heads: await heads(), markers: markers() }).toEqual({ texts: ['one'], heads: 0, markers: 0 });

    await expect(shareArrives(share)).resolves.toEqual(TAKEN);
    expect({ texts: await texts(), heads: await heads(), markers: markers() }).toEqual({ texts: ['one'], heads: 1, markers: 0 });
  }, 60_000);

  it('ends as it does when the share comes first, also when the same share comes once more', async () => {
    const { share, list } = await shareComesBeforeItsList('a', 'one');
    await expect(shareArrives(share)).resolves.toEqual(TAKEN);
    expect({ texts: await texts(), heads: await heads(), markers: markers() }).toEqual({ texts: ['one'], heads: 1, markers: 1 });
    await list();
    expect({ texts: await texts(), heads: await heads(), markers: markers() }).toEqual({ texts: ['one'], heads: 1, markers: 0 });

    await expect(shareArrives(share)).resolves.toEqual(TAKEN);
    expect({ texts: await texts(), heads: await heads(), markers: markers() }).toEqual({ texts: ['one'], heads: 1, markers: 0 });
  }, 60_000);

  it('still leaves a marker when it is a later share than the list has, until that share\'s own list is here', async () => {
    await shareComesWithTheList('a', 'one');
    const { share, list } = await shareComesBeforeItsList('a', 'two');
    await expect(shareArrives(share)).resolves.toEqual(TAKEN);
    expect({ texts: await texts(), markers: markers() }).toEqual({ texts: ['one', 'two'], markers: 1 });
    await list();
    expect({ texts: await texts(), markers: markers() }).toEqual({ texts: ['one', 'two'], markers: 0 });
  }, 60_000);

  it('still leaves a marker when it is an earlier share than the list has', async () => {
    const earlier = await shareComesWithTheList('a', 'one');
    await shareComesWithTheList('a', 'two');
    expect({ texts: await texts(), markers: markers() }).toEqual({ texts: ['one', 'two'], markers: 0 });
    await expect(shareArrives(earlier)).resolves.toEqual(TAKEN);
    expect({ texts: await texts(), markers: markers() }).toEqual({ texts: ['one'], markers: 1 });
  }, 60_000);

  it('is refused while a list is applied, and no list is applied while the share is compared and stored', async () => {
    const share = await shareComesWithTheList('a', 'one');
    const scope = { networkId: NETWORK_ID, contextGraphId: CG, governanceChainId: null, governanceContractAddress: null, ownershipTransitionDigest: null,
      subGraphName: null, authorAddress: as.agentAddress.toLowerCase(), era: '0', bucketCount: '1' } as unknown as AuthorCatalogScopeV1;
    const lease = await acquireRfc64LegacySwmBoundaryReceiverLeaseV1(member, scope);
    await expect(shareArrives(share)).resolves.toMatchObject({ applied: false, retryable: true });
    expect({ heads: await heads(), markers: markers() }).toEqual({ heads: 0, markers: 0 });
    lease.release();

    const order: string[] = [];
    let next: Promise<void> | undefined;
    insideOf(member).rfc64PersistenceV1 = watched(insideOf(member).rfc64PersistenceV1, read => async (digest) => {
      next ??= acquireRfc64LegacySwmBoundaryReceiverLeaseV1(member, scope).then((acquired) => { order.push('list'); acquired.release(); });
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      return read(digest);
    });
    const replace = member.store.replaceGraph!.bind(member.store);
    vi.spyOn(member.store, 'replaceGraph').mockImplementation(async (...args) => { order.push('share'); return replace(...args); });
    await expect(shareArrives(share)).resolves.toEqual(TAKEN);
    await next;
    expect(order).toEqual(['share', 'list']);
    expect({ texts: await texts(), heads: await heads(), markers: markers() }).toEqual({ texts: ['one'], heads: 1, markers: 0 });
  }, 60_000);

  it('leaves a marker when the list cannot be read, and the list is read again for the next share', async () => {
    const [first, second] = [await shareComesWithTheList('a', 'one'), await shareComesWithTheList('b', 'two')];
    let answers = false;
    insideOf(member).rfc64PersistenceV1 = watched(insideOf(member).rfc64PersistenceV1, read => async (digest) => {
      if (answers) return read(digest);
      answers = true;
      throw new Error('the disk does not answer');
    });
    await expect(shareArrives(first)).resolves.toEqual(TAKEN);
    expect(markers()).toBe(1);
    await expect(shareArrives(second)).resolves.toEqual(TAKEN);
    expect(markers()).toBe(1);
  }, 60_000);

  it('is known by its asset, its version, its seal and its content together, and a list is read once for all shares beside it', async () => {
    await shareComesWithTheList('a', 'one');
    const { rfc64PublicCatalogServiceV1: service, rfc64PersistenceV1 } = insideOf(member);
    let reads = 0;
    const persistence = watched(rfc64PersistenceV1, read => (digest) => { reads += 1; return read(digest); });
    const shares = new SharesAfterTheirListV1({ persistence: () => persistence, service: () => service, warn: (message) => { throw new Error(message); } });
    const { kaUal, authorSeal } = await sealOfTheShare();
    const needsMarker = (seal: Uint8Array | undefined, text: string, graph = CG, asset: { kaUal?: string; assertionVersion?: string } = {}) => shares.markUnlessListed(
      { contextGraphId: graph, kaUal, assertionVersion: '1', shareOperationId: 'op', authorSeal: seal, ...asset },
      { graphUri: 'urn:markers', subject: 'urn:marker', quads: [] },
    ).isNeededFor!([{ subject: 'urn:a', predicate: TEXT, object: `"${text}"`, graph: 'urn:any' }]);
    await expect(needsMarker(authorSeal, 'one')).resolves.toBe(false);
    await expect(needsMarker(authorSeal, 'another')).resolves.toBe(true);
    await expect(needsMarker(undefined, 'one')).resolves.toBe(true);
    await expect(needsMarker(new Uint8Array(), 'one')).resolves.toBe(true);
    await expect(needsMarker(authorSeal, 'one', `${OWNER}/another`)).resolves.toBe(true);
    await expect(needsMarker(authorSeal, 'one', CG, { kaUal: kaUal.replace(/\/\d+$/, '/77') })).resolves.toBe(true);
    await expect(needsMarker(authorSeal, 'one', CG, { assertionVersion: '2' })).resolves.toBe(true);
    // The list's directory and its rows.
    expect(reads).toBe(2);
  }, 60_000);

  const decodeShare = (share: Uint8Array) => decodeWorkspacePublishRequest(decodeGossipEnvelope(share).payload);
  const sealOfTheShare = async () => {
    const { kaUal, authorSeal } = decodeShare(sent.at(-1)!);
    return { kaUal: kaUal!, authorSeal: authorSeal! };
  };
});
