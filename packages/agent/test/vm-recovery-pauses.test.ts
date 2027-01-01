import { expect, it } from 'vitest';
import { extendRecoveryPauses, pausedRecoveryOrdinal } from '../src/internal/vm-recovery-pauses.js';

it('prunes expired pauses before falling back to the bounded graph gate', () => {
  const failed = Array.from({ length: 256 }, (_, ordinal) => ({ target: { ordinal } }));
  const full = extendRecoveryPauses(undefined, failed, 100, 10);
  const fresh = new Set([999]);
  expect(full?.size).toBe(256);
  expect(pausedRecoveryOrdinal(full, fresh, 101)(998)).toBe(false);
  const extra = [{ target: { ordinal: 256 } }];
  const overflow = extendRecoveryPauses(full, extra, 101, 10);
  expect(overflow).toBeUndefined();
  expect(pausedRecoveryOrdinal(overflow, fresh, 101)(998)).toBe(true);
  expect(pausedRecoveryOrdinal(overflow, fresh, 101)(999)).toBe(false);
  const pruned = extendRecoveryPauses(new Map(full).set(0, 101), extra, 101, 10);
  expect(pruned?.size).toBe(256);
  expect(pruned?.has(0)).toBe(false);
  expect(pruned?.has(256)).toBe(true);
});
