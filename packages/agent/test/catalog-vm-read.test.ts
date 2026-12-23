// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { withMaterializationLock } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { alreadyCurrentDuringSigning, withCatalogVmRead, withRecoveryVmRead } from '../src/internal/catalog-vm-read.js';

function gate() {
  let open!: () => void;
  const wait = new Promise<void>(resolve => { open = resolve; });
  return { wait, open };
}
const busy = { onBusy(): never { throw new Error('busy'); } };

it.each([false, true])('keeps the next VM writer out until a joined stamp settles (signing failure %s)', async fail => {
  const store = {} as TripleStore;
  const signed = gate(), stamped = gate(), entered = gate();
  const writer = vi.fn(async () => {});
  const catalog = withCatalogVmRead(store, 'graph', 'asset', async () => {
    await signed.wait;
    if (fail) throw new Error('signing failed');
  });
  const result = fail ? expect(catalog).rejects.toThrow('signing failed') : catalog;
  const queued = withMaterializationLock('graph', 'asset', writer);
  const recovery = withRecoveryVmRead(store, 'graph', 'asset', async () => {
    entered.open();
    await stamped.wait;
  }, busy);
  try {
    await Promise.race([entered.wait, recovery]);
    await expect(withRecoveryVmRead({} as TripleStore, 'graph', 'asset', writer, busy)).rejects.toThrow('busy');
    signed.open();
    await new Promise(resolve => setImmediate(resolve));
    expect(writer).not.toHaveBeenCalled();
    await expect(withRecoveryVmRead(store, 'graph', 'asset', writer, busy)).rejects.toThrow('busy');
  } finally {
    signed.open();
    stamped.open();
    await Promise.all([recovery, result, queued]);
  }
  expect(writer).toHaveBeenCalledOnce();
});

it('refuses an active VM writer and releases the read interval after an aborted recovery', async () => {
  const store = {} as TripleStore;
  const stamp = vi.fn(async () => {});
  await withMaterializationLock('graph', 'asset', async () => {
    await expect(withRecoveryVmRead(store, 'graph', 'asset', stamp, busy)).rejects.toThrow('busy');
  });
  await withCatalogVmRead(store, 'graph', 'asset', async () => {
    const controller = new AbortController();
    const attempt = withRecoveryVmRead(store, 'graph', 'asset', stamp, { ...busy, signal: controller.signal });
    controller.abort(new Error('cancelled'));
    await expect(attempt).rejects.toThrow('cancelled');
  });
  expect(stamp).not.toHaveBeenCalled();
  await withRecoveryVmRead(store, 'graph', 'asset', stamp, busy);
  expect(stamp).toHaveBeenCalledOnce();
});

it('only skips exclusive repair for an up-to-date version in the matching catalog read', async () => {
  const store = {} as TripleStore;
  const current = vi.fn(async () => true);
  await withCatalogVmRead(store, 'graph', 'asset', async () => {
    expect(await alreadyCurrentDuringSigning(store, 'graph', 'other', current)).toBe(false);
    expect(await alreadyCurrentDuringSigning(store, 'graph', 'asset', async () => false)).toBe(false);
    expect(await alreadyCurrentDuringSigning(store, 'graph', 'asset', current)).toBe(true);
  });
  expect(await alreadyCurrentDuringSigning(store, 'graph', 'asset', current)).toBe(false);
  expect(current).toHaveBeenCalledOnce();
});
