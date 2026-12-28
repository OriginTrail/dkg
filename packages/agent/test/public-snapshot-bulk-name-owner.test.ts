// SPDX-License-Identifier: Apache-2.0
import { beforeEach, expect, it, vi } from 'vitest';
import { recoverPublicSnapshotBulk } from '../src/public-snapshot-bulk.js';

const { exchange, materialize } = vi.hoisted(() => ({ exchange: vi.fn(), materialize: vi.fn(async (_group: object) => 'applied') }));
// The transfer and the group write are the edges: this file is about which assets go from one to the other.
vi.mock('../src/sync/requester/bulk-graph-stream.js', () => ({ exchangeBulkGraphVerified: exchange }));
vi.mock('../src/sync/requester/graph-scoped-group.js', () => ({ materializeVerifiedGraphScopedGroup: materialize }));
vi.mock('../src/public-snapshot-suppliers.js', () => ({ publicSnapshotSuppliers: async function* () { yield 'peer'; } }));

const PARENT = '0x1111111111111111111111111111111111111111/library';
const CHILD = `${PARENT}/notes`;
const asset = (ual: string, base: string) => ({ ual, assertionGraph: `did:dkg:context-graph:${base}/_verifiable_memory/a/1` });
const own = asset('own', `${PARENT}/own`), child = asset('child', CHILD);

beforeEach(() => { exchange.mockReset(); materialize.mockClear(); });

async function recover(served: Array<ReturnType<typeof asset>>, kept: string[]) {
  const reconciled: string[] = [];
  exchange.mockImplementation(async (_router, _peer, _request, _transport, options) => {
    await options.reconcile(await options.commit(served, new AbortController().signal), new AbortController().signal);
    return { committedAssetUals: served.map(({ ual }) => ual), metrics: {} };
  });
  const result = await recoverPublicSnapshotBulk({
    store: {}, router: {}, verification: {}, keepsContextGraphId: (id: string) => kept.includes(id),
    reconcile: async ({ ual }: { ual: string }) => { reconciled.push(ual); },
  } as never, {
    contextGraphId: PARENT, uals: served.map(({ ual }) => ual), peerBatches: async function* () {},
    evidence: { snapshot: { snapshotDigest: 'digest' }, authenticate: (value: object) => ({ asset: value }) },
    signal: new AbortController().signal, assertCurrent: () => {}, deadline: Date.now() + 30_000, dataDir: '/unused',
    shouldQuarantineCommitted: () => false, onCommitted: () => {}, log: () => {},
  } as never);
  return { committed: [...result.committed], reconciled, stored: materialize.mock.calls.map(([group]) => (group as { assets: object[] }).assets) };
}

it('a bulk import stores the assets of its context graph, sub-graphs included', async () => {
  expect(await recover([own, child], [PARENT])).toEqual({ committed: ['own', 'child'], reconciled: ['own', 'child'], stored: [[own, child]] });
});

it('a bulk import passes over an asset that another kept context graph owns', async () => {
  expect(await recover([own, child], [PARENT, CHILD])).toEqual({ committed: ['own', 'child'], reconciled: ['own'], stored: [[own]] });
  materialize.mockClear();
  expect(await recover([child], [PARENT, CHILD])).toEqual({ committed: ['child'], reconciled: [], stored: [] });
});
