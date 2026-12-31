// SPDX-License-Identifier: Apache-2.0

/**
 * What a node holds after it has caught up twice with the same shares. Blazegraph gives letters outside ASCII as
 * escapes and the other stores give the letters, so the author's text and the node's own can differ.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { asBlazegraphAnswers, BlazegraphTextStore } from './_helpers/blazegraph-text-store.js';
import { CATCH_UP_LANES } from './_helpers/catch-up-lanes.js';
import { swmFixtures } from './swm-descriptor-fixtures.js';

const CG = 'share-arrives-once';
const fx = swmFixtures(CG);
const EMOJI = '"party \u{1F389}"';

const open: OxigraphStore[] = [];
afterEach(async () => { await Promise.all(open.splice(0).map((store) => store.close())); });

const shareOf = (kaNumber: number, object: string, author: 'letters' | 'ASCII' = 'letters') => {
  const rows: Quad[] = [{ subject: `urn:asset:${kaNumber}`, predicate: 'urn:says', object, graph: '' }];
  return fx.share({
    version: 1, operationId: `op-${kaNumber}`, marker: 'x', ual: `did:dkg:otp:20430/0x1111111111111111111111111111111111111111/${kaNumber}`,
    payload: author === 'ASCII' ? asBlazegraphAnswers(rows) : rows,
  });
};

describe.each(Object.entries(CATCH_UP_LANES))('after two rounds of the %s', (_lane, catchUp) => {
  /** How often each share was written, and what a user reads of it. A round may end with an error: only what is stored counts. */
  async function afterTwoRounds(store: OxigraphStore, shares: ReadonlyArray<ReturnType<typeof shareOf>>) {
    open.push(store);
    const replace = vi.spyOn(store, 'replaceGraph');
    const round = { meta: shares.flatMap(({ meta }) => meta), files: new Map(shares.map(({ digest, payload }) => [digest, payload])) };
    for (let n = 0; n < 2; n += 1) await catchUp(store, CG, round).catch(() => undefined);
    return Promise.all(shares.map(async ({ assertionGraph }) => {
      const rows = await store.query(`SELECT ?o WHERE { GRAPH <${assertionGraph}> { ?s ?p ?o } }`);
      return { writes: replace.mock.calls.filter(([graph]) => graph === assertionGraph).length, read: rows.type === 'bindings' ? rows.bindings.map(({ o }) => o) : [] };
    }));
  }

  it.each([['é', '"café"'], ['č', '"Žuti čaj"@hr']])('a share with %s was written once, whichever store the author and the node have', async (_what, object) => {
    expect(await afterTwoRounds(new BlazegraphTextStore(), [shareOf(1, object)])).toEqual([{ writes: 1, read: [object] }]);
    expect(await afterTwoRounds(new OxigraphStore(), [shareOf(1, object, 'ASCII')])).toEqual([{ writes: 1, read: [object] }]);
  });

  it('a share with an emoji was written once on a node whose store gives escapes', async () => {
    expect(await afterTwoRounds(new BlazegraphTextStore(), [shareOf(1, EMOJI)])).toEqual([{ writes: 1, read: [EMOJI] }]);
  });

  it('a share with an emoji is here when its author\'s store gives escapes and the one of the node takes letters', async () => {
    const [{ read }] = await afterTwoRounds(new OxigraphStore(), [shareOf(1, EMOJI, 'ASCII')]) as [{ read: string[] }];
    expect(read).toEqual([EMOJI]);
  });

  it.each(['letters', 'ASCII'] as const)('a written-out backslash before u00E9 is still one, from an author whose store gives %s', async (author) => {
    const object = String.raw`"caf\\u00E9"`;
    for (const store of [new OxigraphStore(), new BlazegraphTextStore()]) {
      expect(await afterTwoRounds(store, [shareOf(1, object, author)])).toEqual([{ writes: 1, read: [object] }]);
    }
  });

  it('the others are here when the store can\'t take the one between them', async () => {
    // Every store refuses an escape without its digits.
    const stored = await afterTwoRounds(new OxigraphStore(), [shareOf(1, '"first"'), shareOf(2, String.raw`"\uZZZZ"`), shareOf(3, '"last"')]);
    expect(stored.map(({ read }) => read)).toEqual([['"first"'], [], ['"last"']]);
  });
});
