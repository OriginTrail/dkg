// SPDX-License-Identifier: Apache-2.0
import { expect, it } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { assertionLifecycleUri, assertionScopedGraphUri, contextGraphAssertionUri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
import { createStoreReadLane } from '../src/query-store-read-context.js';
import { resolveNamedDraft } from '../src/working-memory-route.js';

const id = 'CaseSensitive', sub = 'code', name = 'Notes';
const wallet = '0x' + 'Ab'.repeat(20);
const lower = wallet.toLowerCase();
const graph = contextGraphMetaUri(id);
const ka = 'http://dkg.io/ontology/kaId';

it('resolves a unique historical spelling only within the same graph, subgraph and name', async () => {
  const store = new OxigraphStore();
  try {
    const subject = assertionLifecycleUri(id, lower, name, sub);
    const storedName = { graph, subject, predicate: 'http://dkg.io/ontology/assertionName', object: '"Notes"' };
    const read = () => resolveNamedDraft(createStoreReadLane(store, undefined), id, wallet, name, sub);
    await store.insert([storedName,
      { ...storedName, subject: assertionLifecycleUri(id.toLowerCase(), wallet, name, sub) },
      { ...storedName, subject: assertionLifecycleUri(id, wallet, 'notes', sub) },
    ]);
    expect(await read()).toEqual({ storedAuthor: lower });
    await store.insert([{ graph, subject, predicate: ka, object: '"51"' }]);
    expect(await read()).toEqual({ storedAuthor: lower, kaNumber: 51n });
    const third = '0x' + 'AB'.repeat(20);
    await store.insert([{ ...storedName, subject: assertionLifecycleUri(id, third, name, sub) }]);
    await expect(read()).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_CORRUPT' });
    const legacy = contextGraphAssertionUri(id, wallet, name, sub);
    await store.insert([{ graph: assertionScopedGraphUri(legacy, 'urn:child'),
      subject: 'urn:exact', predicate: 'urn:title', object: '"ok"' }]);
    expect(await read()).toEqual({ storedAuthor: wallet });
  } finally { await store.close(); }
});

it('rejects malformed KA numbers on the exact lifecycle', async () => {
  const store = new OxigraphStore();
  try {
    const subject = assertionLifecycleUri(id, wallet, name, sub);
    const read = () => resolveNamedDraft(createStoreReadLane(store, undefined), id, wallet, name, sub);
    await store.insert([{ graph, subject, predicate: ka, object: '"7x"' }]);
    await expect(read()).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_CORRUPT' });
    await store.insert([{ graph, subject, predicate: ka, object: '"7"' }]);
    await expect(read()).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_CORRUPT' });
  } finally { await store.close(); }
});

it('collapses equivalent KA literals before bounding conflicting allocations', async () => {
  const store = new OxigraphStore();
  try {
    const subject = assertionLifecycleUri(id, wallet, name, sub);
    const read = () => resolveNamedDraft(createStoreReadLane(store, undefined), id, wallet, name, sub);
    const allocation = (object: string) => ({ graph, subject, predicate: ka, object });
    await store.insert([allocation('"7"'), allocation('"7"^^<http://www.w3.org/2001/XMLSchema#integer>'), allocation('"007"')]);
    expect(await read()).toEqual({ storedAuthor: wallet, kaNumber: 7n });
    await store.insert([allocation('"8"')]);
    await expect(read()).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_CORRUPT' });
  } finally { await store.close(); }
});
