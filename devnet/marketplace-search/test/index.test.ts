import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from 'oxigraph';
import { SearchIndex, digest, type Document, type Snapshot } from '../search-index.js';
import { project } from '../projection.js';
import { Journal } from '../journal.js';
import { parseSearchQuery } from '../query.js';
import type { Offer } from '../../../packages/marketplace/src/offers.js';
const doc = (key: string, language = 'sr'): Document => ({
  documentKey: key,
  offerIri: 'urn:offer:' + key,
  serviceId: key,
  seller: '11',
  label: key,
  sourceRevision: 'rev-' + key,
  text: 'invoice line items',
  facets: {
    serviceKinds: ['inference'],
    tasks: ['urn:task'],
    inputTypes: [],
    outputTypes: [],
    languages: [language],
    sellers: ['urn:prototype:core:11'],
  },
});
const snapshot = (documents: Document[], projectionDigest = 'test'): Snapshot => {
  const content = { createdAt: new Date().toISOString(), projectionDigest, documents };
  return { ...content, ref: 'urn:prototype:snapshot:' + digest(content) };
};

test('persistent FTS5 and vector generations filter before top-k and keep old rankings stable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'search-index-test-'));
  try {
    for (const method of ['bm25', 'vector'] as const) {
      const file = join(dir, method + '.sqlite');
      let index = new SearchIndex(file, method, 'test');
      const initial = snapshot([doc('A', 'en'), doc('B', 'sr')]);
      index.build(initial);
      const request = {
        text: 'invoice',
        limit: 1,
        filters: { languages: ['sr'] },
        expectedManifestDigest: index.manifestDigest,
        requiredSnapshotRef: initial.ref,
      };
      const first = index.search(request);
      assert.equal(first.hits[0].documentKey, 'B');
      assert.equal(first.hits.length, 1);
      index.build(snapshot([doc('C'), { ...doc('D'), text: 'unrelated words' }]));
      assert.deepEqual(index.search(request), first);
      index.close();
      index = new SearchIndex(file, method, 'test');
      assert.deepEqual(index.search(request), first);
      assert.equal(index.search({ ...request, text: 'nonexistentvocabulary' }).hits.length, 0);
      assert.throws(() => index.search({ ...request, filters: { languages: [] } }), /UNSUPPORTED_FILTER/);
      assert.throws(
        () => index.build({ ...initial, documents: [doc('different')] }),
        /SNAPSHOT_CONTENT_MISMATCH/,
      );
      assert.equal(index.ready('urn:missing', 60000), false);
      assert.equal(index.ready(initial.ref, 1, Date.parse(initial.createdAt) + 2), false);
      index.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('projection expands task ancestry without inventing supported languages', async () => {
  const store = new Store();
  store.load(await readFile(new URL('../catalog.ttl', import.meta.url), 'utf8'), { format: 'text/turtle' });
  // Unit inputs represent the already-verified offer boundary; real verification is covered by the full prototype test.
  const offers = ['invoice', 'document'].map(
    (name, i) =>
      ({
        model: 'urn:prototype:capability:' + name,
        seller: 11n,
        serviceId: 'service-' + i,
        signedAt: 1,
        signature: 'unit-fixture',
      }) as Offer,
  );
  const projected = project(store, offers, 'source');
  assert.ok(projected.documents[0].facets.tasks.includes('urn:prototype:task:document'));
  assert.ok(!projected.documents[1].facets.tasks.includes('urn:prototype:task:invoice'));
  assert.deepEqual(projected.documents[1].facets.languages, ['en']);
  const noLanguage = new Store();
  noLanguage.load(
    '<urn:prototype:capability:invoice> <http://www.w3.org/2000/01/rdf-schema#label> "English label"@en .',
    { format: 'text/turtle' },
  );
  assert.deepEqual(project(noLanguage, [offers[0]], 'source').documents[0].facets.languages, []);
  store.load(
    '<urn:prototype:task:document> <http://www.w3.org/2004/02/skos/core#broader> <urn:prototype:task:invoice> .',
    { format: 'text/turtle' },
  );
  assert.throws(() => project(store, offers, 'changed'), /CYCLIC_TASK_VOCABULARY/);
});

test('request replay persists, conflicts reject, and interrupted requests cannot dispatch again', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'search-journal-test-')),
    file = join(dir, 'journal.sqlite');
  try {
    let journal = new Journal(file);
    assert.equal(journal.begin('one', { text: 'x' }), undefined);
    journal.finish('one', { hits: [] });
    journal.close();
    journal = new Journal(file);
    assert.deepEqual(journal.begin('one', { text: 'x' }), { replay: { hits: [] } });
    assert.throws(() => journal.begin('one', { text: 'y' }), /REQUEST_ID_CONFLICT/);
    journal.begin('two', { text: 'z' });
    journal.close();
    journal = new Journal(file);
    assert.throws(() => journal.begin('two', { text: 'z' }), /RECONCILIATION_REQUIRED/);
    journal.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('registered SPARQL is fully preflighted and its hard filters are parsed structurally', async () => {
  const source = await readFile(new URL('../search.rq', import.meta.url), 'utf8');
  const parsed = parseSearchQuery(source);
  assert.equal(parsed.request.text, 'invoice line items');
  assert.deepEqual(parsed.request.filters, { tasks: ['urn:prototype:task:document'], languages: ['sr'] });
  assert.throws(() => parseSearchQuery(source.replace('search:limit 10', 'search:limit ?limit')));
  assert.throws(() =>
    parseSearchQuery(source.replace('SERVICE <urn:dkg:search>', 'SERVICE SILENT <urn:dkg:search>')),
  );
  assert.throws(() => parseSearchQuery(source.replace('ORDER BY DESC(?score)', 'ORDER BY DESC(')));
  assert.throws(
    () => parseSearchQuery(source.replace('search:partial ?partial', 'search:partial ?score')),
    /CONFLICTING_OUTPUT_VARIABLE/,
  );
});
