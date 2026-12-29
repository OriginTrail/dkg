// SPDX-License-Identifier: Apache-2.0
/**
 * A share that reached a node through its author's signed list alone has no
 * share operation there. The node applies its own time limit to it, counted
 * from the arrival, and the author's next list does not bring it back.
 *
 * Real: author signatures, inventory, catalog producer, the receiver with its
 * applied head, the files, the clean-up and the stores. Transport reads are in
 * the process.
 */
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import {
  assertSignedAuthorCatalogHeadEnvelopeV1, computeSwmAuthorInventoryScopeDigestV1, contextGraphAssertionUri, contextGraphMetaUri,
  contextGraphSharedMemoryMetaUri, deriveCanonicalGraphScopedAuthorSealPlacementV1,
  type AssertionCoordinateV1, type AuthorCatalogScopeV1, type CanonicalGraphScopedAuthorSealV1, type SwmAuthorInventoryScopeV1, type TimestampMsV1,
} from '@origintrail-official/dkg-core';
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import {
  STORAGE_ACK_LEDGER_GRAPH, STORAGE_ACK_LEDGER_PREDICATES, TripleStoreAsyncLiftPublisher, workspacePublicQuadsDigest, xsdDateTimeLiteral,
} from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';
import { describe, expect, it, vi } from 'vitest';

import { kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import type { DKGAgent } from '../src/index.js';
import { listedContentOfKeptRowV1 } from '../src/internal/later-share-than-listed.js';
import { runQueuedPublish } from '../src/late-publish-record.js';
import { RFC64_LISTED_ARRIVAL_DIRECTORY_NAME_V1, type ListedArrivalsV1 } from '../src/rfc64/listed-arrival-store-v1.js';
import type { Rfc64PersistenceV1 } from '../src/rfc64/persistence-v1.js';
import { Rfc64PublicCatalogNativeReceiverV1, type Rfc64PublicCatalogNativeReceiverOptionsV1 } from '../src/rfc64/public-catalog-native-receiver-v1.js';
import {
  AUTHOR, AUTHOR_WALLET, CONTEXT_GRAPH_ID, NATIVE_DEPLOYMENT, NETWORK_ID, PROJECTION_QUADS,
  authorSealV1, bootstrapConfigV1, seedDurableWorkspaceAssetV1, startRepairAgentV1,
} from './support/rfc64-local-catalog-repair-fixture.js';

const SCOPE = Object.freeze({ networkId: NETWORK_ID, contextGraphId: CONTEXT_GRAPH_ID,
  governanceChainId: null, governanceContractAddress: null, ownershipTransitionDigest: null,
  subGraphName: null, authorAddress: AUTHOR, era: '0', bucketCount: '1',
}) as AuthorCatalogScopeV1;
const INVENTORY_SCOPE = { networkId: NETWORK_ID, contextGraphId: CONTEXT_GRAPH_ID, governanceChainId: null,
  governanceContractAddress: null, ownershipTransitionDigest: null, subGraphName: null, authorAddress: AUTHOR, era: '0',
} as SwmAuthorInventoryScopeV1;
const INVENTORY = computeSwmAuthorInventoryScopeDigestV1(INVENTORY_SCOPE);
const graphOf = (n: number) => `did:dkg:context-graph:${CONTEXT_GRAPH_ID}/_shared_memory/${AUTHOR}/${n}`;
const ualOf = (n: number) => `did:dkg:${NETWORK_ID}/${AUTHOR}/${n}`;
const META = contextGraphMetaUri(CONTEXT_GRAPH_ID);
const SHARED_META = contextGraphSharedMemoryMetaUri(CONTEXT_GRAPH_ID);
const EXPIRES = '1893456000000' as TimestampMsV1;
const DKG = 'http://dkg.io/ontology/';
const UNSETTLED = 'urn:dkg:local:unconfirmed-publishes';
const DAY = 24 * 60 * 60_000;
const persistenceOf = (agent: DKGAgent) => (agent as unknown as { rfc64PersistenceV1: Rfc64PersistenceV1 }).rfc64PersistenceV1;
const quad = (graph: string, subject: string, predicate: string, object: string): Quad => ({ graph, subject, predicate, object });
/** The content of asset `n`; its entity is one that no other asset has. */
const contentOf = (n: number, text: string): Quad[] => [
  ...PROJECTION_QUADS.map(row => ({ ...row, subject: `https://example.org/${n}` })), quad('', `https://example.org/${n}`, 'https://schema.org/description', `"${text}"`)];
const sealPlaceOf = (n: number) => deriveCanonicalGraphScopedAuthorSealPlacementV1({
  contextGraphId: CONTEXT_GRAPH_ID, subGraphName: null, authorAddress: AUTHOR, assertionCoordinate: `repair-${n}` as AssertionCoordinateV1,
});

type Announcement = Parameters<Rfc64PublicCatalogNativeReceiverV1['synchronizeBoundedPublicRootCatalog']>[1];
type Barrier = Rfc64PublicCatalogNativeReceiverOptionsV1['beforeAppliedHeadCommit'];

/** What a node has of asset `n` after its author shared `text`, finished at `finishedAt`. */
async function hold(agent: DKGAgent, n: number, text: string, finishedAt: Date, sharedAt = finishedAt) {
  const quads = contentOf(n, text);
  const seal = { ...await authorSealV1(BigInt(n), '1', quads), assertionFinalizedAt: finishedAt.toISOString() } as CanonicalGraphScopedAuthorSealV1;
  await forget(agent, n);
  await agent.store.insert(quads.map(row => ({ ...row, graph: graphOf(n) })));
  return seedDurableWorkspaceAssetV1(agent, String(n), BigInt(n), 'public', { quads, seal, shareOperationId: `share-${n}-${text}`, sharedAt });
}
/** The end of a share: its content, its records in shared memory and its seal. */
async function forget(agent: DKGAgent, n: number) {
  await agent.store.dropGraph(graphOf(n));
  await agent.store.deleteByPattern({ graph: META, subject: contextGraphAssertionUri(CONTEXT_GRAPH_ID, AUTHOR, `repair-${n}`) });
  await agent.store.deleteByPattern({ graph: SHARED_META, subject: `${ualOf(n)}#dkg-swm-head` });
}

/** The author, whose own shares never expire, and the list after each step. */
async function author() {
  const agent = await startRepairAgentV1({
    name: 'listed-copy-author', bootstrap: bootstrapConfigV1(undefined, false),
    autoPublish: { peers: [], catalogIssuerDelegationExpiresAt: EXPIRES },
    beforeStart: (starting) => { vi.spyOn(starting, 'getCustodialAgentPrivateKey').mockReturnValue(AUTHOR_WALLET.privateKey); },
  });
  const delivered = vi.spyOn(agent, 'deliverRfc64CatalogHeadV1');
  const list = async (): Promise<Announcement> => {
    await agent.reconcileRfc64PublicCatalogFromSwmInventoryV1({ contextGraphId: CONTEXT_GRAPH_ID, authorAddress: AUTHOR });
    return delivered.mock.calls.at(-1)![0].announcement;
  };
  return {
    agent,
    share: async (n: number, text: string, finishedAt = new Date()) => {
      const asset = await hold(agent, n, text, finishedAt);
      expect(await agent.recordRfc64SwmAuthorInventoryShadowV1({
        contextGraphId: CONTEXT_GRAPH_ID, assertionCoordinate: asset.assertionCoordinate, lifecycleAgentAddress: AUTHOR, shareOperationId: asset.shareOperationId,
      })).toMatchObject({ status: 'applied' });
      return list();
    },
    without: async (n: number) => {
      const { rows } = persistenceOf(agent).swmAuthorInventory.readSwmAuthorInventorySnapshotV1(INVENTORY, AUTHOR)!;
      expect(await agent.removeRfc64SwmAuthorInventoryRowV1({
        contextGraphId: CONTEXT_GRAPH_ID, scope: INVENTORY_SCOPE, expectedRow: rows.find(({ kaUal }) => kaUal === ualOf(n))!,
      })).toMatchObject({ status: 'applied' });
      return list();
    },
  };
}

/** A member. `cleanUp` runs a round in which everything older than the limit has expired. */
async function member(from: DKGAgent, options: Partial<Parameters<typeof startRepairAgentV1>[0]> = {}) {
  const agent = await startRepairAgentV1({ name: 'listed-copy-member', bootstrap: bootstrapConfigV1(undefined, false), ...options });
  // A round visits the graphs that are declared here.
  await agent.store.insert([quad('did:dkg:context-graph:ontology', `did:dkg:context-graph:${CONTEXT_GRAPH_ID}`,
    'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', 'https://dkg.network/ontology#ContextGraph')]);
  const source = persistenceOf(from);
  const readObject = (objectDigest: Parameters<typeof source.controlObjects.getVerifiedObjectByDigest>[0]['objectDigest']) =>
    source.controlObjects.getVerifiedObjectByDigest({ objectDigest, verifyIssuerSignature: verifyControlEnvelopeIssuerSignatureV1 });
  const { controlObjects, inventory, kaBundles, listedArrivals } = persistenceOf(agent);
  const lines: string[] = [];
  const log = (agent as unknown as { log: { info: unknown; warn: unknown } }).log;
  for (const level of ['info', 'warn'] as const) {
    vi.spyOn(log as Record<typeof level, (ctx: unknown, message: string) => void>, level)
      .mockImplementation((_ctx, message) => { if (message.startsWith('SWM cleanup')) lines.push(message); });
  }
  const receive = (announcement: Announcement, beforeAppliedHeadCommit?: Barrier) => new Rfc64PublicCatalogNativeReceiverV1({
    headTransport: { fetchCatalogHead: async (_peer, { catalogHeadObjectDigest }) => {
      const found = await readObject(catalogHeadObjectDigest);
      if (found === null) return null;
      assertSignedAuthorCatalogHeadEnvelopeV1(found.envelope);
      return { envelope: found.envelope, issuerSignature: found.issuerSignature };
    } },
    contentTransport: {
      fetchCatalogObject: async (_peer, request) => readObject(request.targetObjectDigest),
      fetchKaBundle: async (_peer, request) => source.kaBundles.readKaBundleByDigest(request.blobDigest),
    },
    controlObjects, inventory, kaBundles, listedArrivals, store: agent.store, beforeAppliedHeadCommit,
    writeLocks: (agent as unknown as { writeLocks: Map<string, Promise<void>> }).writeLocks,
  }).synchronizeBoundedPublicRootCatalog('in-process-author', announcement, SCOPE, NATIVE_DEPLOYMENT);
  const cleanUp = async (limitMs = 1) => {
    // The limit counts whole milliseconds.
    await new Promise(resolve => setTimeout(resolve, 5));
    lines.length = 0;
    (agent as unknown as { config: { sharedMemoryTtlMs: number } }).config.sharedMemoryTtlMs = limitMs;
    await agent.cleanupExpiredSharedMemory();
    return [...lines];
  };
  const kept = () => listedArrivals.list()[0];
  return {
    agent, store: agent.store, dataDir: join(persistenceOf(agent).rootPath, '..'), receive, cleanUp, kept,
    states: () => Object.fromEntries((kept()?.entries ?? []).map(({ kaUal, state }) => [kaUal.split('/').at(-1)!, state])),
    /** The numbers of the assets with content, and those with a seal from the list. */
    has: async () => {
      const [content, seals]: [number[], number[]] = [[], []];
      for (const n of [1, 2, 3]) {
        if (await agent.store.hasGraph(graphOf(n))) content.push(n);
        const { metaGraph, subject } = sealPlaceOf(n);
        const seal = await agent.store.query(`ASK { GRAPH <${metaGraph}> { <${subject}> ?p ?o } }`);
        if (seal.type === 'boolean' && seal.value) seals.push(n);
      }
      return { content, seals };
    },
    text: async (n: number) => {
      const result = await agent.store.query(`SELECT ?t WHERE { GRAPH <${graphOf(n)}> { ?s <https://schema.org/description> ?t } }`);
      return result.type === 'bindings' ? result.bindings.map(({ t }) => t) : [];
    },
  };
}
type PolicyHolder = { rfc64PublicCatalogServiceV1: { acceptedPolicySnapshotForCatalogScope(scope: unknown): unknown } };
type Member = Awaited<ReturnType<typeof member>>;
/** The end of a process, and the next one with the same files and the same store. */
async function stop({ agent, store }: Member) {
  vi.spyOn(store, 'close').mockResolvedValue();
  await agent.stop();
}
const startAgain = (from: DKGAgent, { store, dataDir }: Member) => member(from, { dataDir, store });
const both = (...assets: number[]) => ({ content: assets, seals: assets });
const REMOVED = (n: number) => `SWM cleanup removed ${n} expired share(s) that came through a signed list`;

describe('a share that came through its author\'s list alone', () => {
  it('goes when its time is over, and the next lists do not bring it back', async () => {
    const from = await author();
    const node = await member(from.agent);
    await node.receive(await from.share(1, 'old'));
    expect(await node.cleanUp(DAY)).toEqual([]);
    expect([await node.has(), node.states()]).toEqual([both(1), { 1: 'here' }]);

    expect(await node.cleanUp()).toEqual([REMOVED(1)]);
    expect([await node.has(), node.states()]).toEqual([both(), { 1: 'expired' }]);

    const second = await from.share(2, 'later');
    await expect(node.receive(second)).resolves.toMatchObject({ appliedHeadStatus: 'applied', inventoryRowCount: 2 });
    expect(await node.has()).toEqual(both(2));
    // A longer limit, or none, does not bring it back either; nor does the same list again.
    expect(await node.cleanUp(DAY)).toEqual([]);
    await node.receive(second);
    expect([await node.has(), node.states()]).toEqual([both(2), { 1: 'expired', 2: 'here' }]);
  }, 60_000);

  it('counts its time from its arrival, and a new list does not renew it', async () => {
    const from = await author();
    const node = await member(from.agent);
    // The author finished it long ago; here it is new.
    const first = await from.share(1, 'old', new Date(Date.now() - 90 * DAY));
    const before = Date.now();
    await node.receive(first);
    const after = Date.now();
    await node.cleanUp(DAY);
    const { arrivedAt } = node.kept()!.entries[0]!;
    expect(arrivedAt).toBeGreaterThanOrEqual(before);
    expect(arrivedAt).toBeLessThanOrEqual(after);
    expect(await node.has()).toEqual(both(1));

    await node.receive(await from.share(2, 'later'));
    await node.cleanUp(DAY);
    expect(node.kept()!.entries.map(entry => entry.arrivedAt === arrivedAt)).toEqual([true, false]);
  }, 60_000);

  it('arrives again when its author makes it again, also on a node that missed the lists in between', async () => {
    const from = await author();
    const [here, away] = [await member(from.agent), await member(from.agent)];
    const first = await from.share(1, 'same', new Date(Date.now() - DAY));
    for (const node of [here, away]) {
      await node.receive(first);
      await node.cleanUp();
      expect(await node.has()).toEqual(both());
    }
    await here.receive(await from.without(1));
    expect(here.states()).toEqual({ 1: 'expired' });

    const again = await from.share(1, 'same');
    for (const node of [here, away]) {
      await node.receive(again);
      expect(await node.has()).toEqual(both(1));
      await node.cleanUp(DAY);
      expect(node.states()).toEqual({ 1: 'here' });
      expect(await node.has()).toEqual(both(1));
    }
  }, 60_000);

  it('still gives a published asset to verifiable memory after it has expired', async () => {
    const from = await author();
    const node = await member(from.agent);
    const list = await from.share(1, 'old');
    await node.receive(list);
    await node.cleanUp();
    let content: readonly Quad[] | undefined;
    let digest: string | undefined;
    await node.receive(list, async (plan) => {
      content = listedContentOfKeptRowV1(plan.rows[0]!.sealBinding);
      digest = plan.rows[0]!.publicQuadsDigest;
    });
    expect(content?.map(({ object }) => object).sort()).toEqual(contentOf(1, 'old').map(({ object }) => object).sort());
    expect(digest).toBe(workspacePublicQuadsDigest([...content!]));
    expect(await node.has()).toEqual(both());
  }, 60_000);

  it('stays out over a restart, and after a time without any list of the author', async () => {
    const from = await author();
    const node = await member(from.agent);
    const list = await from.share(1, 'old');
    await node.receive(list);
    await node.cleanUp();
    const { rootPath, inventory, listedArrivals } = persistenceOf(node.agent);
    const directory = join(rootPath, RFC64_LISTED_ARRIVAL_DIRECTORY_NAME_V1);
    const [file, ...more] = await readdir(directory);
    expect(more).toEqual([]);
    // As in the registration of a graph: the list under the old scope ends first.
    const [head] = inventory.listAppliedCatalogHeadsV1();
    inventory.deleteAppliedCatalogHeadV1({ ...head!, expectedCurrentCatalogHeadDigest: head!.currentCatalogHeadDigest });
    await node.cleanUp();
    expect(node.kept()).toMatchObject({ heads: {}, endedAt: expect.any(Number) });

    await stop(node);
    const restarted = await startAgain(from.agent, node);
    expect(await readFile(join(directory, file!), 'utf8')).toContain('"expired"');
    await restarted.receive(list);
    expect(await restarted.has()).toEqual(both());
    await restarted.cleanUp();
    expect(restarted.kept()).toMatchObject({ endedAt: null, entries: [{ state: 'expired' }] });
    expect(listedArrivals).not.toBe(persistenceOf(restarted.agent).listedArrivals);

    // Without a list for long enough, nothing is kept.
    const again = persistenceOf(restarted.agent);
    const [last] = again.inventory.listAppliedCatalogHeadsV1();
    again.inventory.deleteAppliedCatalogHeadV1({ ...last!, expectedCurrentCatalogHeadDigest: last!.currentCatalogHeadDigest });
    await again.listedArrivals.put({ ...restarted.kept()!, heads: {}, endedAt: Date.now() - 31 * DAY } as ListedArrivalsV1);
    await restarted.cleanUp();
    expect(await readdir(directory)).toEqual([]);
  }, 60_000);

  it('goes with the share that the node got directly, and a later share of the asset stays', async () => {
    const from = await author();
    const [same, later] = [await member(from.agent), await member(from.agent)];
    const old = new Date(Date.now() - 40 * DAY);
    const first = await from.share(1, 'old', old);
    for (const node of [same, later]) {
      await hold(node.agent, 1, 'old', old);
      await node.receive(first);
    }
    // The share is 40 days old, and its row has only just arrived.
    expect(await same.cleanUp(30 * DAY)).toEqual([expect.stringContaining('evicted 1 expired operation(s)')]);
    expect([await same.has(), same.states()]).toEqual([both(), { 1: 'expired' }]);
    await same.receive(await from.share(2, 'other'));
    expect(await same.has()).toEqual(both(2));

    // The next share of the name came with a list, while the records of the first are still there.
    const next = await from.share(1, 'new');
    await later.receive(next);
    await later.cleanUp(30 * DAY);
    expect(later.states()).toEqual({ 1: 'here', 2: 'here' });
    await later.receive(await from.share(3, 'third'));
    expect(await later.text(1)).toEqual(['"new"']);
  }, 60_000);
});

describe('a listed copy stays', () => {
  const recent = () => new Date(Date.now() + 60_000);
  const markNamed = (id: string, entity: string): Quad[] => [
    quad(SHARED_META, `urn:op:${id}`, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', `${DKG}WorkspaceOperation`),
    quad(SHARED_META, `urn:op:${id}`, `${DKG}publishedAt`, xsdDateTimeLiteral(recent())),
    quad(SHARED_META, `urn:op:${id}`, `${DKG}rootEntity`, entity),
  ];
  const reasons: Array<[string, (node: Member) => Promise<unknown>]> = [
    ['while an operation and a head describe the asset', node => hold(node.agent, 1, 'old', new Date(0), recent())],
    ['while an operation without a head names the asset', node => node.store.insert([
      quad(SHARED_META, 'urn:op:alone', `${DKG}kaUal`, ualOf(1)), quad(SHARED_META, 'urn:op:alone', `${DKG}publishedAt`, xsdDateTimeLiteral(recent()))])],
    ['when a share from 10.0.6 or earlier names its entity', node => node.store.insert(markNamed('older', 'https://example.org/1'))],
    ['while this node still owes the copy it signed for', node => node.store.insert([
      quad(SHARED_META, 'urn:op:signed', `${DKG}kaUal`, ualOf(1)),
      quad(SHARED_META, 'urn:op:signed', `${DKG}shareOperationId`, '"storage-ack-1"'),
      quad(SHARED_META, 'urn:op:signed', `${DKG}publicQuadsDigest`, `"${workspacePublicQuadsDigest(contentOf(1, 'old'))}"`),
      quad(STORAGE_ACK_LEDGER_GRAPH, 'urn:op:signed', STORAGE_ACK_LEDGER_PREDICATES.signedAt, xsdDateTimeLiteral(new Date())),
      quad(STORAGE_ACK_LEDGER_GRAPH, 'urn:op:signed', STORAGE_ACK_LEDGER_PREDICATES.kaUal, ualOf(1)),
      quad(STORAGE_ACK_LEDGER_GRAPH, 'urn:op:signed', STORAGE_ACK_LEDGER_PREDICATES.assertionVersion, '"1"^^<http://www.w3.org/2001/XMLSchema#integer>'),
    ])],
    ['while a transaction of the asset is not settled', (node) => {
      const [txHash, tx] = [`0x${'1'.padStart(64, '0')}`, `${UNSETTLED}:0x${'1'.padStart(64, '0')}`];
      const record = Buffer.from(JSON.stringify({ txHash, signedAtMs: Date.now(), request: { kaUal: ualOf(1) } })).toString('base64url');
      return node.store.insert([quad(UNSETTLED, tx, `${UNSETTLED}:ual`, `"${ualOf(1)}"`), quad(UNSETTLED, tx, `${UNSETTLED}:record`, `"${record}"`)]);
    }],
    ['while a queued publish of the asset is unfinished', node => new TripleStoreAsyncLiftPublisher(node.store).enqueueKnowledgeAssetVmPublish(
      kaVmPublishRequest({ contextGraphId: CONTEXT_GRAPH_ID, name: 'repair-1', agentAddress: AUTHOR, kaUal: ualOf(1), reservedUal: ualOf(1), shareOperationId: 'queued' }))],
    ['when its content is not the row\'s', node => node.store.insert([quad(graphOf(1), 'urn:something:else', 'urn:p', '"x"')])],
    ['when its seal is not the row\'s', node => node.store.insert([quad(sealPlaceOf(1).metaGraph, sealPlaceOf(1).subject, `${DKG}assertionFinalizedAt`, '"another"')])],
  ];

  it.each(reasons)('%s, beside one that goes', async (_why, arrange) => {
    const from = await author();
    const node = await member(from.agent);
    await from.share(1, 'old');
    await node.receive(await from.share(2, 'other'));
    await arrange(node);
    const before = await node.store.countQuads(graphOf(1));

    expect((await node.cleanUp()).join('|')).toContain(REMOVED(1));
    expect(await node.store.countQuads(graphOf(1))).toBe(before);
    expect((await node.has()).content).toEqual([1]);
    expect(node.states()).toEqual({ 1: 'here', 2: 'expired' });
  }, 60_000);

  it('while this node publishes the asset, and goes after that', async () => {
    const from = await author();
    const node = await member(from.agent);
    await node.receive(await from.share(1, 'old'));
    await runQueuedPublish(node.agent, ualOf(1), async () => { await node.cleanUp(); });
    expect([await node.has(), node.states()]).toEqual([both(1), { 1: 'here' }]);
    await node.cleanUp();
    expect(await node.has()).toEqual(both());
  }, 60_000);

  it('when its author\'s key is on this node, and none that had expired stays out then', async () => {
    const from = await author();
    const [own, member2] = [await member(from.agent), await member(from.agent)];
    const list = await from.share(1, 'old');
    const isOwn = (node: Member) => vi.spyOn(node.agent, 'listLocalAgents').mockReturnValue([{ agentAddress: AUTHOR_WALLET.address }] as never);
    isOwn(own);
    await own.receive(list);
    expect(await own.cleanUp()).toEqual([]);
    expect([await own.has(), own.kept()]).toEqual([both(1), undefined]);

    await member2.receive(list);
    await member2.cleanUp();
    isOwn(member2);
    await member2.cleanUp();
    await member2.receive(list);
    expect(await member2.has()).toEqual(both(1));
  }, 60_000);

  it.each([['private', { policy: { accessPolicy: 1 } }], ['not known yet', undefined]])('when the policy of the graph is %s', async (_what, accepted) => {
    const from = await author();
    const node = await member(from.agent);
    await node.receive(await from.share(1, 'old'));
    const service = (node.agent as unknown as PolicyHolder).rfc64PublicCatalogServiceV1;
    const policy = vi.spyOn(service, 'acceptedPolicySnapshotForCatalogScope').mockImplementation(() => {
      if (accepted === undefined) throw new Error('no policy');
      return accepted;
    });
    expect(await node.cleanUp()).toEqual([]);
    expect(await node.cleanUp()).toEqual([]);
    // What is left out is not read again in each round.
    expect(policy).toHaveBeenCalledTimes(accepted === undefined ? 2 : 1);
    expect([await node.has(), node.kept()]).toEqual([both(1), undefined]);
  }, 60_000);

  it('when nothing expires on this node', async () => {
    const from = await author();
    const node = await member(from.agent);
    await node.receive(await from.share(1, 'old'));
    await node.cleanUp(0);
    expect(await node.has()).toEqual(both(1));
  }, 60_000);
});

describe('a round over listed copies that is cut short', () => {
  async function due() {
    const from = await author();
    const node = await member(from.agent);
    await from.share(1, 'old');
    const list = await from.share(2, 'other');
    await node.receive(list);
    await node.cleanUp(DAY);
    return { from, node, list };
  }

  it.each([
    'agent.listedCopies.described', 'publisher.expiredShare.inSharedMemory', 'publisher.expiredShare.publishJobs',
    'agent.latePublish.records', 'agent.expiredInventoryRow.olderOperation', 'rfc64-public-catalog-signed-copy', 'rfc64-public-catalog-transition-snapshot',
  ])('removes nothing when a read fails (%s), and the next one goes on', async (failing) => {
    const { node } = await due();
    const query = node.store.query.bind(node.store);
    const asked: string[] = [];
    const spy = vi.spyOn(node.store, 'query').mockImplementation(async (text, options) => {
      if (options?.source === failing) { asked.push(failing); throw new Error('store is busy'); }
      return query(text, options);
    });
    const lines = await node.cleanUp();
    expect(asked).not.toEqual([]);
    expect(lines).toEqual([expect.stringMatching(/^SWM cleanup: 1 signed list\(s\) had no complete turn.*/)]);
    expect(await node.has()).toEqual(both(1, 2));
    spy.mockRestore();
    expect(await node.cleanUp()).toEqual([REMOVED(2)]);
    expect([await node.has(), node.states()]).toEqual([both(), { 1: 'expired', 2: 'expired' }]);
  }, 60_000);

  it.each([
    ['a file of the list is missing', (node: Member) =>
      vi.spyOn(persistenceOf(node.agent).controlObjects, 'getVerifiedObjectByDigest').mockResolvedValue(null)],
    ['the mark cannot be written', (node: Member) =>
      vi.spyOn(persistenceOf(node.agent).listedArrivals, 'put').mockRejectedValue(new Error('disk is full'))],
  ])('removes nothing when %s', async (_what, breakIt) => {
    const { node } = await due();
    // The control objects are a frozen view, so the node gets one of its own.
    const owner = node.agent as unknown as { rfc64PersistenceV1: Rfc64PersistenceV1 };
    const real = owner.rfc64PersistenceV1;
    owner.rfc64PersistenceV1 = { ...real, inventory: real.inventory, listedArrivals: real.listedArrivals, kaBundles: real.kaBundles,
      controlObjects: { ...real.controlObjects } } as Rfc64PersistenceV1;
    const broken = breakIt(node);
    expect(await node.cleanUp()).toEqual([expect.stringContaining('had no complete turn')]);
    expect([await node.has(), node.states()]).toEqual([both(1, 2), { 1: 'here', 2: 'here' }]);
    broken.mockRestore();
    owner.rfc64PersistenceV1 = real;
    await node.cleanUp();
    expect(await node.has()).toEqual(both());
  }, 60_000);

  it('leaves the marks and the store in step when it ends between two removals', async () => {
    const { from, node } = await due();
    const replace = node.store.replaceGraphAndSubject!.bind(node.store);
    let removals = 0;
    // The first asset goes; the process ends before the second.
    const spy = vi.spyOn(node.store, 'replaceGraphAndSubject').mockImplementation(async (...args) => {
      removals += 1;
      if (removals > 1) throw new Error('the process ends');
      return replace(...args);
    });
    // And before the end is written down.
    const { listedArrivals } = persistenceOf(node.agent);
    const put = listedArrivals.put.bind(listedArrivals);
    let puts = 0;
    const written = vi.spyOn(listedArrivals, 'put').mockImplementation(async (arrivals) => {
      puts += 1;
      if (puts > 1) throw new Error('the process ends');
      return put(arrivals);
    });
    await node.cleanUp();
    spy.mockRestore();
    written.mockRestore();
    expect((await node.has()).content).toEqual([2]);
    expect(node.states()).toEqual({ 1: 'leaving', 2: 'leaving' });

    // The author's next list finds the marks: what has gone stays away.
    await node.receive(await from.share(3, 'new'));
    expect((await node.has()).content).toEqual([2, 3]);

    await stop(node);
    // The first round after the start completes what has begun, whatever the limit is by now.
    const restarted = await startAgain(from.agent, node);
    await restarted.cleanUp(DAY);
    expect([await restarted.has(), restarted.states()]).toEqual([both(3), { 1: 'expired', 2: 'expired', 3: 'here' }]);
  }, 60_000);

  it('removes a copy that came back when a list was taken back', async () => {
    const { from, node } = await due();
    // The list without the asset removes it, and is refused after a round has found nothing there.
    const without = await from.without(1);
    await expect(node.receive(without, async () => {
      await node.cleanUp();
      throw new Error('not now');
    })).rejects.toThrow();
    expect([await node.has(), node.states()]).toEqual([both(1), { 1: 'expired', 2: 'expired' }]);
    await stop(node);
    const restarted = await startAgain(from.agent, node);
    // Not before the policy of the graph is known again.
    const policy = vi.spyOn((restarted.agent as unknown as PolicyHolder).rfc64PublicCatalogServiceV1, 'acceptedPolicySnapshotForCatalogScope')
      .mockImplementation(() => { throw new Error('no policy'); });
    expect(await restarted.cleanUp(DAY)).toEqual([]);
    expect(await restarted.has()).toEqual(both(1));
    policy.mockRestore();
    expect(await restarted.cleanUp(DAY)).toEqual([REMOVED(1)]);
    expect(await restarted.has()).toEqual(both());
  }, 60_000);

  it('takes a limited number in one round and goes on in the next', async () => {
    const { node } = await due();
    const { listedArrivals } = persistenceOf(node.agent);
    const real = node.kept()!;
    expect(real.entries).toHaveLength(2);
    vi.spyOn(listedArrivals, 'put');
    const module = await import('../src/internal/listed-copy-expiry.js');
    await new Promise(resolve => setTimeout(resolve, 5));
    const input = (budget: number) => ({
      agent: node.agent, log: { info: () => {}, warn: () => {} }, ctx: {} as never,
      writeLocks: new Map<string, Promise<void>>(), now: Date.now(), ttlMs: 1, budget, gone: new Map(),
    });
    expect(await module.expireListedCopiesV1(input(1))).toBe(1);
    expect(Object.values(node.states()).sort()).toEqual(['expired', 'here']);
    expect(await module.expireListedCopiesV1(input(0))).toBe(0);
    expect(await module.expireListedCopiesV1(input(1_000))).toBe(1);
    expect(await node.has()).toEqual(both());
  }, 60_000);
});

describe('the file of arrivals', () => {
  it('counts as missing when it cannot be read, which removes nothing', async () => {
    const from = await author();
    const node = await member(from.agent);
    await node.receive(await from.share(1, 'old'));
    await node.cleanUp(DAY);
    const { rootPath } = persistenceOf(node.agent);
    const directory = join(rootPath, RFC64_LISTED_ARRIVAL_DIRECTORY_NAME_V1);
    const [file] = await readdir(directory);
    await stop(node);
    await writeFile(join(directory, file!), '{"version":1,"entries":[');
    await writeFile(join(directory, `.${file}.0011.tmp`), 'part');

    const before = Date.now();
    const restarted = await startAgain(from.agent, node);
    await restarted.cleanUp(DAY);
    expect(restarted.kept()!.entries).toEqual([expect.objectContaining({ state: 'here' })]);
    expect(restarted.kept()!.entries[0]!.arrivedAt).toBeGreaterThanOrEqual(before);
    expect([await restarted.has(), await readdir(directory)]).toEqual([both(1), [file]]);
  }, 60_000);
});
