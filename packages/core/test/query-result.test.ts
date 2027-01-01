// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { isViewQuerySemantics, VIEW_QUERY_SEMANTICS } from '../src/query-result.js';

describe('view semantics on the public query wire', () => {
  it('accepts both supported matching modes', () => {
    expect([...VIEW_QUERY_SEMANTICS].sort()).toEqual(['merged', 'per-asset']);
    expect(isViewQuerySemantics('merged')).toBe(true);
    expect(isViewQuerySemantics('per-asset')).toBe(true);
  });

  it('rejects unknown spellings and values that only coerce to a supported mode', () => {
    for (const invalid of [undefined, null, '', 'MERGED', 'per_asset', 'merged ', ['merged'], { toString: () => 'merged' }]) {
      expect(isViewQuerySemantics(invalid)).toBe(false);
    }
  });
});
