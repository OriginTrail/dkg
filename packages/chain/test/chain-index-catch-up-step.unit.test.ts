// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';

import { ChainIndexCatchUpStep } from '../src/chain-index/chain-index-catch-up-step.js';

const HOLDBACK_BLOCKS = 5;

/** What becomes of a page: it arrives with that many logs, or it fails. */
type Outcome = number | 'fails';

/** An index settled at block 95, with regular pages of 2,000 blocks and wide ones of up to 9,000. */
function climber() {
  const step = new ChainIndexCatchUpStep(2_000, 9_000);
  let settled = 95;
  return {
    reset: () => step.reset(),
    /** Asks for one page per outcome on the way to `head`, and returns their widths. */
    climbTo: (head: number, outcomes: readonly Outcome[]): number[] => outcomes.map((outcome) => {
      const through = step.through(settled, head);
      const blocks = through - settled;
      if (outcome === 'fails') {
        step.failed(blocks);
      } else {
        step.fetched(blocks, outcome, through >= head - HOLDBACK_BLOCKS);
        settled = Math.min(through, head - HOLDBACK_BLOCKS);
      }
      return blocks;
    }),
  };
}

describe('ChainIndexCatchUpStep', () => {
  it('gives a wide page its second try in every catch-up', () => {
    const { climbTo } = climber();

    // The page that catches up is narrower than the one that failed.
    expect(climbTo(11_500, [0, 'fails', 0, 0])).toEqual([2_000, 9_000, 2_000, 7_405]);
    expect(climbTo(50_000, ['fails', 0, 0, 0])).toEqual([9_000, 2_000, 9_000, 9_000]);
  });

  it('forgets no failure before the page that catches up has arrived', () => {
    const { climbTo } = climber();

    // The last page is the second one in a row to fail: what is left comes in halves of it.
    expect(climbTo(11_500, [0, 'fails', 0, 'fails', 0, 0]))
      .toEqual([2_000, 9_000, 2_000, 7_405, 2_000, 3_702]);
    // The new last page fails too, and the head moves on: still no wider than that.
    expect(climbTo(11_501, ['fails'])).toEqual([1_704]);
    expect(climbTo(20_000, [0, 0, 0, 0])).toEqual([2_000, 3_702, 3_702, 799]);
    // Now it has caught up, and the next catch-up starts at full width.
    expect(climbTo(50_000, [0, 0])).toEqual([9_000, 9_000]);
  });

  it('remembers one failed wide page when the regular page after it fails too', () => {
    const { climbTo } = climber();

    // The wide page still gets its second try, and that one failing halves the width.
    expect(climbTo(100_000, [0, 'fails', 'fails', 0, 'fails', 0, 0]))
      .toEqual([2_000, 9_000, 2_000, 2_000, 9_000, 2_000, 4_500]);
  });

  it('forgets a failed page once a wider one has arrived', () => {
    const { climbTo } = climber();

    // 8,000 logs in 9,000 blocks: the next page has half the width, and fails.
    expect(climbTo(100_000, [0, 8_000, 'fails', 0, 0])).toEqual([2_000, 9_000, 4_500, 2_000, 9_000]);
    // So the next one to fail is a first failure again.
    expect(climbTo(100_000, ['fails', 0, 0])).toEqual([9_000, 2_000, 9_000]);
  });

  it('starts over after a reset', () => {
    const { climbTo, reset } = climber();

    // Two failures cap the width, a third one is noted, and few logs would allow a wide page.
    expect(climbTo(100_000, [0, 'fails', 0, 'fails', 0, 'fails', 0]))
      .toEqual([2_000, 9_000, 2_000, 9_000, 2_000, 4_500, 2_000]);
    reset();
    expect(climbTo(100_000, [0, 'fails', 0, 0])).toEqual([2_000, 9_000, 2_000, 9_000]);
  });
});
