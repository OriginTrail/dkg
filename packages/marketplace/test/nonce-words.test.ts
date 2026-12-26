// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { usedCalls } from '../src/nonce-words.js';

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
