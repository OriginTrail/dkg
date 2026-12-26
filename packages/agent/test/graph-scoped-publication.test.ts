import { afterEach, expect, it, vi } from 'vitest';
import type { AtomicAssetReplacement, TripleStore } from '@origintrail-official/dkg-storage';
import type { VerifiedGraphScopedAsset } from '../src/sync/requester/graph-scoped-materialization.js';
import { executeGraphScopedPublication, type HeldCopyComparison } from '../src/sync/requester/graph-scoped-publication.js';
import { prepareGraphScopedReplacementUnderLock, type HeldCopy } from '../src/sync/requester/graph-scoped-replacement.js';
vi.mock('../src/sync/requester/graph-scoped-replacement.js', () => ({ prepareGraphScopedReplacementUnderLock: vi.fn() }));
afterEach(() => vi.resetAllMocks());
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
const assets = [1, 2].map(n => ({ ual: `urn:publication:${n}`, metaGraph: 'urn:publication:meta' } as VerifiedGraphScopedAsset));
const replacements = assets.map(a => ({ metadataSubject: a.ual } as AtomicAssetReplacement));
function run(publish: () => Promise<void>) {
  return executeGraphScopedPublication({ store: { getPressureSnapshot: () => ({ normalInflightLimit: 2 }) } as TripleStore, assets, options: {}, assertCurrent: () => {},
    requireCurrentMetadata: true, stale: () => 'stale' as const, complete: () => 'applied' as const,
    publish, quarantine: async () => {} });
}
it.each([false, true])('overlaps bounded preparation and drains every read before releasing locks (reject=%s)', async reject => {
  const entered = [deferred(), deferred()], release = [deferred(), deferred()];
  const failure = new Error('first member failed');
  let calls = 0;
  vi.mocked(prepareGraphScopedReplacementUnderLock).mockImplementation(async ({ asset }) => {
    const index = assets.findIndex(a => a.ual === asset.ual);
    if (calls++ < 2) {
      entered[index]!.resolve(); await release[index]!.promise;
      if (reject && index === 0) throw failure;
    }
    return { replacement: replacements[index]!, heldCopy: 'other' };
  });
  const publish = vi.fn(async () => {});
  const pending = run(publish);
  const result = pending.then(value => ({ value }), error => ({ error }));
  let settled = false; void result.then(() => { settled = true; });
  let next: Promise<unknown> | undefined;
  try {
    await Promise.all(entered.map(x => x.promise));
    expect(calls).toBe(2); expect(publish).not.toHaveBeenCalled();
    release[0]!.resolve(); await new Promise(r => setTimeout(r, 10));
    expect(settled).toBe(false); expect(publish).not.toHaveBeenCalled();
    // The second publication must not prepare while the first still owns a read.
    next = run(vi.fn(async () => {}));
    await new Promise(r => setTimeout(r, 10)); expect(calls).toBe(2);
    release[1]!.resolve();
    expect(await result).toEqual(reject ? { error: failure } : { value: 'applied' });
    if (reject) expect(publish).not.toHaveBeenCalled();
    else expect(publish).toHaveBeenCalledWith(replacements, {});
    expect(await next).toBe('applied');
  } finally { release.forEach(x => x.resolve()); await Promise.allSettled([pending, ...(next ? [next] : [])]); }
});
it('skips the write only when the caller allows it, every member is held, and the binding is unchanged', async () => {
  const copies: HeldCopy[] = ['exact', 'exact'];
  vi.mocked(prepareGraphScopedReplacementUnderLock).mockImplementation(async ({ asset, compareHeldCopy }) => {
    const index = assets.findIndex(a => a.ual === asset.ual);
    return { replacement: replacements[index]!, heldCopy: compareHeldCopy ? copies[index]! : 'unknown' };
  });
  const base = { store: { getPressureSnapshot: () => ({ normalInflightLimit: 2 }) } as TripleStore, assets, options: {},
    assertCurrent: () => {}, requireCurrentMetadata: true, stale: () => 'stale' as const, complete: () => 'applied' as const };
  const publish = vi.fn(async () => {});
  const quarantine = vi.fn(async () => {});
  const onContentAdded = vi.fn();
  const heldCopy = { onContentAdded, unchanged: () => 'unchanged' as const };

  const compared = () => vi.mocked(prepareGraphScopedReplacementUnderLock).mock.calls.splice(0).map(([{ compareHeldCopy }]) => compareHeldCopy);
  await expect(executeGraphScopedPublication({ ...base, publish, quarantine, heldCopy })).resolves.toBe('unchanged');
  expect(publish).not.toHaveBeenCalled();
  expect(compared()).toEqual([true, true]);
  // Without the caller's leave the stored copies are not even compared.
  await expect(executeGraphScopedPublication({ ...base, publish, quarantine })).resolves.toBe('applied');
  expect(publish).toHaveBeenCalledTimes(1);
  expect(compared()).toEqual([false, false]);
  // One member that is not held writes every member, as before.
  copies[1] = 'unknown';
  await expect(executeGraphScopedPublication({ ...base, publish, quarantine, heldCopy })).resolves.toBe('applied');
  expect(publish).toHaveBeenLastCalledWith(replacements, {});
  // A binding that changed meanwhile is written and quarantined, as before.
  copies[1] = 'exact';
  await expect(executeGraphScopedPublication({ ...base, publish, quarantine, heldCopy, shouldQuarantineCommitted: () => true }))
    .resolves.toBe('quarantined');
  expect(publish).toHaveBeenCalledTimes(3);
  expect(quarantine).toHaveBeenCalledOnce();
  expect(onContentAdded).not.toHaveBeenCalled();
});
/** As the preparation does without a comparison too: a copy of another version, or none, is `other`. */
function holds(copies: readonly HeldCopy[]) {
  vi.mocked(prepareGraphScopedReplacementUnderLock).mockImplementation(async ({ asset, compareHeldCopy }) => {
    const index = assets.findIndex(a => a.ual === asset.ual);
    const copy = copies[index]!;
    return { replacement: replacements[index]!, heldCopy: compareHeldCopy || copy === 'other' ? copy : 'unknown' };
  });
}
/** Publishes both assets, with or without a comparison of their stored copies. `width` of them are prepared at a time. */
function publication(options: {
  compared?: boolean; width?: number; complete?: () => 'applied' | 'quarantined'; shouldQuarantineCommitted?: () => boolean; publish?: () => Promise<void>;
} = {}) {
  const added: string[] = [], steps: string[] = [];
  const comparison: HeldCopyComparison = { onContentAdded: ({ ual }) => { added.push(ual); steps.push('told'); } };
  const publish = vi.fn(async () => { await options.publish?.(); steps.push('committed'); });
  const outcome = executeGraphScopedPublication<'applied' | 'stale' | 'unchanged' | 'quarantined'>({
    store: { getPressureSnapshot: () => ({ normalInflightLimit: options.width ?? 2 }) } as TripleStore, assets, options: {}, assertCurrent: () => {},
    requireCurrentMetadata: true, stale: () => 'stale', publish, quarantine: async () => {},
    complete: () => { steps.push('completed'); return options.complete?.() ?? 'applied'; },
    shouldQuarantineCommitted: options.shouldQuarantineCommitted, heldCopy: options.compared === false ? undefined : { ...comparison, unchanged: () => 'unchanged' },
  });
  return { outcome, publish, added, steps };
}
it.each<{ copy: HeldCopy; compared: boolean; told: boolean }>([
  { copy: 'other', compared: true, told: true },
  { copy: 'same-values', compared: true, told: false },
  { copy: 'unknown', compared: true, told: false },
  { copy: 'other', compared: false, told: false },
])('writes both assets when one stored copy is $copy, and tells of that asset: $told (compared: $compared)', async ({ copy, compared, told }) => {
  // Whichever of the two it is, and whether they are prepared together or one after the other.
  for (const [index, width] of [[0, 2], [1, 2], [0, 1], [1, 1]] as const) {
    holds(index === 0 ? [copy, 'exact'] : ['exact', copy]);
    const { outcome, publish, added, steps } = publication({ compared, width });
    await expect(outcome).resolves.toBe('applied');
    expect(publish).toHaveBeenCalledExactlyOnceWith(replacements, {});
    expect(added).toEqual(told ? [assets[index]!.ual] : []);
    expect(steps).toEqual(['committed', 'completed', ...(told ? ['told'] : [])]);
  }
});
it('tells of every asset whose content was added', async () => {
  holds(['other', 'other']);
  const { outcome, added } = publication();
  await expect(outcome).resolves.toBe('applied');
  expect(added).toEqual(assets.map(({ ual }) => ual));
});
it.each([
  { name: 'is quarantined', options: { shouldQuarantineCommitted: () => true } },
  { name: 'is no longer current once committed', options: { complete: () => 'quarantined' as const } },
])('tells of no asset when the write $name', async ({ options }) => {
  holds(['other', 'other']);
  const { outcome, added } = publication(options);
  await expect(outcome).resolves.toBe('quarantined');
  expect(added).toEqual([]);
});
it('tells of no asset when the write fails, and fails with it', async () => {
  holds(['other', 'other']);
  const { outcome, added } = publication({ publish: async () => { throw new Error('store failed'); } });
  await expect(outcome).rejects.toThrow('store failed');
  expect(added).toEqual([]);
});
