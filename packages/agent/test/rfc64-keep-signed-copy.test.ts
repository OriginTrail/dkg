// SPDX-License-Identifier: Apache-2.0
/**
 * A row leaves its author's catalog when the author withdraws the share, and
 * also when the asset was just published. The copy a node signed a StorageACK
 * for outlives the row until the node holds the published asset; every other
 * copy leaves with the row. Real receiver, transports and persistence; the
 * signed copy is written with the rows the StorageACK handler writes.
 */
import {
  contextGraphMetaUri, contextGraphSharedMemoryMetaUri, contextGraphWorkspaceGraphUri,
  deriveCanonicalGraphScopedAuthorSealPlacementV1,
} from '@origintrail-official/dkg-core';
import {
  STORAGE_ACK_LEDGER_GRAPH, STORAGE_ACK_LEDGER_PREDICATES, generateKnowledgeAssetShareMetadata, storageAckLedgerEntryQuads,
  storageAckLedgerMarkUpdate, storageAckOperationId, storeKnowledgeAssetWorkspaceHead, workspacePublicQuadsDigest,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, type OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { afterEach, describe, expect, it } from 'vitest';
import { DKGAgent } from '../src/index.js';
import { createNativeGate1FixtureOwner } from './helpers/native-gate1-fixture.js';
import { AUTHOR, CONTEXT_GRAPH_ID as CG, SECOND_KA_ID, SECOND_KA_NUMBER, SECOND_UAL } from './helpers/native-gate1-fixture-values.js';

const DKG = 'http://dkg.io/ontology/';
const META = contextGraphSharedMemoryMetaUri(CG);
const GRAPH = `${contextGraphWorkspaceGraphUri(CG)}/${AUTHOR}/${SECOND_KA_NUMBER}`;
const SEAL = deriveCanonicalGraphScopedAuthorSealPlacementV1({
  contextGraphId: CG, subGraphName: null, authorAddress: AUTHOR, assertionCoordinate: 'gate-2-object' as never,
});
const HOUR = 60 * 60_000;
const UPDATED: Quad[] = [{ subject: 'urn:test:updated', predicate: 'http://schema.org/name', object: '"second version"', graph: GRAPH }];

const owner = createNativeGate1FixtureOwner();
afterEach(() => owner.dispose());

async function rows(store: OxigraphStore, graph: string, subject?: string): Promise<string[]> {
  const result = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${graph}> { ${subject ? `BIND(<${subject}> AS ?s)` : ''} ?s ?p ?o } }`);
  if (result.type !== 'bindings') throw new Error('expected bindings');
  return result.bindings.map(({ s, p, o }) => JSON.stringify([s, p, o])).sort();
}
async function stored(store: OxigraphStore): Promise<Quad[]> {
  return (await rows(store, GRAPH)).map((row) => {
    const [subject, predicate, object] = JSON.parse(row) as [string, string, string];
    return { subject, predicate, object, graph: GRAPH };
  });
}

/** What a StorageACK for `quads` leaves behind: the copy, its operation, its head and its ledger row. */
async function sign(store: OxigraphStore, quads: Quad[], version = 1, ageMs = 0): Promise<string> {
  const id = storageAckOperationId(SECOND_UAL, version, `0x${String(version).padStart(64, '0')}`);
  const signedAt = new Date(Date.now() - ageMs);
  const metadata = generateKnowledgeAssetShareMetadata({
    shareOperationId: id, contextGraphId: CG, kaUal: SECOND_UAL, assertionVersion: version, publicTripleCount: quads.length,
    publisherPeerId: 'peer', timestamp: signedAt,
  }, META);
  const op = metadata[0]!.subject;
  await store.replaceGraph(GRAPH, quads);
  await store.insert([
    ...metadata,
    { subject: op, predicate: `${DKG}publicQuadsDigest`, object: `"${workspacePublicQuadsDigest(quads)}"`, graph: META },
    ...storageAckLedgerEntryQuads({
      operationSubject: op, namespace: CG, metaGraph: META, contextGraphId: '14', kaUal: SECOND_UAL,
      assertionVersion: version, operation: version > 1 ? 'update' : 'publish', signedAt,
    }),
  ]);
  await storeKnowledgeAssetWorkspaceHead({
    store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal: SECOND_UAL, assertionVersion: version, shareOperationId: id,
  });
  return op;
}

/** A receiver that has applied the author's list of two assets. */
async function twoAssets() {
  const fixture = await owner.setupLiveReceiver();
  await fixture.bootstrap();
  await fixture.synchronize();
  await fixture.synchronizeAny(fixture.multiAssetAnnouncement);
  const store = fixture.receiverStore;
  expect(await rows(store, SEAL.metaGraph, SEAL.subject)).not.toEqual([]);
  return { fixture, store, copy: await stored(store) };
}

describe('a catalog row that ends while a signed copy is owed', () => {
  it('keeps the signed copy with its records, removes the seal and applies the head', async () => {
    const { fixture, store, copy } = await twoAssets();
    const op = await sign(store, copy);
    const records = [await rows(store, META), await rows(store, STORAGE_ACK_LEDGER_GRAPH, op)];

    await expect(fixture.synchronizeAny(fixture.removalAnnouncement)).resolves.toMatchObject({
      catalogHeadDigest: fixture.removalSuccessor.head.objectDigest,
      inventoryRowCount: 1, removedRowCount: 0, removedRows: [], appliedHeadStatus: 'applied',
    });

    expect(await stored(store)).toEqual(copy);
    expect(await rows(store, SEAL.metaGraph, SEAL.subject)).toEqual([]);
    expect([await rows(store, META), await rows(store, STORAGE_ACK_LEDGER_GRAPH, op)]).toEqual(records);
    // The same list once more changes nothing.
    await expect(fixture.synchronizeAny(fixture.removalAnnouncement)).resolves.toMatchObject({ inventoryRowCount: 1 });
    expect(await stored(store)).toEqual(copy);
  }, 30_000);

  it('keeps a signed update that is already in place when the row of the version before it ends', async () => {
    const { fixture, store } = await twoAssets();
    await sign(store, UPDATED, 2);
    await fixture.synchronizeAny(fixture.removalAnnouncement);
    expect(await stored(store)).toEqual(UPDATED);
  }, 30_000);

  it('removes a share that this node did not sign', async () => {
    const { fixture, store } = await twoAssets();
    await expect(fixture.synchronizeAny(fixture.removalAnnouncement)).resolves.toMatchObject({
      removedRowCount: 1, removedRows: [{ kaId: SECOND_KA_ID, swmGraph: GRAPH }],
    });
    expect(await stored(store)).toEqual([]);
  }, 30_000);

  it.each([
    ['was signed with other content', async (store: OxigraphStore, copy: Quad[]) => {
      await sign(store, UPDATED);
      await store.replaceGraph(GRAPH, copy);
    }],
    ['never reached the chain', async (store: OxigraphStore, copy: Quad[]) => {
      await store.update(storageAckLedgerMarkUpdate(await sign(store, copy), STORAGE_ACK_LEDGER_PREDICATES.unregisteredAt, new Date()));
    }],
    ['was replaced on the chain', async (store: OxigraphStore, copy: Quad[]) => {
      await store.update(storageAckLedgerMarkUpdate(await sign(store, copy), STORAGE_ACK_LEDGER_PREDICATES.supersededAt, new Date()));
    }],
    ['is in place as a published asset', async (store: OxigraphStore, copy: Quad[]) => {
      await sign(store, copy);
      const graph = contextGraphMetaUri(CG);
      await store.insert([
        { subject: SECOND_UAL, predicate: `${DKG}status`, object: '"confirmed"', graph },
        { subject: SECOND_UAL, predicate: `${DKG}assertionVersion`, object: '"1"^^<http://www.w3.org/2001/XMLSchema#integer>', graph },
      ]);
    }],
  ])('removes a copy that %s', async (_case, prepare) => {
    const { fixture, store, copy } = await twoAssets();
    await prepare(store, copy);
    await expect(fixture.synchronizeAny(fixture.removalAnnouncement)).resolves.toMatchObject({ removedRowCount: 1 });
    expect(await stored(store)).toEqual([]);
    expect(await rows(store, SEAL.metaGraph, SEAL.subject)).toEqual([]);
  }, 30_000);

  it('puts the seal back when the list does not get applied, and keeps the copy on the next try', async () => {
    const { fixture, store, copy } = await twoAssets();
    await sign(store, copy);
    const seal = await rows(store, SEAL.metaGraph, SEAL.subject);
    const { inventory } = fixture.receiverPersistence;
    let sealAtCommit: string[] | undefined;
    const failing = fixture.createReceiver({
      readAppliedCatalogHeadV1: inventory.readAppliedCatalogHeadV1.bind(inventory),
      compareAndSwapAppliedCatalogHeadV1: () => { throw new Error('disk full'); },
    }, undefined, undefined, store, async () => {
      sealAtCommit = await rows(store, SEAL.metaGraph, SEAL.subject);
      return undefined as never;
    });

    await expect(fixture.synchronizeAny(fixture.removalAnnouncement, failing)).rejects.toThrow();
    expect(sealAtCommit).toEqual([]);
    expect(await stored(store)).toEqual(copy);
    expect(await rows(store, SEAL.metaGraph, SEAL.subject)).toEqual(seal);

    await fixture.synchronizeAny(fixture.removalAnnouncement);
    expect(await stored(store)).toEqual(copy);
    expect(await rows(store, SEAL.metaGraph, SEAL.subject)).toEqual([]);
  }, 30_000);

  it('leaves the list unapplied when the store cannot say whether the copy was signed', async () => {
    const { fixture, store, copy } = await twoAssets();
    await sign(store, copy);
    const query = store.query.bind(store);
    store.query = async (sparql, options) => {
      if (options?.source === 'rfc64-public-catalog-signed-copy') throw new Error('store busy');
      return query(sparql, options);
    };
    await expect(fixture.synchronizeAny(fixture.removalAnnouncement)).rejects.toMatchObject({ code: 'catalog-native-receiver-activation' });
    store.query = query;
    expect(await stored(store)).toEqual(copy);
    await expect(fixture.synchronizeAny(fixture.removalAnnouncement)).resolves.toMatchObject({ removedRowCount: 0 });
  }, 30_000);

  it('lets a first list of the author pass by a signed copy, but not by any other', async () => {
    const fixture = await owner.setupLiveReceiver();
    const store = fixture.receiverStore;
    const receiver = fixture.createReceiver(
      fixture.receiverPersistence.inventory, undefined, undefined, store, undefined, undefined, undefined, async () => new Set<string>(),
    );
    await store.insert(UPDATED);
    await expect(fixture.synchronize(fixture.announcement, receiver)).rejects.toMatchObject({ code: 'catalog-native-receiver-history' });
    const op = await sign(store, UPDATED);
    // Released or not: the copy is this node's own until the clean-up takes it.
    await store.update(storageAckLedgerMarkUpdate(op, STORAGE_ACK_LEDGER_PREDICATES.unregisteredAt, new Date()));
    await expect(fixture.synchronize(fixture.announcement, receiver)).resolves.toMatchObject({ inventoryRowCount: 1 });
    expect(await stored(store)).toEqual(UPDATED);
  }, 30_000);

  it('hands the kept copy to the shared-memory expiry, which waits until the chain is known not to have it', async () => {
    const { fixture, store, copy } = await twoAssets();
    const op = await sign(store, copy, 1, HOUR);
    await fixture.synchronizeAny(fixture.removalAnnouncement);
    const quiet = () => {};
    const expire = () => DKGAgent.prototype.cleanupExpiredSharedMemory.call({
      store, config: { nodeRole: 'core', sharedMemoryTtlMs: 60_000 }, log: { info: quiet, warn: quiet }, swmCleanupInFlight: null,
      writeLocks: new Map(), workspaceOwnedEntities: new Map(),
      ensureStorageAckLedgerReady: async () => true, listStorageAckLedgerNamespaces: async () => [CG],
    } as unknown as DKGAgent);

    await expect(expire()).resolves.toBe(0);
    expect(await stored(store)).toEqual(copy);
    await store.update(storageAckLedgerMarkUpdate(op, STORAGE_ACK_LEDGER_PREDICATES.unregisteredAt, new Date()));
    await expect(expire()).resolves.toBe(1);
    expect(await stored(store)).toEqual([]);
    expect(await rows(store, STORAGE_ACK_LEDGER_GRAPH, op)).toEqual([]);
  }, 30_000);
});
