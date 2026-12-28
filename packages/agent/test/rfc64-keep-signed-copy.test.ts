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
  STORAGE_ACK_LEDGER_GRAPH, STORAGE_ACK_LEDGER_PREDICATES, computeFlatKCRootV10, generateKnowledgeAssetShareMetadata, storageAckLedgerEntryQuads,
  storageAckLedgerMarkUpdate, storageAckOperationId, storeKnowledgeAssetWorkspaceHead, workspacePublicQuadsDigest,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it } from 'vitest';
import { FinalizationHandler } from '../src/finalization-handler.js';
import { DKGAgent } from '../src/index.js';
import { holdsOwedSignedCopyV1 } from '../src/internal/signed-copy-retention.js';
import {
  commitPreparedRfc64AppliedCatalogAuthorityDeactivationsV1, prepareRfc64AppliedCatalogAuthorityDeactivationV1,
} from '../src/rfc64/applied-catalog-authority-transition-v1.js';
import { reconcileRfc64CatalogAuthorityPlanV1 } from '../src/rfc64/catalog-rollout-authority-reconciliation-v1.js';
import { reconcileFinalizedSwmTwinFromProjection } from '../src/sync/requester/finalized-swm-twin-reconciliation.js';
import { PUBLISHER, legacyFinalizationChain, reconcileGraphScoped } from './_helpers/graph-finalization-fixture.js';
import { createNativeGate1FixtureOwner } from './helpers/native-gate1-fixture.js';
import { AUTHOR, CONTEXT_GRAPH_ID as CG, KA_NUMBER, SECOND_KA_ID, SECOND_KA_NUMBER, SECOND_UAL } from './helpers/native-gate1-fixture-values.js';

const DKG = 'http://dkg.io/ontology/';
const META = contextGraphSharedMemoryMetaUri(CG);
const GRAPH = `${contextGraphWorkspaceGraphUri(CG)}/${AUTHOR}/${SECOND_KA_NUMBER}`;
const FIRST_GRAPH = `${contextGraphWorkspaceGraphUri(CG)}/${AUTHOR}/${KA_NUMBER}`;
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
async function sign(store: OxigraphStore, quads: Quad[], version = 1, ageMs = 0, privateRoot?: Uint8Array): Promise<string> {
  const id = storageAckOperationId(SECOND_UAL, version, computeFlatKCRootV10(quads, privateRoot ? [privateRoot] : []));
  const signedAt = new Date(Date.now() - ageMs);
  const metadata = generateKnowledgeAssetShareMetadata({
    shareOperationId: id, contextGraphId: CG, kaUal: SECOND_UAL, assertionVersion: version, publicTripleCount: quads.length,
    publisherPeerId: 'peer', timestamp: signedAt, ...(privateRoot ? { privateTripleCount: 1, privateMerkleRoot: privateRoot } : {}),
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

/** One run of the shared-memory expiry of a Core, for shares older than a minute. */
function expire(store: OxigraphStore): Promise<number> {
  const quiet = () => {};
  return DKGAgent.prototype.cleanupExpiredSharedMemory.call({
    store, config: { nodeRole: 'core', sharedMemoryTtlMs: 60_000 }, log: { info: quiet, warn: quiet }, swmCleanupInFlight: null,
    writeLocks: new Map(), workspaceOwnedEntities: new Map(),
    ensureStorageAckLedgerReady: async () => true, listStorageAckLedgerNamespaces: async () => [CG],
  } as unknown as DKGAgent);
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

  it.each([[true, 'keeps'], [false, 'removes']] as const)('when the graph leaves the list for good, signed: %s, the start %s the copy', async (signed) => {
    const { fixture, store, copy } = await twoAssets();
    const op = signed ? await sign(store, copy) : undefined;
    const persistence = fixture.receiverPersistence;
    expect(persistence.inventory.listAppliedCatalogHeadsV1()).toHaveLength(1);
    await reconcileRfc64CatalogAuthorityPlanV1(persistence, store, {
      killSwitchActive: false, responsibilityDefaultMode: 'legacy', contextGraphModes: { [CG]: 'legacy' }, legacyContextGraphs: [CG],
      track2ContextGraphs: [], selectedAuthority: {}, selectedAuthorityByWireId: {}, standaloneTrack2Enabled: false,
    });
    expect(await stored(store)).toEqual(signed ? copy : []);
    if (op !== undefined) expect(await rows(store, STORAGE_ACK_LEDGER_GRAPH, op)).not.toEqual([]);
    expect(await rows(store, SEAL.metaGraph, SEAL.subject)).toEqual([]);
    expect(persistence.inventory.listAppliedCatalogHeadsV1()).toEqual([]);
  }, 30_000);

  it.each([[true, 1], [false, 2]] as const)('when the graph leaves the list for good, signed: %s, %i of its two copies count as removed', async (signed, removedRows) => {
    const { fixture, store, copy } = await twoAssets();
    if (signed) await sign(store, copy);
    expect(await rows(store, FIRST_GRAPH)).not.toEqual([]);
    const { controlObjects, inventory } = fixture.receiverPersistence;
    const prepared = await prepareRfc64AppliedCatalogAuthorityDeactivationV1({
      store, controlObjects, appliedHead: inventory.listAppliedCatalogHeadsV1()[0]!,
    });
    await expect(commitPreparedRfc64AppliedCatalogAuthorityDeactivationsV1({ store, inventory, prepared: [prepared] }))
      .resolves.toEqual({ contextGraphId: CG, removedRows });
    expect(await rows(store, FIRST_GRAPH)).toEqual([]);
    expect(await stored(store)).toEqual(signed ? copy : []);
  }, 30_000);

  it('hands the kept copy to the shared-memory expiry, which waits until the chain is known not to have it', async () => {
    const { fixture, store, copy } = await twoAssets();
    const op = await sign(store, copy, 1, HOUR);
    await fixture.synchronizeAny(fixture.removalAnnouncement);

    await expect(expire(store)).resolves.toBe(0);
    expect(await stored(store)).toEqual(copy);
    await store.update(storageAckLedgerMarkUpdate(op, STORAGE_ACK_LEDGER_PREDICATES.unregisteredAt, new Date()));
    await expect(expire(store)).resolves.toBe(1);
    expect(await stored(store)).toEqual([]);
    expect(await rows(store, STORAGE_ACK_LEDGER_GRAPH, op)).toEqual([]);
  }, 30_000);
});

const XSD = 'http://www.w3.org/2001/XMLSchema#';
const valued = (...values: string[]): Quad[] => values.map((object, i) => ({ subject: 'urn:test:values', predicate: `urn:test:p${i}`, object, graph: GRAPH }));

describe('telling a signed copy from another one', () => {
  const stores: OxigraphStore[] = [];
  const open = () => { const store = new OxigraphStore(); stores.push(store); return store; };
  const holds = (store: OxigraphStore, copy: Quad[]) => holdsOwedSignedCopyV1(store, CG, SECOND_UAL, async () => copy);
  afterEach(async () => { await Promise.all(stores.splice(0).map((store) => store.close())); });

  it('keeps a signed copy whose values the store returns in another spelling', async () => {
    const { fixture, store } = await twoAssets();
    const signed = valued(`"2026-01-01T00:00:00.000Z"^^<${XSD}dateTime>`, `"1.0"^^<${XSD}decimal>`, '"colour"@en-US', `"+5"^^<${XSD}integer>`);
    await sign(store, signed);
    const held = await stored(store);
    // Otherwise this would not test what it says.
    expect(workspacePublicQuadsDigest(held)).not.toBe(workspacePublicQuadsDigest(signed));
    await expect(fixture.synchronizeAny(fixture.removalAnnouncement)).resolves.toMatchObject({ removedRowCount: 0 });
    expect(await stored(store)).toEqual(held);
  }, 30_000);

  it.each([
    ['a time that gains milliseconds', `"2026-01-01T00:00:00Z"^^<${XSD}dateTime>`, `"2026-01-01T00:00:00.000Z"^^<${XSD}dateTime>`, `"2026-01-01T00:00:01.000Z"^^<${XSD}dateTime>`],
    ['a time that loses milliseconds', `"2026-01-01T00:00:00.000Z"^^<${XSD}dateTime>`, `"2026-01-01T00:00:00Z"^^<${XSD}dateTime>`, `"2026-01-02T00:00:00Z"^^<${XSD}dateTime>`],
    ['a double', `"100"^^<${XSD}double>`, `"100.0"^^<${XSD}double>`, `"100.5"^^<${XSD}double>`],
    ['a decimal', `"1.0"^^<${XSD}decimal>`, `"1"^^<${XSD}decimal>`, `"1.1"^^<${XSD}decimal>`],
    ['a signed integer', `"+5"^^<${XSD}integer>`, `"5"^^<${XSD}integer>`, `"-5"^^<${XSD}integer>`],
    ['a language tag', '"colour"@en-US', '"colour"@en-us', '"colour"@en-gb'],
  ])('knows %s again, and not another value', async (_case, signed, respelled, other) => {
    const store = open();
    await sign(store, valued(signed, '"same"'));
    await expect(holds(store, valued(signed, '"same"'))).resolves.toBe(true);
    await expect(holds(store, valued(respelled, '"same"'))).resolves.toBe(true);
    await expect(holds(store, valued(other, '"same"'))).resolves.toBe(false);
    await expect(holds(store, valued(respelled))).resolves.toBe(false);
  });

  it('counts the private part of the asset in', async () => {
    const store = open();
    const respelled = valued(`"100.0"^^<${XSD}double>`);
    const op = await sign(store, valued(`"100"^^<${XSD}double>`), 1, 0, ethers.getBytes(ethers.id('private part')));
    await expect(holds(store, respelled)).resolves.toBe(true);
    await store.deleteByPattern({ graph: META, subject: op, predicate: `${DKG}privateMerkleRoot` });
    await expect(holds(store, respelled)).resolves.toBe(false);
  });

  /** One look at the chain for the asset, by the real handler. The chain holds `root` for it. */
  function checkChain(store: OxigraphStore, root: Uint8Array) {
    const block = 500, kaId = BigInt(SECOND_KA_ID);
    const chain = legacyFinalizationChain(4, {
      isContextGraphActiveOnChain: async () => true, getContextGraphAccessPolicy: async () => 0, getMerkleRootCount: async () => 1n,
      getLatestMerkleRoot: async () => root, getLatestMerkleRootAuthor: async () => AUTHOR, getKAContextGraphId: async () => 42n,
      readKnowledgeAssetVersionSnapshot: async () => ({
        latestRoot: ethers.hexlify(root), rootCount: 1n, latestAuthor: AUTHOR, latestPublisher: PUBLISHER, blockNumber: block,
      }),
    });
    const handler = new FinalizationHandler(store, chain, {
      reconcileConfirmedGraphScopedSwmTwin: async (evidence) => {
        await reconcileFinalizedSwmTwinFromProjection({ store, writeLocks: new Map(), evidence, retire: async ({ swmGraph }) => { await store.dropGraph(swmGraph); } });
      },
    });
    return reconcileGraphScoped(handler, { kcMerkleRoot: root, batchId: kaId } as never, {
      contextGraphId: CG, ual: SECOND_UAL, kaId, versionBlock: block, minFinalizedBlock: block,
    });
  }
  const DATE = `"2026-07-20T16:18:24.000Z"^^<${XSD}dateTime>`;

  it('takes a public asset over from a kept copy that the store spells in another way, and then lets the copy expire', async () => {
    const store = open(), signed = valued(DATE);
    await sign(store, signed, 1, HOUR);
    const held = await stored(store);
    expect(workspacePublicQuadsDigest(held)).not.toBe(workspacePublicQuadsDigest(signed));
    await expect(holds(store, held)).resolves.toBe(true);
    await expect(expire(store)).resolves.toBe(0);

    await expect(checkChain(store, computeFlatKCRootV10(signed, []))).resolves.toBe('promoted');

    expect(await rows(store, GRAPH.replace('/_shared_memory/', '/_verifiable_memory/'))).toEqual(await rows(store, GRAPH));
    expect(await stored(store)).toEqual(held);
    await expect(holds(store, held)).resolves.toBe(false);
    await expect(expire(store)).resolves.toBe(1);
    expect(await stored(store)).toEqual([]);
  });

  it('still owes such a copy of an asset with a private part after a look at the chain', async () => {
    const store = open(), signed = valued(DATE), privateRoot = ethers.getBytes(ethers.id('private part'));
    await sign(store, signed, 1, HOUR, privateRoot);
    const held = await stored(store);
    await expect(checkChain(store, computeFlatKCRootV10(signed, [privateRoot]))).resolves.toBe('no-swm');
    await expect(holds(store, held)).resolves.toBe(true);
    await expect(expire(store)).resolves.toBe(0);
    expect(await stored(store)).toEqual(held);
  });

  it('answers at once beside 8,000 other signed copies, and does not read a copy without need', async () => {
    const store = open();
    const others: Quad[] = [];
    for (let n = 1_000; n < 9_000; n += 1) {
      const operationSubject = `urn:dkg:share:${CG}:storage-ack-${n}`, kaUal = SECOND_UAL.replace(/\d+$/, String(n));
      others.push(
        { subject: operationSubject, predicate: `${DKG}kaUal`, object: kaUal, graph: META },
        { subject: operationSubject, predicate: `${DKG}publicQuadsDigest`, object: `"sha256:${n}"`, graph: META },
        { subject: operationSubject, predicate: `${DKG}shareOperationId`, object: `"storage-ack-${n}"`, graph: META },
        ...storageAckLedgerEntryQuads({
          operationSubject, namespace: CG, metaGraph: META, contextGraphId: '14', kaUal, assertionVersion: 1, operation: 'publish', signedAt: new Date(),
        }),
      );
    }
    await store.insert(others);
    let reads = 0;
    const read = async () => { reads += 1; return UPDATED; };
    const began = performance.now();
    await expect(holdsOwedSignedCopyV1(store, CG, SECOND_UAL, read)).resolves.toBe(false);
    expect(reads).toBe(0);
    await sign(store, UPDATED);
    await expect(holdsOwedSignedCopyV1(store, CG, SECOND_UAL, read)).resolves.toBe(true);
    expect(reads).toBe(1);
    // Milliseconds; the conditions the shared-memory expiry uses took 20 seconds here.
    expect(performance.now() - began).toBeLessThan(3_000);
  }, 120_000);
});
