// SPDX-License-Identifier: Apache-2.0

/**
 * A node has a share, and a peer offers an earlier one of the same version and content with other access settings.
 * The author's store can write letters such as é in another way than this node's own.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { resolveKnowledgeAssetWorkspaceHead } from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { asBlazegraphAnswers, BlazegraphTextStore } from './_helpers/blazegraph-text-store.js';
import { CATCH_UP_LANES } from './_helpers/catch-up-lanes.js';
import { swmFixtures } from './swm-descriptor-fixtures.js';

const CG = 'later-share-keeps-settings';
const UAL = 'did:dkg:otp:20430/0x1111111111111111111111111111111111111111/7';
const fx = swmFixtures(CG);
const ROWS: Quad[] = [{ subject: 'urn:asset:7', predicate: 'urn:says', object: '"café"', graph: '' }];
const TEXTS = { letters: ROWS, escapes: asBlazegraphAnswers(ROWS) };

const open: OxigraphStore[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((store) => store.close())); });

const shareOf = (text: keyof typeof TEXTS, operationId: string, day: string, accessPolicy: 'public' | 'ownerOnly') => fx.share({
  version: 1, operationId, marker: 'x', ual: UAL, payload: TEXTS[text], accessPolicy, sharedAt: new Date(`${day}T12:00:00.000Z`),
});

describe.each(Object.entries(CATCH_UP_LANES))('after two rounds of the %s', (_lane, catchUp) => {
  it.each([['letters', 'escapes'], ['escapes', 'letters']] as const)('a later share in %s has its access settings when a peer offers the earlier one in %s', async (held, served) => {
    for (const store of [new OxigraphStore(), new BlazegraphTextStore()]) {
      open.push(store);
      const later = shareOf(held, 'later', '2026-12-02', 'ownerOnly');
      const earlier = shareOf(served, 'earlier', '2026-12-01', 'public');
      await store.insert([...later.meta, ...ROWS.map((quad) => ({ ...quad, graph: later.assertionGraph }))]);
      const round = { meta: earlier.meta, files: new Map([[earlier.digest, earlier.payload]]) };
      for (let n = 0; n < 2; n += 1) await catchUp(store, CG, round).catch(() => undefined);
      // What a reader of the share gets, also when that is an error.
      const read = await resolveKnowledgeAssetWorkspaceHead({ store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal: UAL })
        .then((head) => ({ operations: head?.shareOperationIds, access: head?.accessPolicy }), String);
      expect(read).toEqual({ operations: ['later'], access: 'ownerOnly' });
    }
  });
});
