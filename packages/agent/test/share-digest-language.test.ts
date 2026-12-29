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
import { afterEach, describe, expect, it } from 'vitest';
import type { OperationContext } from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, resolveKnowledgeAssetWorkspaceHead, resolveKnowledgeAssetWorkspaceHeadPublicQuads } from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { digestInOrderOf, environmentWithLanguage, languageDependentRows, useSystemLanguage } from '../../../scripts/testing/system-language.js';
import { verifyExactGraphContent } from '../src/exact-graph-content-verifier.js';
import { parseGraphScopedSwmRecoveryDescriptors } from '../src/sync/graph-scoped-swm-recovery.js';
import { takeOverDigestOfDescriptor } from '../src/sync/requester/swm-earlier-digest.js';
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

describe('a node with another system language', () => {
  const lanes = {
    'catch-up of shared memory': async (store: OxigraphStore, served: Served) => {
      await makeSwmSyncHarness({ ctx, contextGraphId: CG, store, served }).run();
    },
    'recovery of a private graph': async (store: OxigraphStore, served: Served) => {
      const publicSnapshotStore = new MemoryWorkspaceSnapshotStore();
      await publicSnapshotStore.putSnapshot({ digest: served.digest, quads: served.payload });
      await recoverContextGraphSwm({
        ctx, remotePeerId: 'peer-curator', contextGraphId: CG, deadline: Number.MAX_SAFE_INTEGER,
        fetchSyncPages: async (...[, , , , phase]: unknown[]) => recoveryPage(phase === 'meta' ? [...served.meta] : []),
        processSharedMemoryBatch: async (dataQuads: Quad[], metaQuads: Quad[]) => ({
          verifiedData: dataQuads, verifiedMeta: metaQuads, entityCreators: [], droppedDataTriples: 0,
        }),
        ...completeRecoveryApplyDeps(store),
        store, publicSnapshotStore, ensureContextGraph: async () => {}, setCheckpoint: () => {}, deleteCheckpoint: () => {},
      });
    },
  };

  describe.each(Object.entries(lanes))('%s', (_lane, sync) => {
    it.each([
      ['under the same operation', shareNow('queued-share')],
      ['under the operation of a Core that signed it', shareNow('storage-ack-copy')],
    ])('keeps the operation a queued publish waits for when a peer serves the same content %s', async (_how, served) => {
      system = useSystemLanguage('da-DK');
      const own = shareEarlier('queued-share');
      const store = await nodeWith([...own.meta, ...inGraph(own)]);

      for (let round = 0; round < 2; round++) {
        await sync(store, served);
        expect(await headOf(store, new Map([[served.digest, ROWS], [own.digest, ROWS]])))
          .toEqual({ operations: ['queued-share'], digest: EVERYWHERE, rows: ROWS.length });
      }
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
