// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it, vi } from 'vitest';
import { leftAndLanded, nonceCounts, usedCalls } from '../src/nonce-words.js';

const calls = [0, 1, 256, 512, 768, 1024].map((nonce) => ({ callId: `call ${nonce}`, subscriptionId: 'sub', seller: '1', request: { nonce: `${nonce}` } }));

it('reads four distinct nonce words together and shares a word across calls', async () => {
  const nonceWord = vi.fn(async (_id: string, _seller: bigint, word: bigint) => [2n, 1n, 2n, 3n, 4n][Number(word)]!);
  const result = usedCalls({ nonceWord }, calls);
  expect(nonceWord).toHaveBeenCalledTimes(4);
  expect(await result).toEqual(new Set(['call 1', 'call 256', 'call 768']));
  expect(nonceWord.mock.calls).toEqual([0n, 1n, 2n, 3n, 4n].map((word) => ['sub', 1n, word]));
});

it('rejects a partial scan when one word is unavailable', async () => {
  const nonceWord = vi.fn(async () => 1n).mockRejectedValueOnce(new Error('unavailable'));
  await expect(usedCalls({ nonceWord }, calls)).rejects.toThrow('unavailable');
  expect(nonceWord).toHaveBeenCalledTimes(4);
});

it.each([
  ['anchored', false, true], ['anchored', true, true], ['rechecked', false, false], ['rechecked', true, true],
] as const)('counts a used nonce of an %s read, its call seen to land: %s, as landed: %s', (evidence, seenToLand, counts) => {
  expect(nonceCounts(evidence, seenToLand)).toBe(counts);
});

describe('what budgets have left, and which calls landed', () => {
  const [gone, refused] = [new Error('no answer'), new Error('refused')];
  /** Budgets 1 and 0 beside the calls. Each read is answered by its name, and says nothing before. */
  function reading() {
    const asked: string[] = [];
    const answers = new Map<string, { with(value: bigint): void; fails(error: Error): void }>();
    const read = (name: string) => new Promise<bigint>((resolve, reject) => {
      asked.push(name);
      answers.set(name, { with: resolve, fails: reject });
    });
    const both = leftAndLanded({ budgetLeft: (_id, index) => read(`left ${index}`), nonceWord: (_id, _seller, word) => read(`word ${word}`) }, 'sub', [1, 0], calls);
    let ended = false;
    void both.then(() => { ended = true; });
    /** Whether it ended by now, once every answer given had its effect. */
    const isOver = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return ended;
    };
    const words = async (from: number, to: number) => {
      for (let word = from; word <= to; word++) answers.get(`word ${word}`)!.with(1n);
      return isOver();
    };
    return { asked, answer: (name: string) => answers.get(name)!, both, isOver, words };
  }
  const LANDED = { status: 'fulfilled', value: new Set(['call 0', 'call 256', 'call 512', 'call 768', 'call 1024']) };

  it('are asked for at once, and told once both have come, each budget in its place', async () => {
    const { asked, answer, both, isOver, words } = reading();
    expect(asked).toEqual(['left 1', 'left 0', 'word 0', 'word 1', 'word 2', 'word 3']);
    answer('left 0').with(10n);
    answer('left 1').with(11n);
    expect([await isOver(), await words(0, 3)]).toEqual([false, false]);
    expect(asked.slice(6)).toEqual(['word 4']);
    expect(await words(4, 4)).toBe(true);
    expect(await both).toEqual({ left: { status: 'fulfilled', value: [11n, 10n] }, landed: LANDED });
  });

  it('are both told where a balance does not come: every word is asked for all the same, and the other balance waited for', async () => {
    const { asked, answer, both, isOver, words } = reading();
    answer('left 0').fails(gone);
    expect([await isOver(), await words(0, 3), asked.at(-1), await words(4, 4)]).toEqual([false, false, 'word 4', false]);
    answer('left 1').with(11n);
    expect(await isOver()).toBe(true);
    expect(await both).toEqual({ left: { status: 'rejected', reason: gone }, landed: LANDED });
  });

  it.each([['left 0', 'left 1'], ['left 1', 'left 0']])('tell why the balance listed first did not come, where two do not: %s fails, then the nonces come, then %s fails', async (first, last) => {
    const { answer, both, isOver, words } = reading();
    const fail = (name: string) => answer(name).fails(name === 'left 1' ? refused : gone);
    fail(first);
    expect([await words(0, 3), await words(4, 4)]).toEqual([false, false]);
    fail(last);
    expect(await isOver()).toBe(true);
    expect(await both).toEqual({ left: { status: 'rejected', reason: refused }, landed: LANDED });
  });

  it('are both told where a nonce does not come: the balances are waited for', async () => {
    const { asked, answer, both, isOver } = reading();
    answer('word 1').fails(refused);
    answer('left 1').with(11n);
    expect([await isOver(), asked.length]).toEqual([false, 6]);
    answer('left 0').with(10n);
    expect(await isOver()).toBe(true);
    expect(await both).toEqual({ left: { status: 'fulfilled', value: [11n, 10n] }, landed: { status: 'rejected', reason: refused } });
  });
});
