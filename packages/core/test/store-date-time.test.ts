// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import {
  canonicalizeStoreComparisonDateTime as compare,
  canonicalizeTermXsdDateTimeValue as term,
  canonicalizeAssertionSealXsdDateTimeValue as seal,
  canonicalizeAuthorSealStoreXsdDateTimeValue as readSeal,
} from '../src/xsd-date-time.js';

it('compares full precision across a date rollover without changing hashing or seal acceptance', () => {
  const instant = '2024-03-01T00:15:00.0000100+01:00';
  expect(compare(instant)).toBe('2024-02-29T23:15:00.00001Z');
  expect(compare(instant)).not.toBe(compare('2024-02-29T23:15:00.00002Z'));
  expect(compare('2024-02-29T23:15:00.0000Z')).toBe('2024-02-29T23:15:00Z');
  expect(compare('2024-02-29T23:15:00')).toBeNull();
  expect(term(instant)).toBe('2024-02-29T23:15:00Z');
  expect(seal('2024-02-29T23:15:00.00001Z')).toBeNull();
  expect(readSeal(instant)).toBeNull();
});
