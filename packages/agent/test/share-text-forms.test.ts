// SPDX-License-Identifier: Apache-2.0

/**
 * Shares with letters such as é, or an emoji, between nodes with different
 * stores. Blazegraph gives such rows back in ASCII and the other stores with
 * their letters, so the author's digest can be over another text than the one
 * that the holder's store gives. Runs on Blazegraph itself as well.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeFlatKCRootV10, resolveKnowledgeAssetWorkspaceHead, rowsForEveryStore, workspacePublicQuadsDigest } from '@origintrail-official/dkg-publisher';
import { GraphManager, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { digestInOrderOf, useSystemLanguage } from '../../../scripts/testing/system-language.js';
import { verifyExactGraphContent } from '../src/exact-graph-content-verifier.js';
import { parseGraphScopedSwmRecoveryDescriptors } from '../src/sync/graph-scoped-swm-recovery.js';
import { newerStoredHeadIsMaterialized } from '../src/sync/requester/swm-stored-head-proof.js';
import { asBlazegraphAnswers, BlazegraphTextStore, LettersStore, ROWS_WITH_LETTERS as ROWS } from './_helpers/blazegraph-text-store.js';
import { CATCH_UP_LANES, type ServedShares } from './_helpers/catch-up-lanes.js';
import { openLaneStore } from './_helpers/lane-store.js';
import { swmFixtures, type SwmShare } from './swm-descriptor-fixtures.js';

const CG = 'shares-and-letters';
const UAL = 'did:dkg:otp:20430/0x1111111111111111111111111111111111111111/7';
const fx = swmFixtures(CG);
const [EARLIER, SHARED_AT, LATER] = ['2026-11-30', '2026-12-01', '2026-12-02'].map((day) => new Date(`${day}T12:00:00.000Z`)) as [Date, Date, Date];

/** The share as an author records and serves it, by the text that its store gives. */
const authors = { letters: (rows: Quad[]) => rows, ASCII: (rows: Quad[]) => asBlazegraphAnswers(rows) };
type Text = keyof typeof authors;
const shareBy = (text: Text, operationId: string, { version = 1, sharedAt = SHARED_AT, rows = ROWS, accessPolicy = 'public' as 'public' | 'ownerOnly' } = {}): SwmShare =>
  fx.share({ version, operationId, marker: 'x', ual: UAL, payload: authors[text](rows), sharedAt, accessPolicy });
const descriptorOf = (share: SwmShare) => parseGraphScopedSwmRecoveryDescriptors({ contextGraphId: CG, metaQuads: share.meta })[0]!;

const closing: Array<() => Promise<unknown>> = [];
afterEach(async () => { await Promise.all(closing.splice(0).map((close) => close())); });
const stores: Record<string, () => Promise<TripleStore>> = {
  'that gives letters': async () => { const store = new LettersStore(); closing.push(() => store.close()); return store; },
  'that gives ASCII': async () => { const store = new BlazegraphTextStore(); closing.push(() => store.close()); return store; },
  'of this test run': async () => { const { store, close } = await openLaneStore(); closing.push(close); return store; },
};

const oneShare = (share: SwmShare): ServedShares => ({ meta: share.meta, files: new Map([[share.digest, share.payload]]) });
const lanes = Object.entries(CATCH_UP_LANES).map(([lane, round]) => [lane, async (store: TripleStore, served: SwmShare) => {
  const { incomplete } = await round(store, CG, oneShare(served));
  return { incomplete };
}] as const);

const everyPair = (['letters', 'ASCII'] as const).flatMap((held) => (['letters', 'ASCII'] as const).map((served) => ({ held, served })));

describe.each(Object.entries(stores))('a node with a store %s', (_store, open) => {
  const nodeWith = async (share: SwmShare) => {
    const store = await open();
    await store.insert([...share.meta, ...rowsForEveryStore(share.payload).map((quad) => ({ ...quad, graph: share.assertionGraph }))]);
    const replace = vi.spyOn(store as Required<TripleStore>, 'replaceGraph');
    return { store, rewrites: () => replace.mock.calls.filter(([graph]) => graph === share.assertionGraph).length };
  };
  /** The share as every reader finds it, and what the store holds of it in letters. */
  const shareIn = async (store: TripleStore) => {
    const head = await resolveKnowledgeAssetWorkspaceHead({ store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal: UAL });
    const rows = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${head!.assertionGraph}> { ?s ?p ?o } }`);
    return {
      operations: head!.shareOperationIds, version: head!.assertionVersion, digest: head!.publicQuadsDigest, access: head!.accessPolicy,
      content: workspacePublicQuadsDigest((rows.type === 'bindings' ? rows.bindings : []).map(({ s, p, o }) => ({ subject: s!, predicate: p!, object: o! }))),
    };
  };
  const content = (rows: Quad[]) => digestInOrderOf('en-US', rows);

  describe.each(lanes)('%s', (_lane, sync) => {
    it.each(everyPair)('knows a share again that it has under the digest of the $held when a peer serves that of the $served', async ({ held, served }) => {
      const { store, rewrites } = await nodeWith(shareBy(held, 'queued-share'));
      const offered = shareBy(served, 'queued-share');
      for (let round = 0; round < 2; round += 1) {
        expect(await sync(store, offered)).toEqual({ incomplete: 0 });
        expect(await shareIn(store)).toEqual({ operations: ['queued-share'], version: '1', digest: offered.digest, access: 'public', content: content(ROWS) });
      }
      expect(rewrites()).toBe(0);
    });

    it.each(everyPair)('keeps the operation that a queued publish waits for, held: $held, served: $served', async ({ held, served }) => {
      const { store, rewrites } = await nodeWith(shareBy(held, 'queued-share'));
      const copy = shareBy(served, 'storage-ack-copy', { sharedAt: LATER });
      for (let round = 0; round < 2; round += 1) await sync(store, copy);
      expect(await shareIn(store)).toMatchObject({ operations: ['queued-share'], digest: copy.digest, content: content(ROWS) });
      expect(rewrites()).toBe(0);
    });

    it.each(everyPair)('keeps a later share and a newer version when a peer offers an older one, held: $held, served: $served', async ({ held, served }) => {
      const newRows = [...ROWS.slice(1), { ...ROWS[0]!, object: '"thé"' }];
      for (const [version, sharedAt] of [[1, LATER], [2, SHARED_AT]] as const) {
        const { store, rewrites } = await nodeWith(shareBy(held, 'new-share', { version, sharedAt, rows: newRows }));
        for (let round = 0; round < 2; round += 1) expect(await sync(store, shareBy(served, 'old-share', { sharedAt: EARLIER }))).toEqual({ incomplete: 0 });
        expect(await shareIn(store)).toMatchObject({ operations: ['new-share'], version: String(version), content: content(newRows) });
        expect(rewrites()).toBe(0);
      }
    });

    it.each(everyPair)('keeps the access settings of a later share when a peer offers the same content with the earlier ones, held: $held, served: $served', async ({ held, served }) => {
      const { store, rewrites } = await nodeWith(shareBy(held, 'new-share', { sharedAt: LATER, accessPolicy: 'ownerOnly' }));
      const offered = shareBy(served, 'old-share', { sharedAt: EARLIER });
      for (let round = 0; round < 2; round += 1) {
        expect(await sync(store, offered)).toEqual({ incomplete: 0 });
        expect(await shareIn(store)).toEqual({ operations: ['new-share'], version: '1', digest: offered.digest, access: 'ownerOnly', content: content(ROWS) });
      }
      expect(rewrites()).toBe(0);
    });

    it.each(['letters', 'ASCII'] as const)('takes a share that it does not have yet and knows it again, served: %s', async (served) => {
      const store = await open();
      const offered = shareBy(served, 'first-share');
      const replace = vi.spyOn(store as Required<TripleStore>, 'replaceGraph');
      for (let round = 0; round < 2; round += 1) expect(await sync(store, offered)).toEqual({ incomplete: 0 });
      expect(await shareIn(store)).toEqual({ operations: ['first-share'], version: '1', digest: offered.digest, access: 'public', content: content(ROWS) });
      expect(replace.mock.calls.filter(([graph]) => graph === offered.assertionGraph)).toHaveLength(1);
    });

    it.each(everyPair)('takes other content that only looks alike, held: $held, served: $served', async ({ held, served }) => {
      // The six characters \u00E9, and not the letter that they name.
      const lookalike = [{ ...ROWS[0]!, object: String.raw`"caf\\u00E9"` }, ...ROWS.slice(1)];
      const { store, rewrites } = await nodeWith(shareBy(held, 'old-share', { rows: lookalike }));
      await sync(store, shareBy(served, 'new-share', { sharedAt: LATER }));
      expect(await shareIn(store)).toMatchObject({ operations: ['new-share'], content: content(ROWS) });
      expect(rewrites()).toBe(1);
    });
  });

  it('knows a share again that a node with another system language named by its own order', async () => {
    const system = useSystemLanguage('da-DK');
    try {
      const own = shareBy('ASCII', 'queued-share');
      const earlier = digestInOrderOf('da-DK', own.payload);
      const { store, rewrites } = await nodeWith({ ...own, meta: own.meta.map((row) => (row.object === `"${own.digest}"` ? { ...row, object: `"${earlier}"` } : row)) });
      await lanes[0]![1](store, shareBy('letters', 'queued-share'));
      expect(await shareIn(store)).toMatchObject({ operations: ['queued-share'], digest: content(ROWS) });
      expect(rewrites()).toBe(0);
    } finally { system.end(); }
  });

  it.each(everyPair)('reads the held rows once to find out that its share is the later one, held: $held, served: $served', async ({ held, served }) => {
    const own = shareBy(held, 'new-share', { sharedAt: LATER, rows: [...ROWS.slice(1), { ...ROWS[0]!, object: '"thé"' }] });
    const { store } = await nodeWith(own);
    const query = vi.spyOn(store, 'query');
    expect(await newerStoredHeadIsMaterialized(store, CG, descriptorOf(shareBy(served, 'old-share')))).toBe(true);
    expect(query.mock.calls.filter(([text]) => text.includes(`GRAPH <${own.assertionGraph}>`))).toHaveLength(1);
  });

  it.each(['letters', 'ASCII'] as const)('proves published rows for an operation that named them by their %s', async (text) => {
    const store = await open();
    await store.insert(ROWS.map((quad) => ({ ...quad, graph: 'urn:published' })));
    const operation = shareBy(text, 'queued-share');
    const other = [{ ...operation.payload[0]!, object: '"tea"' }, ...operation.payload.slice(1)];
    const verify = (expectedPublicQuadsDigest: string, operationQuads?: Quad[]) => verifyExactGraphContent(store, {
      graphUri: 'urn:published', publicTripleCount: ROWS.length, expectedMerkleRoot: computeFlatKCRootV10(ROWS, []),
      expectedPublicQuadsDigest, operationQuads, source: 'test',
    });
    const verified = await verify(operation.digest, operation.payload);
    if (verified.status !== 'verified') throw new Error(verified.status);
    const namedOtherwise = workspacePublicQuadsDigest(verified.quads) !== operation.digest;
    expect(verified.equivalentOperationDigest).toBe(namedOtherwise ? operation.digest : undefined);
    for (const rows of [undefined, other]) {
      const byDigest = await verify(operation.digest, rows);
      expect(byDigest.status).toBe('verified');
      expect(byDigest).not.toHaveProperty('equivalentOperationDigest');
    }
    for (const rows of [undefined, operation.payload, other]) expect(await verify(`sha256:${'0'.repeat(64)}`, rows)).toMatchObject({ status: 'head-mismatch' });
  });

  it('gives rows whose digest is found from their letters, and the other way round', async () => {
    const store = await open();
    await store.insert(ROWS.map((quad) => ({ ...quad, graph: 'urn:letters' })));
    const read = await store.query('CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <urn:letters> { ?s ?p ?o } }');
    if (read.type !== 'quads') throw new Error('no rows');
    const asRead = digestInOrderOf('en-US', read.quads);
    expect(workspacePublicQuadsDigest(ROWS, asRead)).toBe(asRead);
    expect(workspacePublicQuadsDigest(read.quads, content(ROWS))).toBe(content(ROWS));
    expect(read.quads.map(({ subject }) => subject)).toContain('urn:asset:kafić');
    const letters = await store.query(`SELECT ?o WHERE { GRAPH <urn:letters> { <urn:asset:letters> <urn:says:0> ?o } }`);
    expect(letters).toMatchObject({ bindings: [{ o: ROWS[0]!.object }] });
  });
});
