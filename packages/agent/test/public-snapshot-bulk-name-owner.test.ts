// SPDX-License-Identifier: Apache-2.0
import { beforeEach, expect, it, vi } from 'vitest';
import { recoverPublicSnapshotBulk } from '../src/public-snapshot-bulk.js';

const { exchange, materialize } = vi.hoisted(() => ({ exchange: vi.fn(), materialize: vi.fn(async (_group: object) => 'applied') }));
// The transfer and the group write are the edges: this file is about which assets go from one to the other.
vi.mock('../src/sync/requester/bulk-graph-stream.js', () => ({ exchangeBulkGraphVerified: exchange }));
vi.mock('../src/sync/requester/graph-scoped-group.js', () => ({ materializeVerifiedGraphScopedGroup: materialize }));
vi.mock('../src/public-snapshot-suppliers.js', () => ({ publicSnapshotSuppliers: async function* () { yield 'first'; yield 'second'; } }));

const PARENT = '0x1111111111111111111111111111111111111111/library';
const CHILD = `${PARENT}/notes`;
const asset = (ual: string, base: string) => ({ ual, assertionGraph: `did:dkg:context-graph:${base}/_verifiable_memory/a/1` });
const own = asset('own', `${PARENT}/own`), child = asset('child', CHILD);

beforeEach(() => { exchange.mockReset(); materialize.mockClear(); });

/** `lists` gives the group that each supplier serves. */
async function recover(lists: Record<string, Array<ReturnType<typeof asset>>>, kept: string[]) {
  const reconciled: string[] = [], asked: string[] = [];
  exchange.mockImplementation(async (_router, supplier: string, _request, _transport, options) => {
    // A round that asks a supplier without end has to fail here, not hang.
    if (asked.push(supplier) > 5) throw new Error('asked too often');
    const served = lists[supplier]!;
    await options.reconcile(await options.commit(served, new AbortController().signal), new AbortController().signal);
    return { committedAssetUals: served.map(({ ual }) => ual), metrics: {} };
  });
  const outcome = await recoverPublicSnapshotBulk({
    store: {}, router: {}, verification: {}, keepsContextGraphId: (id: string) => kept.includes(id),
    reconcile: async ({ ual }: { ual: string }) => { reconciled.push(ual); },
  } as never, {
    contextGraphId: PARENT, uals: lists.first!.map(({ ual }) => ual), peerBatches: async function* () {},
    evidence: { snapshot: { snapshotDigest: 'digest' }, authenticate: (value: object) => ({ asset: value }) },
    signal: new AbortController().signal, assertCurrent: () => {}, deadline: Date.now() + 30_000, dataDir: '/unused',
    shouldQuarantineCommitted: () => false, onCommitted: () => {}, log: () => {},
  } as never).then(result => ({ committed: [...result.committed] }), () => 'failed');
  return { outcome, asked, reconciled, stored: materialize.mock.calls.map(([group]) => (group as { assets: object[] }).assets) };
}

it('a bulk import stores the assets of its context graph, sub-graphs included', async () => {
  expect(await recover({ first: [own, child] }, [PARENT])).toEqual({
    outcome: { committed: ['own', 'child'] }, asked: ['first'], reconciled: ['own', 'child'], stored: [[own, child]] });
});

it.each([['beside an own asset', [own, child]], ['alone', [child]]])(
  'a bulk import with an asset that another kept context graph owns is not complete, stores nothing and asks each supplier once (%s)', async (_case, served) => {
    expect(await recover({ first: served, second: served }, [PARENT, CHILD])).toEqual({
      outcome: 'failed', asked: ['first', 'second'], reconciled: [], stored: [] });
  });

it('a bulk import takes the group from the next supplier that lists it under its context graph', async () => {
  const moved = asset('child', `${PARENT}/own`);
  expect(await recover({ first: [own, child], second: [own, moved] }, [PARENT, CHILD])).toEqual({
    outcome: { committed: ['own', 'child'] }, asked: ['first', 'second'], reconciled: ['own', 'child'], stored: [[own, moved]] });
});
