// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { arrivalDelay } from './share-arrivals';

const LIMIT_MS = 15_000;
/** The share was made at 12:00:00.400 of the machine's own time, which the log has too. */
const sent = { op: 'op-1', at: new Date(2026, 0, 2, 12, 0, 0, 400).getTime() };
const applied = (second: number, { peer = 'author', op = 'op-1' } = {}): string =>
  `2026-01-02 12:00:${String(second).padStart(2, '0')} share 1f [DKGAgent] ka_publish_lifecycle event=swm_update_applied role=receiver peer=${peer} shareOperationId=${op} result=ok`;
const delay = (...lines: string[]): number | null => arrivalDelay(lines, 'author', sent, LIMIT_MS);

it('tells a slow Core from a fast one, although both are looked at only afterwards', () => {
  expect(delay(applied(1))).toBe(600);
  expect(delay(applied(13))).toBe(12_600);
});

it('does not count what was applied after the limit', () => {
  expect(delay(applied(15))).toBe(14_600);
  expect(delay(applied(16))).toBeNull();
});

it('takes an arrival in the second of the share for one without a delay', () => {
  expect(delay(applied(0))).toBe(0);
});

it('counts neither the share of another peer nor another share', () => {
  expect(delay(applied(1, { peer: 'somebody' }), applied(1, { op: 'op-2' }))).toBeNull();
  expect(delay(applied(1, { op: 'op-2' }), applied(2))).toBe(1_600);
});
