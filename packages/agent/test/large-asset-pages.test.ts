// SPDX-License-Identifier: Apache-2.0
// An asset beyond one answer of the store. Runs on Oxigraph here, and once more on Blazegraph in its lane.
import { expect, it } from 'vitest';
import { EXACT_GRAPH_EXPORT_MAX_ROWS, readExactGraph } from '@origintrail-official/dkg-storage';
import { createGraphMembershipSnapshot } from '../src/sync/graph-membership-snapshot.js';
import { createResponderPageOnlyExactDataSessionMemo, readExactDataSessionPage } from '../src/sync/responder/exact-data-session.js';
import { createSyncResponderSnapshotBudget } from '../src/sync/responder/snapshot-budget.js';
import { confirmedAsset } from './_helpers/confirmed-asset.js';
import { openLaneStore } from './_helpers/lane-store.js';

/** Seven values of one entity. Some differ only in their kind. */
const VALUES = ['"1"', '"1"@en', '"1"^^<http://www.w3.org/2001/XMLSchema#integer>', '"two\\nlines and a \\"quote\\""', '"Größe 🙂"',
  'urn:value', 'https://example.org/?a=1&b=2'];

it('reads a large asset back, and sends it in pages, with every triple once', async () => {
  const { store, close } = await openLaneStore();
  try {
    const contextGraphId = 'large-asset';
    const { assetUal, graph, payload, metadata } = confirmedAsset(contextGraphId, 1, EXACT_GRAPH_EXPORT_MAX_ROWS + 616, index => ({
      subject: `urn:entity:${String(Math.floor(index / VALUES.length)).padStart(4, '0')}`, predicate: 'urn:predicate', object: VALUES[index % VALUES.length]!,
    }));
    await store.insert([...metadata, ...payload]);
    const expected = payload.map(({ subject, predicate, object }) => `${subject} ${predicate} ${object}`).sort();

    const back = await readExactGraph(store, graph, { expectedQuadCount: payload.length, profile: 'bounded-single-result', askSizeFirst: true });
    expect(back.map(({ subject, predicate, object }) => `${subject} ${predicate} ${object}`).sort()).toEqual(expected);

    // Pages of 1,000 rows end at each of the seven places in an entity, so also between two values that differ only in their kind.
    for (const [limit, expectedPages] of [[8_192, [8_192, 8_192, 616]], [1_000, Array(17).fill(1_000)]] as const) {
      const budget = createSyncResponderSnapshotBudget({ maxRows: 1, maxBytesEstimate: 1024 * 1024, maxSnapshotRows: 1, maxSnapshotBytesEstimate: 1024 });
      const session = { store, contextGraphId, assetUals: [assetUal], sinceBatchId: null, graphMembership: createGraphMembershipSnapshot([]),
        exactGraphReadMode: 'page-only' as const, exactGraphPlanCacheKey: 'member',
        exactGraphPlanMemo: createResponderPageOnlyExactDataSessionMemo(60_000, 1, budget) };
      const sent: string[] = [];
      const pages: number[] = [];
      for (;;) {
        const { rows } = await readExactDataSessionPage({ ...session, offset: sent.length, limit, maxPageBytes: 4 * 1024 * 1024 });
        if (rows.length === 0) break;
        pages.push(rows.length);
        sent.push(...rows.map(({ s, p, o }) => `${s} ${p} ${o}`));
      }
      expect(pages).toEqual(expectedPages);
      expect(sent.sort()).toEqual(expected);
    }
  } finally { await close(); }
});
