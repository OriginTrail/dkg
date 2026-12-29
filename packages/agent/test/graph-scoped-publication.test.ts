import { afterEach, expect, it, vi } from 'vitest';
import type { AtomicAssetReplacement, TripleStore } from '@origintrail-official/dkg-storage';
import type { VerifiedGraphScopedAsset } from '../src/sync/requester/graph-scoped-materialization.js';
import { executeGraphScopedPublication, type HeldCopyPolicy } from '../src/sync/requester/graph-scoped-publication.js';
import { prepareGraphScopedReplacementUnderLock, type HeldCopy } from '../src/sync/requester/graph-scoped-replacement.js';
vi.mock('../src/sync/requester/graph-scoped-replacement.js', () => ({ prepareGraphScopedReplacementUnderLock: vi.fn() }));
afterEach(() => vi.resetAllMocks());
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
const assets = [1, 2].map(n => ({ ual: `urn:publication:${n}`, metaGraph: 'urn:publication:meta' } as VerifiedGraphScopedAsset));
const ADDED = { outcome: 'applied', contentAdded: true }, WRITTEN_AGAIN = { outcome: 'applied', contentAdded: false };
const replacements = assets.map(a => ({ metadataSubject: a.ual } as AtomicAssetReplacement));
function run(publish: () => Promise<void>) {
  return executeGraphScopedPublication({ store: { getPressureSnapshot: () => ({ normalInflightLimit: 2 }) } as TripleStore, assets, options: {}, assertCurrent: () => {},
    requireCurrentMetadata: true, heldCopies: 'replace', publish, quarantine: async () => {} });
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
    expect(await result).toEqual(reject ? { error: failure } : { value: ADDED });
    if (reject) expect(publish).not.toHaveBeenCalled();
    else expect(publish).toHaveBeenCalledWith(replacements, {});
    expect(await next).toEqual(ADDED);
  } finally { release.forEach(x => x.resolve()); await Promise.allSettled([pending, ...(next ? [next] : [])]); }
});
/** As the preparation does: without a comparison only a copy of the same version is `unknown`. */
function holds(copies: readonly HeldCopy[]) {
  vi.mocked(prepareGraphScopedReplacementUnderLock).mockImplementation(async ({ asset, compareHeldCopy }) => {
    const index = assets.findIndex(a => a.ual === asset.ual);
    const copy = copies[index]!;
    return { replacement: replacements[index]!, heldCopy: compareHeldCopy || copy === 'other' ? copy : 'unknown' };
  });
}
/** Publishes both assets. `width` of them are prepared at a time. */
function publication(options: {
  heldCopies?: HeldCopyPolicy; width?: number; shouldQuarantineCommitted?: () => boolean; publish?: () => Promise<void>;
} = {}) {
  const publish = vi.fn(async () => { await options.publish?.(); });
  const quarantine = vi.fn(async () => {});
  const result = executeGraphScopedPublication({
    store: { getPressureSnapshot: () => ({ normalInflightLimit: options.width ?? 2 }) } as TripleStore, assets, options: {}, assertCurrent: () => {},
    requireCurrentMetadata: true, heldCopies: options.heldCopies ?? 'keep-exact', publish, quarantine,
    shouldQuarantineCommitted: options.shouldQuarantineCommitted,
  });
  return { result, publish, quarantine };
}
it('skips the write only when exact copies are kept, every member has one, and the binding is unchanged', async () => {
  const compared = () => vi.mocked(prepareGraphScopedReplacementUnderLock).mock.calls.splice(0).map(([{ compareHeldCopy }]) => compareHeldCopy);
  holds(['exact', 'exact']);
  const kept = publication();
  await expect(kept.result).resolves.toEqual({ outcome: 'unchanged' });
  expect(kept.publish).not.toHaveBeenCalled();
  expect(compared()).toEqual([true, true]);
  // Copies that are replaced anyway are not even compared.
  const replaced = publication({ heldCopies: 'replace' });
  await expect(replaced.result).resolves.toEqual(WRITTEN_AGAIN);
  expect(replaced.publish).toHaveBeenCalledExactlyOnceWith(replacements, {});
  expect(compared()).toEqual([false, false]);
  // One member that is not held writes every member.
  holds(['exact', 'unknown']);
  const partly = publication();
  await expect(partly.result).resolves.toEqual(WRITTEN_AGAIN);
  expect(partly.publish).toHaveBeenCalledExactlyOnceWith(replacements, {});
  // A binding that changed meanwhile is written and quarantined.
  holds(['exact', 'exact']);
  const rebound = publication({ shouldQuarantineCommitted: () => true });
  await expect(rebound.result).resolves.toEqual({ outcome: 'quarantined' });
  expect(rebound.publish).toHaveBeenCalledOnce();
  expect(rebound.quarantine).toHaveBeenCalledOnce();
});
it('writes nothing when the store holds a newer version of one asset', async () => {
  for (const newer of [0, 1]) {
    vi.mocked(prepareGraphScopedReplacementUnderLock).mockImplementation(async ({ asset }) => {
      const index = assets.findIndex(a => a.ual === asset.ual);
      return index === newer ? undefined : { replacement: replacements[index]!, heldCopy: 'other' };
    });
    const { result, publish } = publication();
    await expect(result).resolves.toEqual({ outcome: 'stale' });
    expect(publish).not.toHaveBeenCalled();
  }
});
it.each<{ copy: HeldCopy; heldCopies: HeldCopyPolicy; contentAdded: boolean }>([
  { copy: 'other', heldCopies: 'keep-exact', contentAdded: true },
  { copy: 'same-values', heldCopies: 'keep-exact', contentAdded: false },
  { copy: 'unknown', heldCopies: 'keep-exact', contentAdded: false },
  { copy: 'other', heldCopies: 'replace', contentAdded: true },
  { copy: 'same-values', heldCopies: 'replace', contentAdded: false },
])('writes both assets when one stored copy is $copy ($heldCopies), and says whether that added content: $contentAdded', async ({ copy, heldCopies, contentAdded }) => {
  // Whichever of the two it is, and whether they are prepared together or one after the other.
  for (const [index, width] of [[0, 2], [1, 2], [0, 1], [1, 1]] as const) {
    holds(index === 0 ? [copy, 'exact'] : ['exact', copy]);
    const { result, publish } = publication({ heldCopies, width });
    await expect(result).resolves.toEqual({ outcome: 'applied', contentAdded });
    expect(publish).toHaveBeenCalledExactlyOnceWith(replacements, {});
  }
});
it('quarantines a write whatever its copies were, and does not call it applied', async () => {
  for (const copies of [['other', 'other'], ['other', 'exact'], ['exact', 'other']] as const) {
    holds(copies);
    const { result, publish, quarantine } = publication({ shouldQuarantineCommitted: () => true });
    await expect(result).resolves.toEqual({ outcome: 'quarantined' });
    expect(publish).toHaveBeenCalledOnce();
    expect(quarantine).toHaveBeenCalledExactlyOnceWith(replacements.map(a => ({ ...a, graphQuads: [], metadataQuads: [] })), {});
  }
});
it('fails with a write that fails', async () => {
  holds(['other', 'other']);
  const { result, quarantine } = publication({ publish: async () => { throw new Error('store failed'); } });
  await expect(result).rejects.toThrow('store failed');
  expect(quarantine).not.toHaveBeenCalled();
});
