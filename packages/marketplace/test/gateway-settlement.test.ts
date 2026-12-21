import { expect, it, vi } from 'vitest';
import { usedCalls } from '../src/gateway-settlement.js';
import type { HeldReceipt } from '../src/gateway-book.js';

const receipts = [0, 1, 256, 512, 768, 1024].map(nonce => ({
  subscriptionId: 'sub', seller: '1', callId: String(nonce), request: { nonce: String(nonce) },
} as HeldReceipt));

it('reads four distinct nonce words together and shares a word across calls', async () => {
  const nonceWord = vi.fn(async () => 1n);
  const result = usedCalls({ nonceWord }, receipts);
  expect(nonceWord).toHaveBeenCalledTimes(4);
  expect(await result).toEqual(new Set(['0', '256', '512', '768', '1024']));
  expect(nonceWord).toHaveBeenCalledTimes(5);
});

it('rejects a partial scan when one word is unavailable', async () => {
  const nonceWord = vi.fn(async () => 1n).mockRejectedValueOnce(new Error('unavailable'));
  await expect(usedCalls({ nonceWord }, receipts)).rejects.toThrow('unavailable');
  expect(nonceWord).toHaveBeenCalledTimes(4);
});
