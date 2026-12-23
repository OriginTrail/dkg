import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from 'oxigraph';
import { run as fuse } from '../programs/rrf.ts';
import { operationOutputOf } from '../../../packages/marketplace/src/calls.js';
import { SearchIndex, digest, maxResultBytes, type Document, type Snapshot } from '../search-index.js';
import { project } from '../projection.js';
import { Journal } from '../journal.js';
import { buildIndex, retrieve } from '../local/retrieval.ts';
import { tokens } from '../features.ts';
import { items, supplier, total } from '../local/invoice.ts';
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
  return { ...content, ref: 'urn:dkg:search:snapshot:' + digest(content) };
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
  assert.ok(projected.documents[0].facets.tasks.includes('urn:example:projection:document-processing'));
  assert.ok(!projected.documents[1].facets.tasks.includes('urn:prototype:task:invoice'));
  assert.deepEqual(projected.documents[1].facets.languages, ['en']);
  const noLanguage = new Store();
  noLanguage.load(
    '<urn:prototype:capability:invoice> <http://www.w3.org/2000/01/rdf-schema#label> "English label"@en .',
    { format: 'text/turtle' },
  );
  assert.deepEqual(project(noLanguage, [offers[0]], 'source').documents[0].facets.languages, []);
  store.load(
    '<urn:example:projection:document-processing> <http://www.w3.org/2004/02/skos/core#broader> <urn:prototype:task:invoice> .',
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
  assert.equal(parsed.request.text, 'Serbian invoice line items');
  assert.deepEqual(parsed.request.filters, {
    tasks: ['urn:example:projection:document-processing'],
    languages: ['sr'],
  });
  assert.throws(() => parseSearchQuery(source.replace('search:limit 20', 'search:limit ?limit')));
  assert.throws(() =>
    parseSearchQuery(source.replace('SERVICE <urn:dkg:invoke>', 'SERVICE SILENT <urn:dkg:invoke>')),
  );
  assert.throws(() => parseSearchQuery(source.replace('ORDER BY DESC(?score)', 'ORDER BY DESC(')));
  assert.throws(
    () => parseSearchQuery(source.replace('search:partial ?partial', 'search:partial ?score')),
    /CONFLICTING_OUTPUT_VARIABLE/,
  );
});

test('the two seller indexes rank by the actual query and filter before truncation', () => {
  const corpus = snapshot([
    { ...doc('excluded', 'en'), text: 'invoice line items invoice line items' },
    { ...doc('parser'), text: 'extract invoice line items and quantity' },
    { ...doc('supplier'), text: 'extract vendor name from invoice' },
  ]);
  assert.deepEqual(tokens('Račun / НОВИ САД / Đak / ЂАК'), ['račun', 'нови', 'сад', 'đak', 'ђак']);
  for (const method of ['bm25', 'vector'] as const) {
    const index = buildIndex(corpus, method, 'manifest', 'generation');
    const request = {
      requiredSnapshotRef: corpus.ref,
      expectedManifestDigest: 'manifest',
      text: 'invoice line items',
      filters: { languages: ['sr'] },
      limit: 1,
    };
    const hit = retrieve(index, request).hits[0];
    assert.equal(hit.serviceId, 'parser');
    assert.ok(hit.score > 0 && (method !== 'vector' || hit.score <= 1.000001));
    assert.equal(retrieve(index, { ...request, text: 'vendor name' }).hits[0].serviceId, 'supplier');
    assert.equal(
      retrieve(index, { ...request, filters: { languages: ['en'] } }).hits[0].serviceId,
      'excluded',
    );
    assert.deepEqual(retrieve(index, { ...request, text: 'unmatched' }).hits, []);
    assert.throws(
      () => retrieve(index, { ...request, requiredSnapshotRef: 'stale' }),
      /INVALID_SEARCH_REQUEST/,
    );
    assert.throws(
      () => retrieve(index, { ...request, expectedManifestDigest: 'another' }),
      /INVALID_SEARCH_REQUEST/,
    );
    assert.throws(() => retrieve(index, { ...request, limit: 101 }), /INVALID_SEARCH_REQUEST/);
    assert.throws(() => retrieve(index, { ...request, filters: { languages: [] } }), /UNSUPPORTED_FILTER/);
  }
});

test('Serbian invoice programs use quantities and prices independently of the stated total', async () => {
  const text = await readFile(new URL('../local/invoice.txt', import.meta.url), 'utf8');
  const parsed = items(text);
  assert.equal(parsed.invoice, 'SR-1042');
  assert.deepEqual(
    parsed.items.map((x) => x.lineRsd),
    [2400, 500],
  );
  assert.equal(parsed.totalRsd, total(text).totalRsd);
  assert.equal(supplier(text).supplier, 'Dunav IT');
  assert.equal(items(text.replace('2.900,00', '8.900,00')).totalRsd, 2900);
  assert.equal(items(text.replace('2 | 1.200,00', '3 | 12,35')).totalRsd, 537.05);
  assert.throws(() => items(text.replace('1.200,00', '1,200.00')), /Invalid RSD amount/);
  assert.throws(() => items(text.replace('2 |', '-1 |')), /Invalid item/);
});

test('RRF promotes the service appearing on both lists over a single-channel winner', () => {
  const corpus = snapshot([doc('A'), doc('B'), doc('C')]);
  const list = (method: 'bm25' | 'vector', ids: string[]) => ({
    id: method,
    weight: 1,
    response: {
      method,
      indexedAt: corpus.createdAt,
      manifestDigest: method,
      generation: method,
      sourceRevisionManifest: corpus.ref,
      partial: false,
      hits: ids.map((id, i) => ({ ...doc(id), rank: i + 1, score: method === 'bm25' ? 999 - i : 0.1 })),
    },
  });
  const result = fuse({ channels: [list('bm25', ['A', 'B']), list('vector', ['B', 'C'])], k: 60, limit: 3 });
  assert.deepEqual(
    result.hits.map((h) => h.serviceId),
    ['B', 'A', 'C'],
  );
  assert.equal(result.hits[0].score, 1 / 62 + 1 / 61);
  assert.deepEqual(
    result.hits[0].contributions.map((c) => c.rank),
    [2, 1],
  );
});

test('seller truncation accounts for multibyte labels, JSON escaping and the marketplace output wrapper', () => {
  for (const method of ['bm25', 'vector'] as const) {
    const corpus = snapshot(
      Array.from({ length: 20 }, (_, i) => ({ ...doc(String(i)), label: 'Čačak "IT"'.repeat(900) })),
    );
    const index = new SearchIndex(':memory:', method, 'test');
    try {
      index.build(corpus);
      const response = index.search({
        text: 'invoice',
        limit: 20,
        filters: {},
        requiredSnapshotRef: corpus.ref,
        expectedManifestDigest: index.manifestDigest,
      });
      assert.equal(response.partial, true);
      assert.ok(response.hits.length > 0 && response.hits.length < 20);
      const output = [JSON.stringify(response)];
      assert.deepEqual(operationOutputOf(output, { maxRows: 100, maxResultBytes }), output);
    } finally {
      index.close();
    }
  }
});
