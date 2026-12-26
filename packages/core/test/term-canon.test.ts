// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { canonicalizeObjectTermForHash } from '../src/crypto/term-canon.js';

const typed = (value: string, type: string) => `"${value}"^^<http://www.w3.org/2001/XMLSchema#${type}>`;

// The comparison with a real store is in packages/publisher/test/term-canon-oracle.test.ts.
describe('the form of a value that is hashed', () => {
  it.each([
    ['a language tag in lower case', '"x"@EN-us', '"x"@en-us'],
    ['a float with the digits a float can hold', typed('0.123456789', 'float'), typed('0.12345679', 'float')],
    ['a whole float with the digits a float can hold', typed('16777217', 'float'), typed('16777216', 'float')],
    ['a double with all its digits', typed('0.123456789', 'double'), typed('0.123456789', 'double')],
    ['the smallest 64-bit integer as an integer', typed('-9223372036854775808', 'long'), typed('-9223372036854775808', 'integer')],
    ['an integer below 64 bits as it is written', typed('-09223372036854775809', 'integer'), typed('-09223372036854775809', 'integer')],
    ['an integer above 64 bits as it is written', typed('+9223372036854775808', 'integer'), typed('+9223372036854775808', 'integer')],
    ['a time west of Greenwich in UTC', typed('2026-06-29T22:30:00-05:30', 'dateTime'), typed('2026-06-30T04:00:00Z', 'dateTime')],
    ['a time east of Greenwich in UTC', typed('2026-06-29T02:00:00+05:30', 'dateTime'), typed('2026-06-28T20:30:00Z', 'dateTime')],
  ])('has %s', (_name, written, hashed) => {
    expect(canonicalizeObjectTermForHash(written)).toBe(hashed);
  });
});
