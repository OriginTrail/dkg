import { expect, it, vi } from 'vitest';
import { admitSharedMemoryCatchup } from '../src/sync/shared-memory-catchup-admission.js';

it.each([
  ['selected-public', true, false, 'selected'],
  ['selected-public', false, false, 'pending'],
  ['ordinary-private', true, false, 'inactive'],
  [null, false, true, 'legacy'],
  [null, false, false, 'inactive'],
] as const)('decides %s active=%s legacy=%s as %s', async (lane, active, legacy, expected) => {
  const check = vi.fn(async () => legacy);
  const agent = {
    resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane, active }),
    canUseLegacySharedMemorySyncForContextGraphV1: check,
  };
  expect(await admitSharedMemoryCatchup(agent, 'cg')).toBe(expected);
  expect(check).toHaveBeenCalledTimes(expected === 'selected' ? 0 : 1);
});

it('leaves an old host to its lease and requires explicit legacy permission', async () => {
  expect(await admitSharedMemoryCatchup({}, 'cg')).toBe('selected');
  expect(await admitSharedMemoryCatchup({
    resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => undefined,
  }, 'cg')).toBe('inactive');
});
