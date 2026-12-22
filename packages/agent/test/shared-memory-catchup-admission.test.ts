import { expect, it, vi } from 'vitest';
import { tryDispatchLegacyCatchup, selectedCatchupState } from '../src/sync/shared-memory-catchup-admission.js';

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
  const start = vi.fn(async () => 'legacy');
  const result = await tryDispatchLegacyCatchup(agent, 'cg', start);
  expect(result.kind).toBe(expected === 'legacy' ? 'dispatched' : expected === 'selected' ? 'preempted' : 'skipped');
  if (result.kind === 'dispatched') expect(result.value).toBe('legacy');
  else expect(selectedCatchupState(agent, 'cg')).toBe(expected);
  expect(start).toHaveBeenCalledTimes(expected === 'legacy' ? 1 : 0);
  expect(check).toHaveBeenCalledTimes(expected === 'selected' ? 0 : 1);
});

it('requires an explicit boolean grant from a compatibility host', async () => {
  const start = vi.fn(async () => 'legacy');
  const result = await tryDispatchLegacyCatchup({
    resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => undefined,
    canUseLegacySharedMemorySyncForContextGraphV1: async () => 'yes' as unknown as boolean,
  }, 'cg', start);
  expect(result).toEqual({ kind: 'skipped' });
  expect(start).not.toHaveBeenCalled();
});

it('distinguishes a missing resolver from an inactive graph', async () => {
  const legacy = vi.fn(async () => true);
  const agent = { canUseLegacySharedMemorySyncForContextGraphV1: legacy };
  expect(selectedCatchupState(agent, 'cg')).toBe('selected');
  expect(await tryDispatchLegacyCatchup(agent, 'cg', async () => 'legacy')).toEqual({ kind: 'preempted' });
  expect(legacy).not.toHaveBeenCalled();
  expect(selectedCatchupState({
    resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => undefined,
  }, 'cg')).toBe('inactive');
});

it('uses the active selected lane if activation occurs during the membership proof', async () => {
  let active = false;
  let release!: (allowed: boolean) => void;
  const proof = new Promise<boolean>(resolve => { release = resolve; });
  const permission = vi.fn(() => proof);
  const start = vi.fn(async () => 'legacy');
  const result = tryDispatchLegacyCatchup({
    resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: 'selected-public', active }),
    canUseLegacySharedMemorySyncForContextGraphV1: permission,
  }, 'cg', start);
  expect(permission).toHaveBeenCalledWith('cg');
  active = true;
  release(true);
  await expect(result).resolves.toEqual({ kind: 'preempted' });
  expect(start).not.toHaveBeenCalled();
});

it('starts legacy in the same turn as the final authority read', async () => {
  let active = false;
  let granted = false;
  const events: string[] = [];
  await tryDispatchLegacyCatchup({
    resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => {
      if (granted) {
        events.push('final check');
        queueMicrotask(() => { active = true; });
      }
      return { lane: 'selected-public', active };
    },
    canUseLegacySharedMemorySyncForContextGraphV1: async () => { granted = true; return true; },
  }, 'cg', async () => { events.push(active ? 'stale' : 'started'); });
  expect(events).toEqual(['final check', 'started']);
  expect(active).toBe(true);
});

it('treats non-callable host hooks as absent and reports void dispatch explicitly', async () => {
  const start = vi.fn(async () => {});
  expect(selectedCatchupState({ resolveRfc64SwmRecoveryRuntimeAuthorityV1: true as never }, 'cg')).toBe('selected');
  const inactive = { resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }) };
  expect(await tryDispatchLegacyCatchup({ ...inactive, canUseLegacySharedMemorySyncForContextGraphV1: 1 as never },
    'cg', start)).toEqual({ kind: 'skipped' });
  expect(start).not.toHaveBeenCalled();
  expect(await tryDispatchLegacyCatchup({ ...inactive, canUseLegacySharedMemorySyncForContextGraphV1: async () => true },
    'cg', start)).toEqual({ kind: 'dispatched', value: undefined });
  expect(start).toHaveBeenCalledOnce();
});

it('reports a skipped request when the caller closed while permission was pending', async () => {
  const grant = Promise.withResolvers<boolean>();
  const dispatch = vi.fn(async () => 'response');
  let closed = false;
  const result = tryDispatchLegacyCatchup({
    resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ lane: null, active: false }),
    canUseLegacySharedMemorySyncForContextGraphV1: () => grant.promise,
  }, 'cg', dispatch, () => closed);
  closed = true;
  grant.resolve(true);
  await expect(result).resolves.toEqual({ kind: 'skipped' });
  expect(dispatch).not.toHaveBeenCalled();
});
