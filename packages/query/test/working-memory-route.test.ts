// SPDX-License-Identifier: Apache-2.0
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished } from 'vitest';
import { BlazegraphNamespaceManager, BlazegraphStore, OxigraphStore,
  blazegraphNamespaceApiUrlFromSparqlEndpoint } from '@origintrail-official/dkg-storage';
import { assertionLifecycleUri, assertionScopedGraphUri, contextGraphAssertionUri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
import { createStoreReadLane } from '../src/query-store-read-context.js';
import { DKGQueryEngine } from '../src/dkg-query-engine.js';
import { resolveNamedDraft } from '../src/working-memory-route.js';

async function openStore() {
  const endpoint = process.env.BLAZEGRAPH_TEST_URL;
  if (!endpoint && process.env.DKG_REQUIRE_BLAZEGRAPH === '1') throw new Error('Blazegraph CI endpoint is required');
  if (!endpoint || process.env.DKG_LARGE_CATALOG_ENGINE === 'oxigraph') return new OxigraphStore();
  const manager = new BlazegraphNamespaceManager({
    namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(endpoint),
  });
  const handles = await manager.acquireMany([`named-draft-${randomUUID()}`]);
  onTestFinished(async () => { await manager.disposeAll(handles, { reconcileAttempts: 3 }); });
  return new BlazegraphStore(handles[0]!.sparqlUrl);
}

const id = 'CaseSensitive', sub = 'code', name = 'Notes';
const wallet = '0x' + 'Ab'.repeat(20);
const lower = wallet.toLowerCase();
const graph = contextGraphMetaUri(id);
const ka = 'http://dkg.io/ontology/kaId';

it('resolves a unique historical spelling only within the same graph, subgraph and name', async () => {
  const store = await openStore();
  try {
    const subject = assertionLifecycleUri(id, lower, name, sub);
    const storedName = { graph, subject, predicate: 'http://dkg.io/ontology/assertionName', object: '"Notes"' };
    const read = () => resolveNamedDraft(createStoreReadLane(store, undefined), id, wallet, name, sub);
    await store.insert([storedName,
      { ...storedName, subject: assertionLifecycleUri(id.toLowerCase(), wallet, name, sub) },
      { ...storedName, subject: assertionLifecycleUri(id, wallet, 'notes', sub) },
      { ...storedName, subject: assertionLifecycleUri(id, wallet, name, 'Code') },
    ]);
    expect(await read()).toEqual({ storedAuthor: lower });
    expect(await resolveNamedDraft(createStoreReadLane(store, undefined), id, lower, name, 'Code'))
      .toEqual({ storedAuthor: wallet });
    await store.insert([{ graph, subject, predicate: ka, object: '"51"' }]);
    expect(await read()).toEqual({ storedAuthor: lower, kaNumber: 51n });
    const sibling = contextGraphAssertionUri(id, wallet, name + '-backup', sub);
    await store.insert([{ graph: sibling, subject: 'urn:sibling', predicate: 'urn:title', object: '"other"' }]);
    const lane = createStoreReadLane(store, undefined);
    const legacyRoot = contextGraphAssertionUri(id, wallet, name, sub);
    const bounded = () => resolveNamedDraft({
      query: lane.query,
      listGraphsByPrefix(prefix) {
        if (sibling.startsWith(prefix)) throw new Error('Sibling inventory would exceed the request limit');
        return lane.listGraphsByPrefix(prefix);
      },
    }, id, wallet, name, sub);
    expect(await bounded()).toEqual({ storedAuthor: lower, kaNumber: 51n });
    const exact = { graph: legacyRoot, subject: 'urn:root', predicate: 'urn:title', object: '"ok"' };
    await store.insert([exact]);
    expect(await bounded()).toEqual({ storedAuthor: wallet });
    await store.delete([exact]);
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
  const store = await openStore();
  try {
    const subject = assertionLifecycleUri(id, wallet, name, sub);
    const read = () => resolveNamedDraft(createStoreReadLane(store, undefined), id, wallet, name, sub);
    await store.insert([{ graph, subject, predicate: ka, object: '"7x"' }]);
    await expect(read()).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_CORRUPT' });
    await store.insert([{ graph, subject, predicate: ka, object: '"7"' }]);
    await expect(read()).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_CORRUPT' });
  } finally { await store.close(); }
});

it('requires an unambiguous wallet alias even when a numbered lane lacks assertionName', async () => {
  const store = await openStore();
  const exact = assertionLifecycleUri(id, wallet, name, sub);
  const legacy = assertionLifecycleUri(id, lower, name, sub);
  const resolve = (author: string) => resolveNamedDraft(createStoreReadLane(store, undefined), id, author, name, sub);
  try {
    await store.insert([
      { graph, subject: exact, predicate: ka, object: '"52"' },
      { graph, subject: legacy, predicate: ka, object: '"51"' },
      { graph, subject: exact, predicate: 'http://dkg.io/ontology/assertionName', object: JSON.stringify(name) },
    ]);
    expect(await resolve(wallet)).toEqual({ storedAuthor: wallet, kaNumber: 52n });
    expect(await resolve(lower)).toEqual({ storedAuthor: lower, kaNumber: 51n });
    await expect(resolve('0x' + 'AB'.repeat(20))).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_CORRUPT' });
  } finally { await store.close(); }
});

it('collapses equivalent KA literals before bounding conflicting allocations', async () => {
  const store = await openStore();
  try {
    const subject = assertionLifecycleUri(id, wallet, name, sub);
    const read = () => resolveNamedDraft(createStoreReadLane(store, undefined), id, wallet, name, sub);
    const allocation = (object: string) => ({ graph, subject, predicate: ka, object });
    await store.insert([allocation('"7"'), allocation('"7"^^<http://www.w3.org/2001/XMLSchema#integer>'), allocation('"007"'), allocation('"+7"'), allocation('"+007"')]);
    expect(await read()).toEqual({ storedAuthor: wallet, kaNumber: 7n });
    await store.insert([allocation('"8"')]);
    await expect(read()).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_CORRUPT' });
  } finally { await store.close(); }
});

it('runs the documented chat query and returns the latest stored reply and the original fallback', async () => {
  const store = await openStore();
  try {
    const query = await readFile(new URL('../../../docs/use-dkg/working-memory/chat-working-memory.rq', import.meta.url), 'utf8');
    const draft = contextGraphAssertionUri(id, wallet, name);
    const backup = contextGraphAssertionUri(id, wallet, name + '-backup');
    const timestamp = (n: number) => JSON.stringify(new Date(Date.UTC(2026, 0, n)).toISOString())
      + '^^<http://www.w3.org/2001/XMLSchema#dateTime>';
    const schema = 'http://schema.org/', dkg = 'http://dkg.io/ontology/';
    const type = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
    const rows: Array<{ graph: string; subject: string; predicate: string; object: string }> = [];
    function add(subject: string, values: Record<string, string>) {
      for (const [predicate, object] of Object.entries(values)) rows.push({ graph: draft, subject, predicate, object });
    }
    for (const n of [1, 2, 3, 4, 5]) {
      const u = 'urn:user:' + n, a = 'urn:assistant:' + n;
      const common = { [type]: schema + 'Message', [schema + 'isPartOf']: 'urn:session' };
      add(u, { ...common, [schema + 'text']: JSON.stringify('q' + n), [schema + 'dateCreated']: timestamp(n) });
      add(a, { ...common, [dkg + 'replyTo']: u, [schema + 'text']: JSON.stringify('initial' + n) });
      add('urn:turn:' + n, { [type]: dkg + 'ChatTurn', [schema + 'isPartOf']: 'urn:session',
        [dkg + 'hasUserMessage']: u, [dkg + 'hasAssistantMessage']: a });
    }
    // Only one valid pair per turn. Vary one cardinality at a time so
    // removing any of the three HAVING guards attaches the wrong reply.
    for (const [n, predicate] of [[3, dkg + 'hasUserMessage'], [4, dkg + 'hasAssistantMessage'], [5, schema + 'isPartOf']] as const) {
      add('urn:turn:' + n, { [predicate]: 'urn:unmatched:' + n });
      add('urn:transition:' + n, { [type]: dkg + 'ChatTurnPersistenceTransition', [dkg + 'updatesTurn']: 'urn:turn:' + n,
        [dkg + 'persistenceState']: '"stored"', [dkg + 'assistantReply']: '"ambiguous"', [schema + 'dateCreated']: timestamp(8) });
    }
    add('urn:assistant:cross', { [type]: schema + 'Message', [schema + 'isPartOf']: 'urn:other-session',
      [dkg + 'replyTo']: 'urn:user:1', [schema + 'text']: '"wrong session"' });
    for (const n of [1, 2]) {
      add('urn:transition:' + n, { [type]: dkg + 'ChatTurnPersistenceTransition', [dkg + 'updatesTurn']: 'urn:turn:2',
        [dkg + 'persistenceState']: '"stored"', [dkg + 'assistantReply']: JSON.stringify('final' + n),
        [schema + 'dateCreated']: timestamp(n) });
    }
    add('urn:transition:later-failure', { [type]: dkg + 'ChatTurnPersistenceTransition', [dkg + 'updatesTurn']: 'urn:turn:2',
      [dkg + 'persistenceState']: '"failed"', [dkg + 'assistantReply']: '"ignore later failure"',
      [schema + 'dateCreated']: timestamp(3) });
    await store.insert([...rows, ...rows.map(row => ({ ...row, graph: backup,
      subject: row.subject + ':backup',
      object: row.object.startsWith('urn:') ? row.object + ':backup' : row.object,
    }))]);
    const result = await new DKGQueryEngine(store).query(query, {
      view: 'working-memory', contextGraphId: id, assertionName: name, agentAddress: wallet,
    });
    expect(result.bindings).toEqual([
      { turn: 'urn:turn:5', user: '"q5"', reply: '"initial5"' },
      { turn: 'urn:turn:4', user: '"q4"', reply: '"initial4"' },
      { turn: 'urn:turn:3', user: '"q3"', reply: '"initial3"' },
      { turn: 'urn:turn:2', user: '"q2"', reply: '"final2"' },
      { turn: 'urn:turn:1', user: '"q1"', reply: '"initial1"' },
    ]);
  } finally { await store.close(); }
});
