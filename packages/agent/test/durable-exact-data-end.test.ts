/** When the rows of selected assets are all here, nothing more is asked for. */
import { describe, expect, it } from 'vitest';
import type { GraphScopedDurableManifestPlan } from '../src/sync/durable-integrity.js';
import { createExactDataEnd } from '../src/sync/requester/durable-data-round.js';

const manifest = {
  descriptors: [{ assertionGraph: 'urn:a', publicTripleCount: 2 }, { assertionGraph: 'urn:none', publicTripleCount: 0 },
    { assertionGraph: 'urn:b', publicTripleCount: 1 }],
  manifestRowCount: 3,
} as unknown as GraphScopedDurableManifestPlan;

/** What the end says after each page. A page is the graphs of its rows; `dropped` rows were sent and not kept. */
function endAfter(pages: readonly string[][], { resumedFromOffset = 0, dropped = 0 } = {}) {
  const end = createExactDataEnd(manifest);
  let nextOffset = resumedFromOffset + dropped;
  return pages.map((graphs) => {
    nextOffset += graphs.length;
    return end({ resumedFromOffset, nextOffset, acceptedQuads: 0, acceptedHeapBytesEstimate: 0,
      pageQuads: graphs.map((graph, row) => ({ graph, subject: `urn:s:${row}`, predicate: 'urn:p', object: '"o"' })) });
  });
}

describe('the end of the rows of selected assets', () => {
  it('is reached with the last row that the metadata counts, over one page or several', () => {
    expect(endAfter([['urn:a', 'urn:a', 'urn:b']])).toEqual(['complete']);
    expect(endAfter([['urn:a'], ['urn:a'], ['urn:b']])).toEqual([false, false, 'complete']);
  });

  it.each<[string, string[][], Parameters<typeof endAfter>[1]]>([
    ['a row is missing', [['urn:a', 'urn:b']], {}],
    ['one asset has a row too many and another one too few', [['urn:a', 'urn:a', 'urn:a']], {}],
    ['a row of another graph came', [['urn:a', 'urn:a', 'urn:b', 'urn:c']], {}],
    ['more rows came than are counted', [['urn:a', 'urn:a', 'urn:b', 'urn:b']], {}],
    ['a row was sent that is not kept', [['urn:a', 'urn:a', 'urn:b']], { dropped: 1 }],
    ['the phase went on from an earlier one', [['urn:a', 'urn:a', 'urn:b']], { resumedFromOffset: 3 }],
  ])('is left to the peer when %s', (_when, pages, options) => {
    expect(endAfter(pages, options).at(-1)).toBe(false);
  });
});
