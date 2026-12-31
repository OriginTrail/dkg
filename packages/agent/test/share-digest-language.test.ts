// SPDX-License-Identifier: Apache-2.0

/**
 * Shares between nodes whose systems use different languages. The digest of a
 * share is over its rows in one order everywhere now. A node whose language
 * sorts differently has digests in its own order from before, and gets the
 * same content back from others under the digest that every node writes.
 */
import { spawnSync } from 'node:child_process';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TypedEventBus, generateEd25519Keypair, type OperationContext } from '@origintrail-official/dkg-core';
import {
  DKGPublisher, computeFlatKCRootV10, resolveKnowledgeAssetWorkspaceHead, resolveKnowledgeAssetWorkspaceHeadPublicQuads, swmKaWriteLockKey,
  withKeyedLocks,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { digestInOrderOf, environmentWithLanguage, languageDependentRows, useSystemLanguage } from '../../../scripts/testing/system-language.js';
import { verifyExactGraphContent } from '../src/exact-graph-content-verifier.js';
import { parseGraphScopedSwmRecoveryDescriptors } from '../src/sync/graph-scoped-swm-recovery.js';
import { assertShareIsStored } from '../src/internal/open-publish-wait.js';
import { RunningPublishes } from '../src/running-publishes.js';
import { removeExpiredSwmOperations } from '../src/swm-expiry.js';
import { ManifestBoundSnapshotProgress } from '../src/sync/requester/manifest-bound-snapshot-walk.js';
import { collectPublicSnapshotMetadata } from '../src/sync/requester/shared-memory-sync.js';
import { isGraphAssetHeld, takeOverDigestOfDescriptor } from '../src/sync/requester/swm-earlier-digest.js';
import { recoverContextGraphSwm } from '../src/sync/requester/swm-recovery.js';
import { newerStoredHeadIsMaterialized } from '../src/sync/requester/swm-stored-head-proof.js';
import { MemoryWorkspaceSnapshotStore } from './_helpers/memory-workspace-snapshot-store.js';
import { completeRecoveryApplyDeps, recoveryPage } from './_helpers/swm-recovery-fixture.js';
import { makeSwmSyncHarness } from './_helpers/swm-sync-harness.js';
import { swmFixtures, type SwmShare } from './swm-descriptor-fixtures.js';

const OTHER_NODE = fileURLToPath(new URL('../../publisher/test/_helpers/share-language-child.ts', import.meta.url));
const AGENT_PACKAGE = fileURLToPath(new URL('..', import.meta.url));
const CG = 'shares-and-languages';
const DKG = 'http://dkg.io/ontology/';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const UAL = `did:dkg:otp:20430/${AUTHOR}/7`;
const ROWS: Quad[] = languageDependentRows('urn:asset:languages');
const [EVERYWHERE, DANISH] = ['en-US', 'da-DK'].map((language) => digestInOrderOf(language, ROWS)) as [string, string];
const ctx = { operationId: 'test', operationName: 'sync' } as unknown as OperationContext;
const fx = swmFixtures(CG);
const SHARED_AT = new Date('2026-12-01T12:00:00.000Z');
const LATER = new Date('2026-12-02T12:00:00.000Z');

type Served = Pick<SwmShare, 'digest' | 'payload' | 'meta'>;
const withDigest = (share: SwmShare, digest: string): SwmShare => ({
  ...share, digest,
  meta: share.meta.map((row) => (row.object === `"${share.digest}"` ? { ...row, object: `"${digest}"` } : row)),
});
/** The share as every node writes it now, and as a node in Denmark wrote it up to 10.2.8. */
const shareNow = (operationId: string, version = 1, sharedAt = SHARED_AT) =>
  withDigest(fx.share({ version, operationId, marker: 'x', ual: UAL, payload: ROWS, sharedAt }), EVERYWHERE);
const shareEarlier = (operationId: string, version = 1, sharedAt = SHARED_AT) => withDigest(shareNow(operationId, version, sharedAt), DANISH);
const inGraph = (share: SwmShare): Quad[] => share.payload.map((quad) => ({ ...quad, graph: share.assertionGraph }));

let system: ReturnType<typeof useSystemLanguage> | undefined;
const stores: OxigraphStore[] = [];
afterEach(async () => {
  system?.end(); system = undefined;
  await Promise.all(stores.splice(0).map((store) => store.close()));
});
const nodeWith = async (rows: Quad[] = []): Promise<OxigraphStore> => {
  const store = new OxigraphStore();
  stores.push(store);
  await store.insert(rows);
  return store;
};
/** What a queued publish finds: the share the head names, and its content behind the digest on record. */
const headOf = async (store: OxigraphStore, files: ReadonlyMap<string, Quad[]>) => {
  const scope = { store, graphManager: new GraphManager(store), contextGraphId: CG };
  const head = await resolveKnowledgeAssetWorkspaceHead({ ...scope, kaUal: UAL });
  if (!head) return undefined;
  const publicSnapshotStore = new MemoryWorkspaceSnapshotStore();
  for (const [digest, quads] of files) await publicSnapshotStore.putSnapshot({ digest, quads });
  const { quads } = await resolveKnowledgeAssetWorkspaceHeadPublicQuads({ ...scope, head, publicSnapshotStore });
  return { operations: head.shareOperationIds, digest: head.publicQuadsDigest, rows: quads.length };
};

describe('nodes started under different system languages', () => {
  it.each(['da_DK.UTF-8', 'hr_HR.UTF-8', 'C'])('take a share from a node under %s', async (lang) => {
    const child = spawnSync(process.execPath,
      ['--import', 'tsx', OTHER_NODE, 'serve', await mkdtemp(join(tmpdir(), 'dkg-share-language-'))],
      { cwd: AGENT_PACKAGE, env: environmentWithLanguage(lang), encoding: 'utf8', timeout: 90_000 });
    if (child.status !== 0) throw new Error(child.stderr || child.error?.message);
    const served = JSON.parse(child.stdout.trim().split('\n').at(-1)!) as Served;
    const store = await nodeWith();

    const summary = await makeSwmSyncHarness({ ctx, contextGraphId: CG, store, served }).run();

    expect(summary.insertedDataTriples).toBe(ROWS.length);
    expect(await headOf(store, new Map([[served.digest, ROWS]]))).toEqual({ operations: ['queued-share'], digest: EVERYWHERE, rows: ROWS.length });
  }, 120_000);
});

/** One round of the recovery of a private graph from a peer that serves `served`. */
const recoverPrivate = async (
  store: OxigraphStore, served: Served, writeLocks = new Map<string, Promise<void>>(), snapshotWalkProgress?: () => ManifestBoundSnapshotProgress,
) => {
  const publicSnapshotStore = new MemoryWorkspaceSnapshotStore();
  await publicSnapshotStore.putSnapshot({ digest: served.digest, quads: served.payload });
  await recoverContextGraphSwm({
    ctx, remotePeerId: 'peer-curator', contextGraphId: CG, deadline: Number.MAX_SAFE_INTEGER,
    fetchSyncPages: async (...[, , , , phase]: unknown[]) => recoveryPage(phase === 'meta' ? [...served.meta] : []),
    processSharedMemoryBatch: async (dataQuads: Quad[], metaQuads: Quad[]) => ({
      verifiedData: dataQuads, verifiedMeta: metaQuads, entityCreators: [], droppedDataTriples: 0,
    }),
    ...completeRecoveryApplyDeps(store, writeLocks),
    store, publicSnapshotStore, snapshotWalkProgress, ensureContextGraph: async () => {}, setCheckpoint: () => {}, deleteCheckpoint: () => {},
  });
};
const descriptorOf = (share: SwmShare) => parseGraphScopedSwmRecoveryDescriptors({ contextGraphId: CG, metaQuads: share.meta })[0]!;
/** The digest on record of each operation. */
const digestsOf = async (store: OxigraphStore): Promise<Record<string, string>> => {
  const found = await store.query(`SELECT ?id ?digest WHERE { GRAPH <${fx.metaGraph}> { ?op <${DKG}shareOperationId> ?id ; <${DKG}publicQuadsDigest> ?digest } }`);
  return Object.fromEntries((found.type === 'bindings' ? found.bindings : []).map(({ id, digest }) => [JSON.parse(id!), JSON.parse(digest!)]));
};
/** An operation without the head: one that is stored beside a head that names another one. */
const besideTheHead = (share: SwmShare): Quad[] => share.meta.filter(({ subject }) => subject === share.operationSubject);

describe('a node with another system language', () => {
  const lanes = {
    'catch-up of shared memory': async (store: OxigraphStore, served: Served) => {
      await makeSwmSyncHarness({ ctx, contextGraphId: CG, store, served }).run();
    },
    'recovery of a private graph': (store: OxigraphStore, served: Served) => recoverPrivate(store, served),
  };

  describe.each(Object.entries(lanes))('%s', (_lane, sync) => {
    it.each([['names', true], ['does not name', false]])('ends as on every other node when the held share is later and %s its access policy', async (_which, named) => {
      const endUnder = async (language: string, held: SwmShare) => {
        system = useSystemLanguage(language);
        const meta = held.meta.filter(({ predicate }) => named || predicate !== `${DKG}accessPolicy`);
        expect(meta.length === held.meta.length).toBe(named);
        const store = await nodeWith([...meta, ...inGraph(held)]);
        for (let round = 0; round < 2; round += 1) await sync(store, shareNow('older-copy'));
        system.end();
        const head = await resolveKnowledgeAssetWorkspaceHead({ store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal: UAL });
        return { operations: head?.shareOperationIds, digest: head?.publicQuadsDigest, policyNamed: head?.accessPolicyExplicit };
      };
      const everywhere = await endUnder('en-US', shareNow('queued-share', 1, LATER));
      expect(everywhere).toMatchObject({ digest: EVERYWHERE, policyNamed: true });
      expect(await endUnder('da-DK', shareEarlier('queued-share', 1, LATER))).toEqual(everywhere);
    });

    it.each([
      ['under the same operation', shareNow('queued-share')],
      ['under the operation of a Core that signed it', shareNow('storage-ack-copy', 1, LATER)],
      ['under an older operation', shareNow('older-copy', 1, new Date('2026-11-30T12:00:00.000Z'))],
    ])('keeps the operation a queued publish waits for when a peer serves the same content %s', async (_how, served) => {
      system = useSystemLanguage('da-DK');
      const own = shareEarlier('queued-share');
      const store = await nodeWith([...own.meta, ...inGraph(own)]);

      for (let round = 0; round < 2; round++) {
        await sync(store, served);
        expect(await headOf(store, new Map([[served.digest, ROWS], [own.digest, ROWS]])))
          .toEqual({ operations: ['queued-share'], digest: expect.any(String), rows: ROWS.length });
      }
      // Catch-up does not look into the content for a share older than its own, so the digest can stay as it is.
      if (!served.meta.some(({ object }) => object.includes('older-copy'))) expect(await digestsOf(store)).toMatchObject({ 'queued-share': EVERYWHERE });
    });

    it('takes a share of a node with the same language that has not updated yet', async () => {
      system = useSystemLanguage('da-DK');
      const store = await nodeWith();
      const served = shareEarlier('queued-share');
      await sync(store, served);
      expect(await headOf(store, new Map([[served.digest, ROWS]]))).toEqual({ operations: ['queued-share'], digest: DANISH, rows: ROWS.length });
    });
  });

  it('takes such a share also when its file still has to be fetched', async () => {
    system = useSystemLanguage('da-DK');
    const store = await nodeWith();
    const served = shareEarlier('queued-share');
    const harness = makeSwmSyncHarness({
      ctx, contextGraphId: CG, store, served, cachedSnapshots: new Map(),
      fetchPage: async ({ phase }, page) => (phase === 'snapshot' ? { ...page, quads: [...ROWS], nextOffset: ROWS.length } : page),
    });
    await harness.run();
    expect(harness.snapshotFetches).toEqual([DANISH]);
    expect(await headOf(store, new Map([[DANISH, ROWS]]))).toMatchObject({ rows: ROWS.length });
  });

  it('leaves the digest of other content alone, and that of a peer that serves no file', async () => {
    system = useSystemLanguage('da-DK');
    const digestsAfter = async (stored: SwmShare, served: SwmShare, locator?: 'graph') => {
      const store = await nodeWith([...stored.meta, ...inGraph(stored)]);
      const [descriptor] = parseGraphScopedSwmRecoveryDescriptors({ contextGraphId: CG, metaQuads: served.meta });
      await takeOverDigestOfDescriptor(store, locator
        ? { ...descriptor!, snapshotSource: { ...descriptor!.snapshotSource, locator: { kind: 'graph', graph: 'urn:graph' } } } : descriptor!, ROWS);
      const found = await store.query(`SELECT ?o WHERE { GRAPH <${fx.metaGraph}> { <${stored.operationSubject}> <${DKG}publicQuadsDigest> ?o } }`);
      return found.type === 'bindings' ? found.bindings.map(({ o }) => o) : [];
    };
    const other = `sha256:${'0'.repeat(64)}`;
    expect(await digestsAfter(withDigest(shareNow('queued-share'), other), shareNow('queued-share'))).toEqual([`"${other}"`]);
    expect(await digestsAfter(shareEarlier('queued-share'), shareNow('queued-share'), 'graph')).toEqual([`"${DANISH}"`]);
    expect(await digestsAfter(shareEarlier('queued-share'), shareNow('queued-share'))).toEqual([`"${EVERYWHERE}"`]);
  });

  it('gives all operations of the content the digest in one write, so that a head with two names can be read at any time', async () => {
    system = useSystemLanguage('da-DK');
    const [own, copy, update] = ['queued-share', 'storage-ack-copy', 'direct-update'].map((id) => shareEarlier(id)) as [SwmShare, SwmShare, SwmShare];
    const other = withDigest(shareNow('other-content'), `sha256:${'0'.repeat(64)}`);
    const store = await nodeWith([...own.meta, ...copy.meta, ...besideTheHead(update), ...besideTheHead(other), ...inGraph(own)]);
    const write = vi.spyOn(store, 'update');
    await takeOverDigestOfDescriptor(store, descriptorOf(shareNow('queued-share')), ROWS);
    expect(write).toHaveBeenCalledTimes(1);
    expect(await digestsOf(store)).toEqual({
      'queued-share': EVERYWHERE, 'storage-ack-copy': EVERYWHERE, 'direct-update': EVERYWHERE, 'other-content': other.digest,
    });
    expect((await headOf(store, new Map([[EVERYWHERE, ROWS]])))?.operations.slice().sort()).toEqual(['queued-share', 'storage-ack-copy']);
  });

  it.each([
    ['that this round comes to', false],
    ['that an earlier round had found here', true],
  ])('waits for the write lock of an asset %s before a private recovery writes there', async (_which, foundEarlier) => {
    system = useSystemLanguage('da-DK');
    const [own, served] = [shareEarlier('queued-share'), shareNow('queued-share')];
    const store = await nodeWith([...own.meta, ...inGraph(own)]);
    const progress = new ManifestBoundSnapshotProgress(collectPublicSnapshotMetadata([...served.meta]), { now: Date.now, retentionTtlMs: 60_000 });
    progress.markResolved(served.digest);
    const writeLocks = new Map<string, Promise<void>>();
    const lock = swmKaWriteLockKey(CG, undefined, UAL);
    let release!: () => void;
    const share = withKeyedLocks(writeLocks, [lock], () => new Promise<void>((done) => { release = done; }));
    const held = writeLocks.get(lock);
    const recovery = recoverPrivate(store, served, writeLocks, foundEarlier ? () => progress : undefined);
    try {
      await vi.waitFor(() => expect(writeLocks.get(lock)).not.toBe(held));
      expect(await digestsOf(store)).toEqual({ 'queued-share': DANISH });
    } finally {
      release();
      await Promise.all([share, recovery]);
    }
    expect(await digestsOf(store)).toEqual({ 'queued-share': EVERYWHERE });
  });

  it.each(['da-DK', 'en-US'])('takes that lock for the look at an asset under every language: %s', async (language) => {
    system = useSystemLanguage(language);
    const asset = descriptorOf(shareNow('queued-share'));
    let locked = false;
    const lockedDuringLook = new Promise<boolean>((seen) => {
      void isGraphAssetHeld({
        withKaWriteLock: async (contextGraphId, subGraphName, kaUal, look) => {
          expect([contextGraphId, subGraphName, kaUal]).toEqual([CG, asset.subGraphName, UAL]);
          locked = true;
          try { return await look(); } finally { locked = false; }
        },
        isGraphAssetMaterialized: async () => { seen(locked); return true; },
      }, CG, asset);
    });
    expect(await lockedDuringLook).toBe(true);
  });

  const publisherOf = async (store: OxigraphStore) => {
    const publicSnapshotStore = new MemoryWorkspaceSnapshotStore();
    for (const digest of [DANISH, EVERYWHERE]) await publicSnapshotStore.putSnapshot({ digest, quads: ROWS });
    return new DKGPublisher({
      store, chain: { chainId: 'none' } as never, eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(), publicSnapshotStore,
    });
  };
  const staging = {
    contextGraphId: CG, kaUal: UAL, assertionVersion: '1', shareOperationId: 'queued-share', quads: ROWS, privateTripleCount: 0,
    publisherPeerId: 'peer-source', accessPolicy: 'public' as const, allowedPeers: [], agentAddress: AUTHOR,
  };

  it('sends an update that was staged right before the digest was taken over', async () => {
    system = useSystemLanguage('da-DK');
    const own = shareEarlier('queued-share');
    const store = await nodeWith([...own.meta, ...inGraph(own)]);
    const publisher = await publisherOf(store);
    const stagedOperation = await publisher.stageKnowledgeAssetSharedWorkingMemoryV1({ ...staging, reuseExistingOperation: true });
    expect(stagedOperation.publicQuadsDigest).toBe(DANISH);
    const send = (publicQuadsDigest: string) => publisher.updateKnowledgeAssetFromStagedSharedWorkingMemoryV1(7n, {
      contextGraphId: CG, stagedOperation: { ...stagedOperation, publicQuadsDigest }, contentScopeVersion: 2, kaUal: UAL, assertionVersion: '1',
      publicTripleCount: ROWS.length, privateTripleCount: 0,
    } as never).then(({ status }) => status as string, (error: Error) => error.message);
    const before = await send(DANISH);
    await takeOverDigestOfDescriptor(store, descriptorOf(shareNow('queued-share')), ROWS);
    expect(await digestsOf(store)).toEqual({ 'queued-share': EVERYWHERE });
    expect(before).not.toMatch(/immutable reference/);
    expect(await send(DANISH)).toBe(before);
    expect(await send(`sha256:${'0'.repeat(64)}`)).toMatch(/differs from its immutable reference/);
  });

  it.each([false, true])('keeps the content for a direct update when the earlier share expires (a peer served it meanwhile: %s)', async (served) => {
    system = useSystemLanguage('da-DK');
    const own = shareEarlier('queued-share');
    const store = await nodeWith([...own.meta, ...inGraph(own)]);
    await (await publisherOf(store)).stageKnowledgeAssetSharedWorkingMemoryV1({ ...staging, shareOperationId: 'direct-update', timestamp: new Date('2026-12-20T12:00:00.000Z') });
    if (served) await recoverPrivate(store, shareNow('queued-share'));
    await removeExpiredSwmOperations({
      store, writeLocks: new Map(), ownedEntities: new Map(), contextGraphId: CG, metaGraph: fx.metaGraph,
      cutoff: '2026-12-10T00:00:00.000Z', storageAckNotRetained: () => '', running: new RunningPublishes(),
    } as never, [own.operationSubject], () => {});
    const digest = served ? EVERYWHERE : DANISH;
    expect(await headOf(store, new Map([[digest, ROWS]]))).toEqual({ operations: ['direct-update'], digest, rows: ROWS.length });
    const left = await store.query(`SELECT ?s WHERE { GRAPH <${own.assertionGraph}> { ?s ?p ?o } }`);
    expect(left.type === 'bindings' && left.bindings.length).toBe(ROWS.length);
  });

  it('goes on with a queued publish when another operation with the same content is on the head', async () => {
    system = useSystemLanguage('da-DK');
    const own = shareEarlier('storage-ack-copy');
    const store = await nodeWith([...own.meta, ...inGraph(own)]);
    const check = (rows: readonly Quad[]) => assertShareIsStored({ store, writeLocks: new Map() } as never, {
      contextGraphId: CG, kaUal: UAL, assertionVersion: '1', shareOperationId: 'queued-share',
    } as never, rows);
    await expect(check(ROWS)).resolves.toBeUndefined();
    await expect(check(ROWS.slice(1))).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
  });

  it('keeps a later share with the same public rows and another private part, and one that a peer serves without a file, but not one whose rows are others', async () => {
    system = useSystemLanguage('da-DK');
    const own = withDigest(fx.share({
      version: 1, operationId: 'queued-share', marker: 'x', ual: UAL, payload: ROWS, sharedAt: LATER, privateTripleCount: 1, privateMerkleRoot: new Uint8Array(32).fill(7),
    }), DANISH);
    const store = await nodeWith([...own.meta, ...inGraph(own)]);
    const served = descriptorOf(shareNow('older-copy'));
    expect(own.meta.some(({ predicate }) => predicate === `${DKG}privateMerkleRoot`)).toBe(true);
    expect(await newerStoredHeadIsMaterialized(store, CG, served)).toBe(true);
    const torn = withDigest(own, `sha256:${'0'.repeat(64)}`);
    expect(await newerStoredHeadIsMaterialized(await nodeWith([...torn.meta, ...inGraph(torn)]), CG, served)).toBe(false);
    const plain = shareEarlier('queued-share', 1, LATER);
    const other = await nodeWith([...plain.meta, ...inGraph(plain)]);
    const withoutFile = { ...served, snapshotSource: { ...served.snapshotSource, locator: { kind: 'graph', graph: 'urn:snapshot' } } } as typeof served;
    expect(await newerStoredHeadIsMaterialized(other, CG, withoutFile)).toBe(true);
    expect(await digestsOf(other)).toEqual({ 'queued-share': DANISH });
    expect(await newerStoredHeadIsMaterialized(other, CG, served)).toBe(true);
    expect(await digestsOf(other)).toEqual({ 'queued-share': EVERYWHERE });
  });

  it.each(['da-DK', 'en-US', 'und'])('reads the held rows once to compare two digests: %s', async (language) => {
    // An empty `LANG` gives `und`, which no text can be sorted by on purpose.
    const empty = language === 'und' ? vi.spyOn(Intl, 'Collator').mockImplementation(function collator() {
      return { resolvedOptions: () => ({ locale: 'und' }) };
    } as never) : undefined;
    if (!empty) system = useSystemLanguage(language);
    try {
      const own = shareEarlier('queued-share');
      const store = await nodeWith([...own.meta, ...inGraph(own)]);
      const query = vi.spyOn(store, 'query');
      expect(await newerStoredHeadIsMaterialized(store, CG, descriptorOf(shareNow('later-copy', 1, LATER)))).toBe(false);
      expect(query.mock.calls.filter(([text]) => text.includes(`GRAPH <${own.assertionGraph}>`))).toHaveLength(1);
    } finally {
      empty?.mockRestore();
    }
  });

  it('proves an earlier share by its content: as the newer share, and before it is published', async () => {
    system = useSystemLanguage('da-DK');
    const newer = shareEarlier('queued-share', 2, LATER);
    const store = await nodeWith([...newer.meta, ...inGraph(newer)]);
    const [descriptor] = parseGraphScopedSwmRecoveryDescriptors({ contextGraphId: CG, metaQuads: shareNow('older', 1).meta });
    expect(await newerStoredHeadIsMaterialized(store, CG, descriptor!)).toBe(true);
    const verify = (expectedPublicQuadsDigest: string) => verifyExactGraphContent(store, {
      graphUri: newer.assertionGraph, publicTripleCount: ROWS.length, expectedMerkleRoot: computeFlatKCRootV10(ROWS, []),
      expectedPublicQuadsDigest, source: 'test',
    } as never);
    expect(await verify(DANISH)).toMatchObject({ status: 'verified' });
    expect(await verify(`sha256:${'0'.repeat(64)}`)).toMatchObject({ status: 'head-mismatch' });
  });
});
