import { afterEach, expect, it, vi } from 'vitest';
import type { AtomicAssetReplacement, TripleStore } from '@origintrail-official/dkg-storage';
import type { VerifiedGraphScopedAsset } from '../src/sync/requester/graph-scoped-materialization.js';
import { executeGraphScopedPublication, type HeldCopyPolicy } from '../src/sync/requester/graph-scoped-publication.js';
import { prepareGraphScopedReplacementUnderLock, type HeldCopy, type HeldCopyComparison } from '../src/sync/requester/graph-scoped-replacement.js';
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
  const heldCopy = { compare: 'exact', unchanged: () => 'unchanged' as const } as const;
  const onContentAdded = vi.fn();

  const compared = () => vi.mocked(prepareGraphScopedReplacementUnderLock).mock.calls.splice(0).map(([{ compareHeldCopy }]) => compareHeldCopy);
  await expect(executeGraphScopedPublication({ ...base, publish, quarantine, heldCopy })).resolves.toBe('unchanged');
  expect(publish).not.toHaveBeenCalled();
  expect(compared()).toEqual(['exact', 'exact']);
  // Only a caller that counts what it writes has the content compared.
  await expect(executeGraphScopedPublication({ ...base, publish, quarantine, heldCopy: { ...heldCopy, compare: 'content', onContentAdded } })).resolves.toBe('unchanged');
  expect(publish).not.toHaveBeenCalled();
  expect(compared()).toEqual(['content', 'content']);
  expect(onContentAdded).not.toHaveBeenCalled();
  // Without the caller's leave the stored copies are not even compared.
  await expect(executeGraphScopedPublication({ ...base, publish, quarantine })).resolves.toBe('applied');
  expect(publish).toHaveBeenCalledTimes(1);
  expect(compared()).toEqual([undefined, undefined]);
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
});
/** As the preparation does: only a comparison of the content tells more of a copy than whether it is exact. */
function holds(copies: readonly HeldCopy[]) {
  vi.mocked(prepareGraphScopedReplacementUnderLock).mockImplementation(async ({ asset, compareHeldCopy }) => {
    const index = assets.findIndex(a => a.ual === asset.ual);
    const copy = copies[index]!;
    return { replacement: replacements[index]!, heldCopy: compareHeldCopy === 'content' || (compareHeldCopy && copy === 'exact') ? copy : 'unknown' };
  });
}
/** Publishes both assets under this policy. `width` of them are prepared at a time. */
function publication(compare: HeldCopyComparison | undefined, options: {
  width?: number; complete?: () => 'applied' | 'quarantined'; shouldQuarantineCommitted?: () => boolean; publish?: () => Promise<void>;
} = {}) {
  const added: string[] = [], steps: string[] = [];
  const policy: HeldCopyPolicy | undefined = compare === 'content'
    ? { compare, onContentAdded: ({ ual }) => { added.push(ual); steps.push('told'); } } : compare && { compare };
  const publish = vi.fn(async () => { await options.publish?.(); steps.push('committed'); });
  const outcome = executeGraphScopedPublication<'applied' | 'stale' | 'unchanged' | 'quarantined'>({
    store: { getPressureSnapshot: () => ({ normalInflightLimit: options.width ?? 2 }) } as TripleStore, assets, options: {}, assertCurrent: () => {},
    requireCurrentMetadata: true, stale: () => 'stale', publish, quarantine: async () => {},
    complete: () => { steps.push('completed'); return options.complete?.() ?? 'applied'; },
    shouldQuarantineCommitted: options.shouldQuarantineCommitted, heldCopy: policy && { ...policy, unchanged: () => 'unchanged' },
  });
  return { outcome, publish, added, steps };
}
it.each<{ copy: HeldCopy; compare?: HeldCopyComparison; told: boolean }>([
  { copy: 'other', compare: 'content', told: true },
  { copy: 'same-values', compare: 'content', told: false },
  { copy: 'unknown', compare: 'content', told: false },
  { copy: 'other', compare: 'exact', told: false },
  { copy: 'other', told: false },
])('writes both assets when one stored copy is $copy, and with comparison $compare tells of that asset: $told', async ({ copy, compare, told }) => {
  // Whichever of the two it is, and whether they are prepared together or one after the other.
  for (const [index, width] of [[0, 2], [1, 2], [0, 1], [1, 1]] as const) {
    holds(index === 0 ? [copy, 'exact'] : ['exact', copy]);
    const { outcome, publish, added, steps } = publication(compare, { width });
    await expect(outcome).resolves.toBe('applied');
    expect(publish).toHaveBeenCalledExactlyOnceWith(replacements, {});
    expect(added).toEqual(told ? [assets[index]!.ual] : []);
    expect(steps).toEqual(['committed', 'completed', ...(told ? ['told'] : [])]);
  }
});
it('tells of every asset whose content was added', async () => {
  holds(['other', 'other']);
  const { outcome, added } = publication('content');
  await expect(outcome).resolves.toBe('applied');
  expect(added).toEqual(assets.map(({ ual }) => ual));
});
it.each([
  { name: 'is quarantined', options: { shouldQuarantineCommitted: () => true }, ends: 'quarantined' },
  { name: 'is no longer current once committed', options: { complete: () => 'quarantined' as const }, ends: 'quarantined' },
  { name: 'fails', options: { publish: async () => { throw new Error('store failed'); } }, ends: 'store failed' },
])('tells of no asset when the write $name', async ({ options, ends }) => {
  holds(['other', 'other']);
  const { outcome, added } = publication('content', options);
  await expect(outcome.catch((error: Error) => error.message)).resolves.toBe(ends);
  expect(added).toEqual([]);
});
