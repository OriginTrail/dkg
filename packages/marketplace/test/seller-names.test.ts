// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it, vi } from 'vitest';
import type { Gateway } from '../src/gateway.js';
import { activityView, reconciliationView, sellerName } from '../src/seller-names.js';

afterEach(() => { vi.useRealTimers(); });

it('shares in-flight lookups and refreshes per chain and identity after five minutes', async () => {
  vi.useFakeTimers();
  const chain = { getNodeName: vi.fn(async () => '  One\u0000   Two\u202e\u2028Three\n ') };
  expect(await sellerName(chain, 0n)).toBeNull();
  expect(chain.getNodeName).not.toHaveBeenCalled();
  expect(await Promise.all([sellerName(chain, 1n), sellerName(chain, 1n)])).toEqual(['One Two Three', 'One Two Three']);
  chain.getNodeName.mockResolvedValue('😀'.repeat(101));
  vi.advanceTimersByTime(299999);
  expect(await sellerName(chain, 1n)).toBe('One Two Three');
  expect(chain.getNodeName).toHaveBeenCalledTimes(1);
  expect(await sellerName(chain, 2n)).toBe('😀'.repeat(100));
  expect(await sellerName({ getNodeName: async () => '\u0000\n' }, 1n)).toBeNull();
  vi.advanceTimersByTime(1);
  expect(await sellerName(chain, 1n)).toBe('😀'.repeat(100));
});

it('falls back to the numeric identity on failure with a short retry window', async () => {
  vi.useFakeTimers();
  const chain = { getNodeName: vi.fn(async () => 'back').mockRejectedValueOnce(new Error('rpc')) };
  expect(await sellerName(chain, 7n)).toBeNull();
  vi.advanceTimersByTime(29999);
  expect(await sellerName(chain, 7n)).toBeNull();
  vi.advanceTimersByTime(1);
  expect(await sellerName(chain, 7n)).toBe('back');
  expect(chain.getNodeName).toHaveBeenCalledTimes(2);
});

it('adds names only to response copies and shares reads across views', async () => {
  const row = Object.freeze({ seller: 3, cost: '5' });
  const chain = { getNodeName: vi.fn(async () => 'test') };
  const gateway = {
    chain,
    activity: vi.fn(async () => ({ calls: [row], total: 1 })),
    reconciliation: vi.fn(async () => ({ rows: [row], final: true })),
  };
  const g = gateway as unknown as Gateway;
  const expected = { ...row, sellerName: 'test' };
  expect(await activityView(g, 2, 'key')).toEqual({ calls: [expected], total: 1 });
  expect(gateway.activity).toHaveBeenCalledWith(2, 'key');
  expect(await reconciliationView(g, 2)).toEqual({ rows: [expected], final: true });
  expect(row).not.toHaveProperty('sellerName');
  expect(chain.getNodeName).toHaveBeenCalledTimes(1);
});

it('bounds the identity cache while reads are pending and evicts completed reads', async () => {
  const chain = { getNodeName: vi.fn(async () => 'node') };
  const names = Array.from({ length: 1024 }, (_, i) => sellerName(chain, BigInt(i + 1)));
  expect(await sellerName(chain, 1025n)).toBeNull();
  await Promise.all(names);
  expect(await sellerName(chain, 1025n)).toBe('node');
});
