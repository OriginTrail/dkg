/**
 * A list that brings an expired share back to its author. The clean-up removes the share on the
 * author's node, another node announces the author's current list, and while any share of the author
 * waits for a new list, the author's node applies the current one again.
 *
 * The first test is real: two connected agents with their stores, shares through the assertion interface, the
 * clean-up, the inventory, the lists and their delivery. The chain only says which contracts there are. The others ask the step itself, with an
 * in-memory store, which content goes and which stays.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  ASSERTION_SEAL_PREDICATES, MemoryLayer, computeCanonicalGraphScopedAuthorSealDigestV1, computeKaProjectionDigestV1, contextGraphMetaUri,
  contextGraphSharedMemoryMetaUri, createGraphKnowledgeAssetScope, deriveCanonicalGraphScopedAuthorSealPlacementV1,
  encodeCanonicalCgSharedPublicRootProjectionV1, knowledgeAssetLayerGraphUri, projectCanonicalGraphScopedAuthorSealRowsV1,
  type AssertionCoordinateV1, type CanonicalGraphScopedAuthorSealV1, type SwmAuthorInventoryRowV1,
} from '@origintrail-official/dkg-core';
import {
  assertionLifecycleWriteLockKey, swmKaWriteLockKey, whileVmPublishRuns, withKeyedLocks, type DKGPublisher,
} from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DKGAgent } from '../src/index.js';
import { expiredInventoryRowsV1 } from '../src/internal/expired-inventory-row.js';
import { readRfc64LegacySwmBoundaryCountV1 } from '../src/rfc64/legacy-swm-boundary-v1.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { AUTHOR, CONTEXT_GRAPH_ID, NETWORK_ID, PROJECTION_QUADS, authorSealV1 } from './support/rfc64-local-catalog-repair-fixture.js';

const KAV10 = '0x4444444444444444444444444444444444444444';
const OWNER = `0x${'c1'.repeat(20)}`;
const CG = `${OWNER}/returned`;
const TEXT = 'https://schema.org/text';
const agents: DKGAgent[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const agent of agents.splice(0)) await agent.stop().catch(() => undefined);
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function startAgent(name: string, peers: readonly string[] = []) {
  const dataDir = await mkdtemp(join(tmpdir(), `dkg-returned-${name}-`));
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

describe('an expired share that a list brings back to its author', () => {
  it('leaves the list with the next share, which reaches the other node, and its name is free again', async () => {
    // The store hands a full second back without its zeros, and the seal of the share says when it was finished.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-25T10:00:00.000Z') });
    const member = await startAgent('member');
    const author = await startAgent('author', [member.peerId]);
    for (const agent of [author, member]) {
      agent.acceptOpenContextGraphPolicyV1({ networkId: NETWORK_ID, contextGraphId: CG, ownerAddress: OWNER } as never);
    }
    await member.connectTo(author.multiaddrs.find(address => address.includes('/tcp/'))!);
    const { agentAddress } = await author.registerAgent('author');
    const as = { agentAddress, authorAgentAddress: agentAddress };
    const share = async (name: string, text: string) => {
      await author.assertion.create(CG, name, as);
      await author.assertion.write(CG, name, [{ subject: `urn:${name}`, predicate: TEXT, object: `"${text}"` }], as);
      await author.assertion.promote(CG, name, as);
      await author.awaitInFlightRfc64SwmInventoryObserversV1();
      await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
      await author.whenRfc64CatalogHeadDeliveryIdleV1();
      await member.whenRfc64PublicCatalogReceiverIdleV1();
    };
    await share('a', 'first');
    expect([await texts(author), await texts(member)]).toEqual([['first'], ['first']]);

    const config = (author as unknown as { config: { sharedMemoryTtlMs?: number } }).config;
    config.sharedMemoryTtlMs = 1;
    vi.setSystemTime(Date.now() + 5_000);
    await author.store.insert([{
      subject: `did:dkg:context-graph:${CG}`, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
      object: 'https://dkg.network/ontology#ContextGraph', graph: contextGraphMetaUri(CG),
    }]);
    await expect(author.cleanupExpiredSharedMemory()).resolves.toBe(1);
    expect(await texts(author)).toEqual([]);

    // The next share is made, and the other node announces the list it has before the author makes a new one.
    const makeList = author.reconcileRfc64PublicCatalogFromSwmInventoryV1.bind(author);
    const seen: unknown[] = [];
    vi.spyOn(author, 'reconcileRfc64PublicCatalogFromSwmInventoryV1').mockImplementationOnce(async (params) => {
      seen.push(readRfc64LegacySwmBoundaryCountV1(author, CG));
      const { policyDigest } = (member as unknown as { rfc64PublicCatalogServiceV1: { acceptedPolicySnapshot(network: string, id: string): { policyDigest: string } } })
        .rfc64PublicCatalogServiceV1.acceptedPolicySnapshot(NETWORK_ID, CG);
      seen.push(await member.reannounceRfc64CatalogHeadsToPeerV1(author.peerId, { networkId: NETWORK_ID, contextGraphId: CG, policyDigest } as never));
      await vi.waitFor(async () => { expect(await texts(author)).toContain('first'); }, { timeout: 10_000 });
      await author.whenRfc64PublicCatalogReceiverIdleV1();
      return makeList(params);
    });
    await share('b', 'second');
    expect(seen).toMatchObject([1, { announced: 1, failed: 0 }]);
    expect([await texts(author), await texts(member)]).toEqual([['second'], ['second']]);
    expect(readRfc64LegacySwmBoundaryCountV1(author, CG)).toBe(0);

    await share('a', 'third');
    expect([await texts(author), await texts(member)]).toEqual([['second', 'third'], ['second', 'third']]);
  }, 60_000);
});

describe('what a list has left of an expired share', () => {
  const NAME = 'report' as AssertionCoordinateV1;
  const UAL = `did:dkg:${NETWORK_ID}/${AUTHOR}/1`;
  const GRAPH = knowledgeAssetLayerGraphUri(CONTEXT_GRAPH_ID, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(UAL, '1'));
  const OPERATIONS = contextGraphSharedMemoryMetaUri(CONTEXT_GRAPH_ID);
  const PART = 'https://example.org/alice/.well-known/genid/address';
  const CONTENT: Quad[] = [...PROJECTION_QUADS, { subject: PART, predicate: TEXT, object: '"a part of the entity"', graph: '' }];
  const PLACE = { contextGraphId: CONTEXT_GRAPH_ID, subGraphName: null, authorAddress: AUTHOR, assertionCoordinate: NAME };
  const { metaGraph, subject: sealSubject } = deriveCanonicalGraphScopedAuthorSealPlacementV1(PLACE);
  const quad = (subject: string, predicate: string, object: string, graph: string): Quad => ({ subject, predicate, object, graph });
  const DKG = 'http://dkg.io/ontology/';
  const FINISHED_AT = ASSERTION_SEAL_PREDICATES.ASSERTION_FINALIZED_AT;

  /** A store with the content and the seal as a list writes them, and the row of that list. */
  async function returned(content = CONTENT, finishedAt = '2026-07-20T01:00:07.123Z') {
    const store = new OxigraphStore();
    const seal = { ...await authorSealV1(1n, '1', content), assertionFinalizedAt: finishedAt } as CanonicalGraphScopedAuthorSealV1;
    await store.insert(content.map(row => ({ ...row, graph: GRAPH })));
    await store.insert(projectCanonicalGraphScopedAuthorSealRowsV1(seal, PLACE).map(row => ({ ...row })));
    const row = {
      assertionCoordinate: NAME, assertionVersion: '1', kaUal: UAL, shareOperationId: 'share-1', sharedAt: '1',
      projectionDigest: computeKaProjectionDigestV1(encodeCanonicalCgSharedPublicRootProjectionV1(content)),
      sealDigest: computeCanonicalGraphScopedAuthorSealDigestV1(seal),
    } as unknown as SwmAuthorInventoryRowV1;
    const writeLocks = new Map<string, Promise<void>>();
    const publisher = {} as DKGPublisher;
    const rows = expiredInventoryRowsV1(
      { store, publisher, writeLocks, sharedMemoryTtlMs: undefined, hasOpenPublish: async () => false }, CONTEXT_GRAPH_ID, AUTHOR,
    )!;
    const has = async (graph: string, subject?: string) => (await store.query(
      `ASK { GRAPH <${graph}> { ${subject === undefined ? '?s' : `<${subject}>`} ?p ?o } }`) as { value: boolean }).value;
    return {
      store, row, writeLocks, publisher,
      isGone: () => rows.isGone(row),
      finishedAt: async () => {
        const found = await store.query(`SELECT ?at { GRAPH <${metaGraph}> { <${sealSubject}> <${FINISHED_AT}> ?at } }`);
        return found.type === 'bindings' ? found.bindings.map(({ at }) => at!.split('"')[1]) : [];
      },
      left: async () => ({ content: await has(GRAPH), seal: await has(metaGraph, sealSubject) }),
    };
  }
  const WHOLE = { content: true, seal: true };
  const NOTHING = { content: false, seal: false };

  it('goes, content and seal, when it is exactly what the row lists', async () => {
    const node = await returned();
    await node.store.insert([quad('urn:operation', `${DKG}rootEntity`, 'https://example.org/bob', OPERATIONS)]);
    expect(await node.isGone()).toBe(true);
    expect(await node.left()).toEqual(NOTHING);
    expect(await node.isGone()).toBe(true);
  });

  it.each([['.123Z', '.123Z'], ['.120Z', '.12Z'], ['.100Z', '.1Z'], ['.000Z', 'Z']])(
    'goes whatever the store makes of the time in the seal (%s comes back as %s)', async (signed, stored) => {
      const node = await returned(CONTENT, `2026-07-20T01:00:07${signed}`);
      expect(await node.finishedAt()).toEqual([`2026-07-20T01:00:07${stored}`]);
      expect(await node.isGone()).toBe(true);
      expect(await node.left()).toEqual(NOTHING);
    });

  // A share from 10.0.6 or earlier: its operation names the entities and not the asset, and it has no
  // head. Published assets exist that a node has in this form only.
  it.each<[string, Quad[], string, string?]>([
    ['an entity of it', CONTENT, 'https://example.org/alice'],
    ['the entity that all of it is a part of', CONTENT.slice(-1), 'https://example.org/alice'],
    ['a part of it', CONTENT, PART],
    ['an entity of it under the other name for that', CONTENT, 'https://example.org/alice', 'entity'],
  ])('stays when an operation of an older version names %s', async (_what, content, entity, predicate = 'rootEntity') => {
    const node = await returned(content);
    await node.store.insert([quad('urn:operation', `${DKG}${predicate}`, entity, OPERATIONS)]);
    expect(await node.isGone()).toBe(false);
    expect(await node.left()).toEqual(WHOLE);
  });

  it('is found among many entities, too', async () => {
    const many = Array.from({ length: 150 }, (_, n) => quad(`urn:entity:${String(n).padStart(3, '0')}`, TEXT, '"x"', ''));
    const node = await returned(many);
    const operation = quad('urn:operation', `${DKG}rootEntity`, 'urn:entity:149', OPERATIONS);
    await node.store.insert([operation]);
    expect(await node.isGone()).toBe(false);
    await node.store.delete([operation]);
    expect(await node.isGone()).toBe(true);
    expect(await node.left()).toEqual(NOTHING);
  });

  it.each<[string, (node: Awaited<ReturnType<typeof returned>>) => Promise<unknown>, { content: boolean; seal: boolean }]>([
    ['other content', ({ store }) => store.insert([quad('https://example.org/alice', TEXT, '"more"', GRAPH)]), WHOLE],
    ['no seal of the list', ({ store }) => store.deleteByPattern({ graph: metaGraph, subject: sealSubject }), { content: true, seal: false }],
    ['the seal of another share', async ({ store }) => {
      await store.deleteByPattern({ graph: metaGraph, subject: sealSubject });
      const other = await authorSealV1(1n, '1', PROJECTION_QUADS);
      await store.insert(projectCanonicalGraphScopedAuthorSealRowsV1(other, PLACE).map(row => ({ ...row })));
    }, WHOLE],
    ['a second time in the seal', ({ store }) => store.insert([
      quad(sealSubject, FINISHED_AT, '"2026-07-20T01:00:08.120Z"^^<http://www.w3.org/2001/XMLSchema#dateTime>', metaGraph),
    ]), WHOLE],
    ['a head', ({ store }) => store.insert([quad(`${UAL}#dkg-swm-head`, `${DKG}assertionVersion`, '"1"', OPERATIONS)]), WHOLE],
    ['an operation', ({ store }) => store.insert([quad('urn:operation', `${DKG}kaUal`, `"${UAL}"`, OPERATIONS)]), WHOLE],
  ])('stays when there is %s', async (_what, change, left) => {
    const node = await returned();
    await change(node);
    expect(await node.isGone()).toBe(false);
    expect(await node.left()).toEqual(left);
  });

  it('stays while a publish of the asset runs', async () => {
    const node = await returned();
    await whileVmPublishRuns(node.publisher, assertionLifecycleWriteLockKey(CONTEXT_GRAPH_ID, NAME, AUTHOR), async () => {
      expect(await node.isGone()).toBe(false);
    });
    expect(await node.left()).toEqual(WHOLE);
  });

  it('stays when a share comes in while the step waits for its turn', async () => {
    const node = await returned();
    let gone: Promise<boolean>;
    await withKeyedLocks(node.writeLocks, [swmKaWriteLockKey(CONTEXT_GRAPH_ID, undefined, UAL)], async () => {
      gone = node.isGone();
      await new Promise(resolve => { setTimeout(resolve, 50); });
      await node.store.insert([quad(`${UAL}#dkg-swm-head`, `${DKG}assertionVersion`, '"1"', OPERATIONS)]);
    });
    expect(await gone!).toBe(false);
    expect(await node.left()).toEqual(WHOLE);
  });

  it('stays, and the row with it, when the store does not say who names the content', async () => {
    const node = await returned();
    const query = node.store.query.bind(node.store);
    vi.spyOn(node.store, 'query').mockImplementation(async (text, options) => {
      if (text.includes('VALUES ?entity')) throw new Error('the store is busy');
      return query(text, options);
    });
    await expect(node.isGone()).rejects.toThrow('the store is busy');
    expect(await node.left()).toEqual(WHOLE);
  });

  it('takes the seal along when the content is gone already, and only the seal of the row', async () => {
    const node = await returned();
    await node.store.dropGraph(GRAPH);
    expect(await node.isGone()).toBe(true);
    expect(await node.left()).toEqual(NOTHING);

    const other = await returned();
    await other.store.dropGraph(GRAPH);
    Object.assign(other.row, { sealDigest: `0x${'0'.repeat(64)}` });
    expect(await other.isGone()).toBe(true);
    expect(await other.left()).toEqual({ content: false, seal: true });
  });

  it('costs one read while the share is still there', async () => {
    const node = await returned();
    await node.store.insert([quad(`${UAL}#dkg-swm-head`, `${DKG}assertionVersion`, '"1"', OPERATIONS)]);
    const query = vi.spyOn(node.store, 'query');
    expect(await node.isGone()).toBe(false);
    expect(query).toHaveBeenCalledTimes(1);
  });
});

/** The texts that a node has in shared memory. */
async function texts(agent: DKGAgent): Promise<string[]> {
  const found = await agent.store.query(`SELECT ?text { GRAPH ?graph { ?s <${TEXT}> ?text } FILTER(CONTAINS(STR(?graph), "/_shared_memory/")) } ORDER BY ?text`);
  return found.type === 'bindings' ? found.bindings.map(({ text }) => JSON.parse(text!) as string) : [];
}
