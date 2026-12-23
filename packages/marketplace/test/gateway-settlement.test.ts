import { expect, it, vi } from 'vitest';
import { usedCalls } from '../src/gateway-settlement.js';
import { CallBook, type HeldReceipt } from '../src/gateway-book.js';

const receipts = [0, 1, 256, 512, 768, 1024].map(nonce => ({
  subscriptionId: 'sub', seller: '1', callId: String(nonce), request: { nonce: String(nonce) },
} as HeldReceipt));

it('reads four distinct nonce words together and shares a word across calls', async () => {
  const nonceWord = vi.fn(async (_id: string, _seller: bigint, word: bigint) => [2n, 1n, 2n, 3n, 4n][Number(word)]!);
  const result = usedCalls({ nonceWord }, receipts);
  expect(nonceWord).toHaveBeenCalledTimes(4);
  expect(await result).toEqual(new Set(['1', '256', '768']));
  expect(nonceWord.mock.calls.map(call => call[2])).toEqual([0n, 1n, 2n, 3n, 4n]);
});

it('rejects a partial scan when one word is unavailable', async () => {
  const nonceWord = vi.fn(async () => 1n).mockRejectedValueOnce(new Error('unavailable'));
  await expect(usedCalls({ nonceWord }, receipts)).rejects.toThrow('unavailable');
  expect(nonceWord).toHaveBeenCalledTimes(4);
});

it('snapshots a single budget without walking the epoch and invalidates on equal replacements', () => {
  const book = new CallBook();
  const rows = receipts.map((r, i) => ({
    ...r, epoch: 1, budgetIndex: i, request: { ...r.request, maxValueWei: '90' },
  }));
  rows.forEach(row => book.record(row));
  const scan = vi.spyOn(book, 'callsOf');
  const first = book.snapshot(1, ['sub:2']);
  expect(scan).not.toHaveBeenCalled();
  expect(first.views[0]!.charges).toEqual([{ call: rows[2], released: false, value: 90n }]);
  book.record({ ...rows[2]! });
  expect(first.current()).toBe(false);
  expect(book.callsOf(1)).toEqual(rows);
  book.landed(rows[2]!);
  expect(book.snapshot(1, ['sub:2']).views[0]!.charges[0]?.released).toBe(true);
  book.drop(1, 'sub');
  expect(book.snapshot(1, ['sub:2']).views[0]!.charges).toEqual([]);
});
