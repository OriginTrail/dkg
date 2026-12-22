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

it('distinguishes a missing resolver from an inactive graph', async () => {
  const legacy = vi.fn(async () => true);
  expect(await admitSharedMemoryCatchup({ canUseLegacySharedMemorySyncForContextGraphV1: legacy }, 'cg')).toBe('lease-only');
  expect(legacy).not.toHaveBeenCalled();
  expect(await admitSharedMemoryCatchup({
    resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => undefined,
  }, 'cg')).toBe('inactive');
});

it('uses the active selected lane if activation occurs during the membership proof', async () => {
  let active = false;
  let release!: (allowed: boolean) => void;
  const proof = new Promise<boolean>(resolve => { release = resolve; });
  const permission = vi.fn(() => proof);
  const result = admitSharedMemoryCatchup({
    resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: 'selected-public', active }),
    canUseLegacySharedMemorySyncForContextGraphV1: permission,
  }, 'cg');
  expect(permission).toHaveBeenCalledWith('cg');
  active = true;
  release(true);
  await expect(result).resolves.toBe('selected');
});
