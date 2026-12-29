/**
 * An author's list that is older than what a node holds. After an unpublished
 * share has expired, the next share of its name has the same asset and version,
 * and until the author has signed a new list, other nodes hand the old one back.
 *
 * Real: author signatures, inventory, catalog producer, the receiver with its
 * applied head, and the stores. Transport reads are in the process.
 */
import {
  assertSignedAuthorCatalogHeadEnvelopeV1, computeAuthorCatalogScopeDigestV1, computeSwmAuthorInventoryScopeDigestV1, contextGraphAssertionUri, contextGraphMetaUri,
  contextGraphSharedMemoryMetaUri, deriveCanonicalGraphScopedAuthorSealPlacementV1, encodeCanonicalCgSharedPublicRootProjectionV1, parseAssertionSealQuads,
  projectCanonicalGraphScopedAuthorSealRowsV1,
  type AssertionCoordinateV1, type AuthorCatalogScopeV1, type CanonicalGraphScopedAuthorSealV1, type SwmAuthorInventoryScopeV1, type TimestampMsV1,
} from '@origintrail-official/dkg-core';
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import { swmKaWriteLockKey, withKeyedLocks, workspacePublicQuadsDigest } from '@origintrail-official/dkg-publisher';
import { SparqlHttpStore, type Quad } from '@origintrail-official/dkg-storage';
import { describe, expect, it, vi } from 'vitest';

import { startOxigraphSparqlEndpoint } from '../../storage/test/helpers/oxigraph-sparql-endpoint.js';
import type { DKGAgent } from '../src/index.js';
import { ListsBesideOpenPublishV1 } from '../src/internal/lists-beside-open-publish.js';
import { unchangedListedAssetV1 } from '../src/internal/unchanged-listed-asset.js';
import type { Rfc64PersistenceV1 } from '../src/rfc64/persistence-v1.js';
import {
  Rfc64PublicCatalogNativeReceiverV1, type Rfc64PublicCatalogNativeReceiverOptionsV1,
} from '../src/rfc64/public-catalog-native-receiver-v1.js';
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
const GRAPH = `did:dkg:context-graph:${CONTEXT_GRAPH_ID}/_shared_memory/${AUTHOR}/1`;
const OTHER_GRAPH = `${GRAPH.slice(0, -1)}2`;
const META = contextGraphMetaUri(CONTEXT_GRAPH_ID);
const NAME = contextGraphAssertionUri(CONTEXT_GRAPH_ID, AUTHOR, 'repair-name');
/** The list has the author's seal at a place of its own. */
const LISTED = deriveCanonicalGraphScopedAuthorSealPlacementV1({
  contextGraphId: CONTEXT_GRAPH_ID, subGraphName: null, authorAddress: AUTHOR, assertionCoordinate: 'repair-name' as AssertionCoordinateV1,
});
const EXPIRES = '1893456000000' as TimestampMsV1;
const persistenceOf = (agent: DKGAgent) => (agent as unknown as { rfc64PersistenceV1: Rfc64PersistenceV1 }).rfc64PersistenceV1;

type Share = Readonly<{ text: string; hour: number; version?: string }>;
type Announcement = Parameters<Rfc64PublicCatalogNativeReceiverV1['synchronizeBoundedPublicRootCatalog']>[1];
/** The name's first share, and the one made under the same name after it had expired. */
const OLD: Share = { text: 'old', hour: 1 };
const NEW: Share = { text: 'new', hour: 3 };
/** The hours are a day after the times that the shared test data uses, so that they come after those. */
const at = (hour: number, minute = 0) => `2026-07-20T0${hour}:${minute}0:00.000Z`;
const textRow = (text: string): Quad => ({ subject: 'https://example.org/alice', predicate: 'https://schema.org/description', object: `"${text}"`, graph: '' });

/** What a node has of the name after `share`: the content, the head and the author's seal. */
async function hold(agent: DKGAgent, share: Share) {
  const quads = [...PROJECTION_QUADS, textRow(share.text)];
  const seal = { ...await authorSealV1(1n, share.version ?? '1', quads), assertionFinalizedAt: at(share.hour) } as CanonicalGraphScopedAuthorSealV1;
  await expire(agent);
  await agent.store.insert(quads.map(quad => ({ ...quad, graph: GRAPH })));
  return seedDurableWorkspaceAssetV1(agent, 'name', 1n, 'public', {
    quads, seal, shareOperationId: `share-${share.text}-${share.hour}`, sharedAt: new Date(at(share.hour, 1)),
  });
}

/** The end of a share: its content, its records in shared memory and its seal. */
async function expire(agent: DKGAgent) {
  await agent.store.dropGraph(GRAPH);
  await agent.store.deleteByPattern({ graph: META, subject: NAME });
  await agent.store.dropGraph(contextGraphSharedMemoryMetaUri(CONTEXT_GRAPH_ID));
}

/** The text a node has under the name, and the hour of the seal that came with the list. */
async function holding(agent: DKGAgent) {
  const text = await agent.store.query(`SELECT ?t WHERE { GRAPH <${GRAPH}> { ?s <https://schema.org/description> ?t } }`);
  const rows = await agent.store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${LISTED.metaGraph}> { ?s ?p ?o . FILTER(?s = <${LISTED.subject}>) } }`);
  const seal = rows.type === 'quads' && rows.quads.length > 0 ? parseAssertionSealQuads(rows.quads, LISTED.subject) : undefined;
  return {
    text: text.type === 'bindings' ? text.bindings.map(({ t }) => t) : [],
    listed: seal === undefined ? undefined : new Date(seal.finalizedAtIso).toISOString(),
  };
}
const has = (share: Share, listed?: Share) => ({ text: [`"${share.text}"`], listed: listed && at(listed.hour) });

/** The author, and the list as it was after each step. */
async function lists() {
  const agent = await startRepairAgentV1({
    name: 'older-list-author', bootstrap: bootstrapConfigV1(undefined, false),
    autoPublish: { peers: [], catalogIssuerDelegationExpiresAt: EXPIRES },
    beforeStart: (starting) => { vi.spyOn(starting, 'getCustodialAgentPrivateKey').mockReturnValue(AUTHOR_WALLET.privateKey); },
  });
  const delivered = vi.spyOn(agent, 'deliverRfc64CatalogHeadV1');
  const list = async (): Promise<Announcement> => {
    await agent.reconcileRfc64PublicCatalogFromSwmInventoryV1({ contextGraphId: CONTEXT_GRAPH_ID, authorAddress: AUTHOR });
    return delivered.mock.calls.at(-1)![0].announcement;
  };
  const record = async (asset: Awaited<ReturnType<typeof seedDurableWorkspaceAssetV1>>) => {
    expect(await agent.recordRfc64SwmAuthorInventoryShadowV1({
      contextGraphId: CONTEXT_GRAPH_ID, assertionCoordinate: asset.assertionCoordinate,
      lifecycleAgentAddress: AUTHOR, shareOperationId: asset.shareOperationId,
    })).toMatchObject({ status: 'applied' });
    return list();
  };
  return {
    agent,
    record,
    share: async (share: Share) => record(await hold(agent, share)),
    /** Another asset of the author joins the list. */
    shareOther: async () => record(await seedDurableWorkspaceAssetV1(agent, 'other', 2n)),
    shareThird: async () => record(await seedDurableWorkspaceAssetV1(agent, 'third', 3n)),
    withoutName: async () => {
      const { rows } = persistenceOf(agent).swmAuthorInventory.readSwmAuthorInventorySnapshotV1(INVENTORY, AUTHOR)!;
      const expectedRow = rows.find(({ kaUal }) => kaUal.endsWith('/1'))!;
      expect(await agent.removeRfc64SwmAuthorInventoryRowV1({ contextGraphId: CONTEXT_GRAPH_ID, scope: INVENTORY_SCOPE, expectedRow }))
        .toMatchObject({ status: 'applied' });
      return list();
    },
  };
}

type Barrier = Rfc64PublicCatalogNativeReceiverOptionsV1['beforeAppliedHeadCommit'];
type Inventory = Rfc64PublicCatalogNativeReceiverOptionsV1['inventory'];
/** With `store`, the node has what is in there, but has not applied any list. */
async function receiving(
  author: DKGAgent, name: string, store?: DKGAgent['store'], writeLocks?: Map<string, Promise<void>>,
  isPublishOpen?: (contextGraphId: string, kaUal: string) => Promise<boolean>,
) {
  const agent = await startRepairAgentV1({ name });
  const openPublishes = isPublishOpen && new ListsBesideOpenPublishV1(isPublishOpen);
  const source = persistenceOf(author);
  const target = persistenceOf(agent);
  const readObject = (objectDigest: Parameters<typeof source.controlObjects.getVerifiedObjectByDigest>[0]['objectDigest']) =>
    source.controlObjects.getVerifiedObjectByDigest({ objectDigest, verifyIssuerSignature: verifyControlEnvelopeIssuerSignatureV1 });
  const receive = (announcement: Announcement, beforeAppliedHeadCommit?: Barrier, inventory: Inventory = target.inventory) => new Rfc64PublicCatalogNativeReceiverV1({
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
    controlObjects: target.controlObjects, inventory, kaBundles: target.kaBundles,
    store: store ?? agent.store, beforeAppliedHeadCommit, writeLocks, openPublishes,
    ...(store && { resolveColdBootstrapLegacySwmGraphAllowlist: async () => new Set([GRAPH]) }),
  }).synchronizeBoundedPublicRootCatalog('in-process-author', announcement, SCOPE, NATIVE_DEPLOYMENT);
  return { agent, receive, store: store ?? agent.store, isIncomplete: (list: Announcement) => openPublishes?.isIncomplete(list.catalogHeadObjectDigest) };
}

describe('a list from before the share that a node holds', () => {
  it('leaves the later share alone when the same list comes again, and the next list takes over', async () => {
    const author = await lists();
    const oldList = await author.share(OLD);
    const node = await receiving(author.agent, 'same-list-again');
    await node.receive(oldList);
    expect(await holding(node.agent)).toEqual(has(OLD, OLD));

    await hold(node.agent, NEW);
    await expect(node.receive(oldList)).resolves.toMatchObject({ appliedHeadStatus: 'existing', inventoryRowCount: 1 });
    expect(await holding(node.agent)).toEqual(has(NEW, OLD));

    const newList = await author.share(NEW);
    await node.receive(newList);
    expect(await holding(node.agent)).toEqual(has(NEW, NEW));
    // The same list again still repairs what the node has lost.
    await node.agent.store.dropGraph(GRAPH);
    await node.receive(newList);
    expect(await holding(node.agent)).toEqual(has(NEW, NEW));
  }, 60_000);

  it('applies the rest of an older list that the node has not seen yet', async () => {
    const author = await lists();
    const first = await author.share(OLD);
    const second = await author.shareOther();
    const node = await receiving(author.agent, 'older-list');
    await hold(node.agent, NEW);
    for (const [list, inventoryRowCount] of [[first, 1], [second, 2]] as const) {
      await expect(node.receive(list)).resolves.toMatchObject({ appliedHeadStatus: 'applied', inventoryRowCount });
      expect(await holding(node.agent)).toEqual(has(NEW));
    }
    expect(await node.agent.store.countQuads(OTHER_GRAPH)).toBe(PROJECTION_QUADS.length);
  }, 60_000);

  it.each([
    ['names the share before it', true, true], ['no longer names the asset', false, true],
    ['names the share before it, and is taken back', true, false], ['no longer names the asset, and is taken back', false, false],
  ])('leaves a share alone that arrives while a list waits for the asset, when the list %s', async (_what, isNamed, isApplied) => {
    const author = await lists();
    const oldList = await author.share(OLD);
    const { rows } = persistenceOf(author.agent).swmAuthorInventory.readSwmAuthorInventorySnapshotV1(INVENTORY, AUTHOR)!;
    const lock = swmKaWriteLockKey(CONTEXT_GRAPH_ID, undefined, rows[0]!.kaUal);
    const writeLocks = new Map<string, Promise<void>>();
    const node = await receiving(author.agent, `share-in-between-${isNamed}-${isApplied}`, undefined, writeLocks);
    await node.receive(oldList);
    const list = isNamed ? await author.shareOther() : await author.withoutName();

    let applying: Promise<unknown> | undefined;
    await withKeyedLocks(writeLocks, [lock], async () => {
      const mine = writeLocks.get(lock);
      let ended = false;
      applying = node.receive(list, isApplied ? undefined : async () => { throw new Error('not now'); })
        .then(() => 'applied', () => 'taken back').finally(() => { ended = true; });
      await vi.waitFor(() => expect(ended || writeLocks.get(lock) !== mine).toBe(true), { timeout: 20_000 });
      expect(ended, 'the list waits for the share').toBe(false);
      await hold(node.agent, NEW);
    });

    expect(await applying).toBe(isApplied ? 'applied' : 'taken back');
    // The row still has its seal, unless the row has ended.
    expect(await holding(node.agent)).toEqual(isNamed || !isApplied ? has(NEW, OLD) : has(NEW));
  }, 60_000);

  it('leaves a newer version alone', async () => {
    const author = await lists();
    const oldList = await author.share(NEW);
    const node = await receiving(author.agent, 'newer-version');
    const second = { text: 'second', hour: 1, version: '2' };
    await hold(node.agent, second);
    await node.receive(oldList);
    expect(await holding(node.agent)).toEqual(has(second));
  }, 60_000);

  it('brings a node from the old share to the listed one, whether a member or a second one with the same wallet', async () => {
    const author = await lists();
    const newList = await author.share(NEW);
    const node = await receiving(author.agent, 'only-the-old-share');
    await hold(node.agent, OLD);
    await node.receive(newList);
    expect(await holding(node.agent)).toEqual(has(NEW, NEW));
  }, 60_000);

  it('writes the listed content where the head names a later share without its content', async () => {
    const author = await lists();
    const oldList = await author.share(OLD);
    const node = await receiving(author.agent, 'head-without-content');
    await hold(node.agent, NEW);
    await node.agent.store.insert([{ ...textRow('something else'), graph: GRAPH }]);
    await node.receive(oldList);
    expect(await holding(node.agent)).toEqual(has(OLD, OLD));
  }, 60_000);

  it('does not end the later share when the row leaves the list, but ends the listed one', async () => {
    const author = await lists();
    const oldList = await author.share(OLD);
    const [later, same] = [await receiving(author.agent, 'later-share'), await receiving(author.agent, 'listed-share')];
    await later.receive(oldList);
    await same.receive(oldList);
    await hold(later.agent, NEW);
    const emptyList = await author.withoutName();

    await expect(later.receive(emptyList)).resolves.toMatchObject({ appliedHeadStatus: 'applied', inventoryRowCount: 0, removedRowCount: 0 });
    expect(await holding(later.agent)).toEqual(has(NEW));
    await expect(same.receive(emptyList)).resolves.toMatchObject({ appliedHeadStatus: 'applied', inventoryRowCount: 0, removedRowCount: 1 });
    expect(await holding(same.agent)).toEqual({ text: [], listed: undefined });
  }, 60_000);

  it('leaves the later share out when a list that could not be applied is taken back', async () => {
    const author = await lists();
    await author.share(OLD);
    const list = await author.shareOther();
    const node = await receiving(author.agent, 'taken-back');
    await hold(node.agent, NEW);
    const latest = { text: 'latest', hour: 5 };
    let inBetween: unknown;
    await expect(node.receive(list, async () => {
      inBetween = [await holding(node.agent), await node.agent.store.hasGraph(OTHER_GRAPH)];
      await hold(node.agent, latest);
      throw new Error('not now');
    })).rejects.toThrow();
    expect(inBetween).toEqual([has(NEW), true]);
    expect(await holding(node.agent)).toEqual(has(latest));
    expect(await node.agent.store.hasGraph(OTHER_GRAPH)).toBe(false);
  }, 60_000);

  it('takes the first list again after a row has ended beside a later share', async () => {
    const author = await lists();
    const oldList = await author.share(OLD);
    const node = await receiving(author.agent, 'lost-its-place');
    await node.receive(oldList);
    await hold(node.agent, NEW);
    await author.shareOther();
    const next = await author.withoutName();
    await node.receive(next);

    const again = await receiving(author.agent, 'lost-its-place-again', node.agent.store);
    await expect(again.receive(next)).resolves.toMatchObject({ appliedHeadStatus: 'applied', inventoryRowCount: 1 });
    expect(await holding(node.agent)).toEqual(has(NEW));
  }, 60_000);

  it('gives an ended row its seal back when the list without it is taken back', async () => {
    const author = await lists();
    const oldList = await author.share(OLD);
    const node = await receiving(author.agent, 'row-is-back');
    await node.receive(oldList);
    await hold(node.agent, NEW);
    let inBetween: unknown;
    await expect(node.receive(await author.withoutName(), async () => {
      inBetween = await holding(node.agent);
      throw new Error('not now');
    })).rejects.toThrow();
    expect(inBetween).toEqual(has(NEW));
    expect(await holding(node.agent)).toEqual(has(NEW, OLD));
  }, 60_000);

  it('leaves the seal alone that a new share brings while the list without the row is taken back', async () => {
    const author = await lists();
    const oldList = await author.share(OLD);
    const node = await receiving(author.agent, 'row-is-back-with-another-seal');
    await node.receive(oldList);
    await hold(node.agent, NEW);
    const seal = { ...await authorSealV1(1n, '1', [...PROJECTION_QUADS, textRow(NEW.text)]), assertionFinalizedAt: at(NEW.hour) };
    await expect(node.receive(await author.withoutName(), async () => {
      await node.agent.store.insert(projectCanonicalGraphScopedAuthorSealRowsV1(seal as CanonicalGraphScopedAuthorSealV1, {
        contextGraphId: CONTEXT_GRAPH_ID, subGraphName: null, authorAddress: AUTHOR, assertionCoordinate: 'repair-name' as AssertionCoordinateV1,
      }).map(row => ({ ...row })));
      throw new Error('not now');
    })).rejects.toThrow();
    expect(await holding(node.agent)).toEqual(has(NEW, NEW));
  }, 60_000);
});

describe('a list beside a share that the node publishes', () => {
  const WITHOUT_IT = { code: 'catalog-native-receiver-activation', message: expect.stringContaining('except for 1 asset(s) that this node publishes') };
  /** A node that has applied the author's first list and publishes the share that this brought. */
  async function publishing(name: string) {
    const author = await lists();
    const oldList = await author.share(OLD);
    const isPublishOpen = vi.fn(async (_contextGraphId: string, _kaUal: string) => true);
    const node = await receiving(author.agent, name, undefined, undefined, isPublishOpen);
    await node.receive(oldList);
    expect(isPublishOpen).not.toHaveBeenCalled();
    const applied = () => persistenceOf(node.agent).inventory.readAppliedCatalogHeadV1(computeAuthorCatalogScopeDigestV1(SCOPE), AUTHOR)?.catalogVersion;
    return { author, oldList, node, isPublishOpen, applied };
  }

  it('is taken without that asset, does not count as complete, and brings its later share once the result is known', async () => {
    const { author, node, isPublishOpen, applied } = await publishing('list-beside-publish');
    await author.share(NEW);
    const list = await author.shareOther();

    // A later round leaves it as well while the result is not known.
    for (const round of [1, 2]) {
      await expect(node.receive(list), `round ${round}`).rejects.toMatchObject(WITHOUT_IT);
      expect(await holding(node.agent)).toEqual(has(OLD, OLD));
      expect(await node.agent.store.hasGraph(OTHER_GRAPH)).toBe(true);
      expect(applied()).toBe(list.catalogVersion);
      expect(node.isIncomplete(list)).toBe(true);
    }
    expect(isPublishOpen).toHaveBeenCalledWith(CONTEXT_GRAPH_ID, expect.stringMatching(/\/1$/));

    isPublishOpen.mockResolvedValue(false);
    await expect(node.receive(list)).resolves.toMatchObject({ inventoryRowCount: 2 });
    expect(await holding(node.agent)).toEqual(has(NEW, NEW));
    expect(node.isIncomplete(list)).toBe(false);
  }, 60_000);

  it.each(['the same list', 'the next list'])('keeps an ended asset, too, and %s takes it away once the result is known', async (which) => {
    const { author, node, isPublishOpen } = await publishing(`ended-row-beside-publish-${which.split(' ')[1]}`);
    await author.shareOther();
    const list = await author.withoutName();

    await expect(node.receive(list)).rejects.toMatchObject(WITHOUT_IT);
    expect(await holding(node.agent)).toEqual(has(OLD, OLD));
    expect(await node.agent.store.hasGraph(OTHER_GRAPH)).toBe(true);
    expect(node.isIncomplete(list)).toBe(true);

    isPublishOpen.mockResolvedValue(false);
    const then = which === 'the same list' ? list : await author.shareThird();
    await expect(node.receive(then)).resolves.toMatchObject({ removedRowCount: 1 });
    expect(await holding(node.agent)).toEqual({ text: [], listed: undefined });
    expect([list, then].map(node.isIncomplete)).toEqual([false, false]);
  }, 60_000);

  it('leaves the place alone when the list is taken back', async () => {
    const { author, node, applied } = await publishing('taken-back-beside-publish');
    const before = applied();
    await author.share(NEW);
    const list = await author.shareOther();
    await expect(node.receive(list, async () => { throw new Error('not now'); })).rejects.not.toMatchObject(WITHOUT_IT);
    expect(await holding(node.agent)).toEqual(has(OLD, OLD));
    expect(await node.agent.store.hasGraph(OTHER_GRAPH)).toBe(false);
    expect([applied(), node.isIncomplete(list)]).toEqual([before, false]);
  }, 60_000);

  it.each(['the end of its transaction', 'the read after it', 'every answer about it'])(
    'does not count as complete when the list is the applied one and %s fails, and the next round completes it', async (what) => {
      const { author, node, isPublishOpen, applied } = await publishing(`fails-after-the-list-${what.length}`);
      await author.share(NEW);
      const list = await author.shareOther();
      const { inventory } = persistenceOf(node.agent);
      let isApplied = false;
      const failing: Inventory = {
        readAppliedCatalogHeadV1: (...input) => {
          if (isApplied && what !== 'the end of its transaction') throw new Error('no answer');
          return inventory.readAppliedCatalogHeadV1(...input);
        },
        compareAndSwapAppliedCatalogHeadV1: (...input) => {
          const swapped = inventory.compareAndSwapAppliedCatalogHeadV1(...input);
          isApplied = true;
          if (what === 'every answer about it') throw new Error('no answer');
          return swapped;
        },
      };

      await expect(node.receive(list, async () => ({ rollback: async () => {},
        commit: async () => { if (what === 'the end of its transaction') throw new Error('not now'); } }), failing)).rejects.not.toMatchObject(WITHOUT_IT);
      expect(isApplied).toBe(true);
      expect(applied()).toBe(list.catalogVersion);
      expect(await holding(node.agent)).toEqual(has(OLD, OLD));
      expect(node.isIncomplete(list)).toBe(true);

      isPublishOpen.mockResolvedValue(false);
      await expect(node.receive(list)).resolves.toMatchObject({ inventoryRowCount: 2 });
      expect(await holding(node.agent)).toEqual(has(NEW, NEW));
      expect(node.isIncomplete(list)).toBe(false);
    }, 60_000);

  it('is taken without the asset when there is no answer to whether the node publishes it', async () => {
    const { author, node, isPublishOpen } = await publishing('no-answer-beside-list');
    isPublishOpen.mockRejectedValue(new Error('no answer'));
    await expect(node.receive(await author.share(NEW))).rejects.toMatchObject(WITHOUT_IT);
    expect(await holding(node.agent)).toEqual(has(OLD, OLD));
  }, 60_000);

  it('is taken when it names the very share that the node publishes, and changes other assets only', async () => {
    const author = await lists();
    const isPublishOpen = vi.fn(async (_contextGraphId: string, kaUal: string) => kaUal.endsWith('/1'));
    const node = await receiving(author.agent, 'same-share-listed', undefined, undefined, isPublishOpen);
    await hold(node.agent, OLD);
    const oldList = await author.share(OLD);
    await expect(node.receive(oldList)).resolves.toMatchObject({ appliedHeadStatus: 'applied', inventoryRowCount: 1 });
    await expect(node.receive(await author.shareOther())).resolves.toMatchObject({ appliedHeadStatus: 'applied', inventoryRowCount: 2 });
    expect(await holding(node.agent)).toEqual(has(OLD, OLD));
    expect(isPublishOpen).not.toHaveBeenCalled();
  }, 60_000);
});

describe('a list that a node already holds', () => {
  const PLACES = [GRAPH, OTHER_GRAPH];
  const WRITES = ['insert', 'delete', 'deleteByPattern', 'deleteByPatternWithoutCount', 'deleteBySubjectPrefix', 'createGraph',
    'dropGraph', 'replaceGraph', 'replaceGraphAndSubject', 'replaceSubject', 'replaceSubjectAndInsert', 'replaceSubjectProjection', 'update'] as const;
  /** Every write of the store from now on, and how often it hands out the content of each place. */
  function watch(store: DKGAgent['store']) {
    const written: unknown[] = [];
    for (const name of WRITES) {
      const write = (store[name] as ((...args: unknown[]) => Promise<unknown>) | undefined)?.bind(store);
      if (write) vi.spyOn(store, name).mockImplementation(((...args: unknown[]) => { written.push(args[0]); return write(...args); }) as never);
    }
    const query = vi.spyOn(store, 'query');
    return {
      written,
      reset: () => { written.length = 0; query.mockClear(); },
      reads: () => PLACES.map(graph => query.mock.calls.filter(([text]) => /^\s*SELECT \?s \?p \?o\s/.test(text) && text.includes(`<${graph}>`)).length),
    };
  }
  const listedRow = (predicate: string, object: string): Quad => ({ subject: LISTED.subject, predicate, object, graph: LISTED.metaGraph });
  /** A node that has applied a list with both assets, which nobody shares there. */
  async function applied(name: string) {
    const author = await lists();
    await author.share(OLD);
    const list = await author.shareOther();
    const node = await receiving(author.agent, name);
    await node.receive(list);
    return { author, list, node, store: node.agent.store };
  }

  it('writes nothing and reads each asset once when the same list comes again', async () => {
    const { list, node, store } = await applied('unchanged');
    let rows: unknown;
    // What the same list answers when it has to write both assets.
    for (const place of PLACES) await store.dropGraph(place);
    const first = await node.receive(list, async (plan) => { rows = plan.rows.map(row => row.publicQuadsDigest); });
    const seen = watch(store);
    const barrier = vi.fn(async (plan: Parameters<NonNullable<Barrier>>[0]) => {
      expect(plan.rows.map(row => row.publicQuadsDigest)).toEqual(rows);
    });

    expect(await node.receive(list, barrier as Barrier)).toEqual(first);

    expect(first).toMatchObject({ appliedHeadStatus: 'existing', inventoryRowCount: 2 });
    expect(barrier).toHaveBeenCalledOnce();
    expect(seen.written).toEqual([]);
    expect(seen.reads()).toEqual([1, 1]);
  }, 60_000);

  it('writes only the asset that has changed since the list before', async () => {
    const { author, node, store } = await applied('one-changed');
    await author.share(NEW);
    const next = await author.shareOther();
    const seen = watch(store);
    await expect(node.receive(next)).resolves.toMatchObject({ appliedHeadStatus: 'applied', inventoryRowCount: 2 });
    expect(seen.written.filter(place => PLACES.includes(place as string))).toEqual([GRAPH]);
    expect(seen.reads()[1]).toBe(1);
    expect(await holding(node.agent)).toEqual(has(NEW, NEW));
  }, 60_000);

  it('repairs whatever differs from the list', async () => {
    const { list, node, store } = await applied('repaired');
    const rowsOf = async () => {
      const [content, seal] = await Promise.all([`GRAPH <${GRAPH}> { ?s ?p ?o }`, `GRAPH <${LISTED.metaGraph}> { ?s ?p ?o . FILTER(?s = <${LISTED.subject}>) }`]
        .map(where => store.query(`SELECT ?s ?p ?o WHERE { ${where} } ORDER BY ?p ?o`)));
      return [content, seal].map(result => (result!.type === 'bindings' ? result!.bindings.map(({ s, p, o }) => [s, p, o]) : []));
    };
    const listed = await rowsOf();
    const [, predicate, object] = listed[1]![5]! as [string, string, string];
    const changes: Record<string, () => Promise<unknown>> = {
      'no content': () => store.dropGraph(GRAPH),
      'one changed triple': async () => {
        await store.delete([{ ...textRow(OLD.text), graph: GRAPH }]);
        await store.insert([{ ...textRow('odd'), graph: GRAPH }]);
      },
      'one more triple': () => store.insert([{ ...textRow('odd'), graph: GRAPH }]),
      'a seal without one of its rows': () => store.delete([listedRow(predicate, object)]),
      'a second row in the seal': () => store.insert([listedRow(predicate, '"another"')]),
    };
    for (const [what, change] of Object.entries(changes)) {
      await change();
      expect(await rowsOf(), what).not.toEqual(listed);
      await expect(node.receive(list), what).resolves.toMatchObject({ appliedHeadStatus: 'existing', inventoryRowCount: 2 });
      expect(await rowsOf(), what).toEqual(listed);
    }
  }, 60_000);

  it.each([
    ['the first asset fails, and a share of the next one arrives', GRAPH, OTHER_GRAPH],
    ['an asset fails after one that was there as listed', OTHER_GRAPH, GRAPH],
  ])('takes back only what it has written when %s', async (_what, failing, other) => {
    const { list, node, store } = await applied(`taken-back-${PLACES.indexOf(failing)}`);
    await store.dropGraph(failing);
    const replace = store.replaceGraphAndSubject!.bind(store);
    let hasFailed = false;
    vi.spyOn(store, 'replaceGraphAndSubject').mockImplementation(async (...args) => {
      if (args[0] !== failing || hasFailed) return replace(...args);
      hasFailed = true;
      await store.insert([{ ...textRow('arrived'), graph: other }]);
      throw new Error('not now');
    });

    await expect(node.receive(list)).rejects.toThrow();

    expect(hasFailed).toBe(true);
    expect(await store.hasGraph(failing)).toBe(false);
    const arrived = await store.query(`ASK { GRAPH <${other}> { ?s ?p "arrived" } }`);
    expect(arrived).toMatchObject({ value: true });
  }, 60_000);

  it('brings an unwritten asset back when its release is taken back', async () => {
    const { list, node, store } = await applied('released');
    const kaId = ((BigInt(AUTHOR) << 96n) | 1n).toString();
    let inBetween: unknown;
    await expect(node.receive(list, async () => {
      // The last step before the list is stored; it comes after the release.
      Object.assign(store, { flush: async () => { inBetween = await holding(node.agent); throw new Error('not now'); } });
      return {
        kind: 'rfc64-public-catalog-native-applied-head-lifecycle-v1', transaction: null, afterAppliedHead: null, supersededKaIds: [kaId],
      } as never;
    })).rejects.toThrow();
    delete store.flush;
    expect(inBetween).toEqual({ text: [], listed: undefined });
    expect(await holding(node.agent)).toEqual(has(OLD, OLD));
  }, 60_000);

  describe.each([
    ['a store that can limit its answers', 'http'],
    ['one that cannot, but knows how large they are', 'embedded'],
  ])('with more than one page of triples', (what, kind) => {
    it(`reads it in one query from ${what}`, async () => {
      const author = await lists();
      const quads = [...PROJECTION_QUADS, ...Array.from({ length: 300 }, (_, n) => textRow(`line ${n}`))];
      const list = await author.record(await seedDurableWorkspaceAssetV1(author.agent, 'name', 1n, 'public', {
        quads, seal: await authorSealV1(1n, '1', quads),
      }));
      const endpoint = kind === 'http' ? await startOxigraphSparqlEndpoint() : undefined;
      try {
        const node = await receiving(author.agent, `large-${kind}`, endpoint && new SparqlHttpStore({ ...endpoint, consistencyProfile: 'atomic-readback' }));
        const rows = async () => (await node.store.query(`SELECT ?o WHERE { GRAPH <${GRAPH}> { ?s ?p ?o } } ORDER BY ?o`) as { bindings: unknown[] }).bindings;
        const seen = watch(node.store);
        await expect(node.receive(list)).resolves.toMatchObject({ appliedHeadStatus: 'applied', inventoryRowCount: 1 });
        // One look at the empty place, and what was written is read back.
        expect(seen.reads()[0]).toBe(2);
        const listed = await rows();
        expect(listed).toHaveLength(quads.length);

        // The same list again: read, and left alone.
        seen.reset();
        await expect(node.receive(list)).resolves.toMatchObject({ appliedHeadStatus: 'existing' });
        expect([seen.written, seen.reads()[0]]).toEqual([[], 1]);

        // A list that is taken back leaves what was there before it.
        await node.store.insert([{ ...textRow('odd'), graph: GRAPH }]);
        const odd = await rows();
        seen.reset();
        await expect(node.receive(list, async () => { throw new Error('not now'); })).rejects.toThrow();
        expect(seen.reads()[0]).toBe(3);
        expect(await rows()).toEqual(odd);
      } finally {
        await endpoint?.close();
      }
    }, 60_000);
  });

  it('knows its content in the spelling of the store', () => {
    const row = (time: string): Quad => ({ subject: 'urn:a', predicate: 'urn:at', object: `"${time}"^^<http://www.w3.org/2001/XMLSchema#dateTime>`, graph: '' });
    const listed = {
      projectionBytes: encodeCanonicalCgSharedPublicRootProjectionV1([row('2026-01-01T00:00:00Z')]),
      projectionMetadata: { publicTripleCount: '1' }, sealBinding: { sealRows: [] }, expectedEvidence: 'the evidence',
    };
    const held = (time: string) => ({ swmGraph: GRAPH, sealMetaGraph: META, sealSubject: NAME, graphQuads: [{ ...row(time), graph: GRAPH }], sealQuads: [] });
    const stored = held('2026-01-01T00:00:00.000Z');
    expect(unchangedListedAssetV1(stored, listed)).toEqual({
      swmGraph: GRAPH, publicQuadsDigest: workspacePublicQuadsDigest(stored.graphQuads), evidence: 'the evidence',
    });
    expect(unchangedListedAssetV1(held('2026-01-01T00:00:01.000Z'), listed)).toBeUndefined();
    expect(unchangedListedAssetV1({ ...stored, graphQuads: [{ ...stored.graphQuads[0]!, object: 'no term' }] }, listed)).toBeUndefined();
  });
});
