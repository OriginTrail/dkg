import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { namedNode, quad } from 'oxigraph';
import { SearchPrototype } from '../host.js';
import { executeSearchQuery } from '../query.js';
import { NS } from '../rdf.js';

test(
  'SPARQL -> real Wasm coordinator -> existing marketplace -> real retrieval Programs -> RRF and replay',
  { timeout: 120000 },
  async () => {
    const dir = await mkdtemp(join(tmpdir(), 'search-flow-test-'));
    const app = await SearchPrototype.create(dir);
    try {
      const query = await readFile(new URL('../search.rq', import.meta.url), 'utf8');
      const first = await executeSearchQuery(app, query);
      assert.equal(first.bindings.length, 1);
      assert.equal(first.bindings[0].label, 'Serbian invoice extraction');
      assert.equal(first.bindings[0].partial, 'false');
      assert.deepEqual(first.counts, {
        executions: 1,
        effects: 3,
        sellerRuns: 2,
        marketplaceTransmissions: 2,
      });
      const replay = await executeSearchQuery(app, query);
      assert.equal(replay.replayed, true);
      assert.deepEqual(replay.counts, first.counts);
      assert.deepEqual(replay.bindings, first.bindings);
      await assert.rejects(
        executeSearchQuery(app, query.replace('invoice line items', 'other text')),
        /REQUEST_ID_CONFLICT/,
      );
      await assert.rejects(
        executeSearchQuery(app, query.replace('SELECT ?label ?serviceId', 'SELECT ?label')),
        /REQUEST_ID_CONFLICT/,
      );
      await assert.rejects(executeSearchQuery(app, query.replace('ORDER BY DESC(?score)', 'ORDER BY DESC(')));
      assert.deepEqual(app.counts(), first.counts);
      const fresh = await executeSearchQuery(app, query.replace('demo-search-1', 'demo-search-2'));
      assert.equal(fresh.replayed, false);
      assert.equal(fresh.counts.marketplaceTransmissions, 4); // No cross-request result cache.
      const empty = await executeSearchQuery(
        app,
        query.replace('demo-search-1', 'empty').replace('invoice line items', 'unseenxyzvocabulary'),
      );
      assert.equal(empty.bindings.length, 0);
      assert.equal((empty.result as { status: string }).status, 'succeeded');
      const vector = app.providers.find((p) => p.method === 'vector')!;
      const member = app.gateway.chain.isShardingTableMember.bind(app.gateway.chain);
      app.gateway.chain.isShardingTableMember = async (id) => id !== vector.identityId && (await member(id));
      const beforeNonCore = app.counts().marketplaceTransmissions;
      const nonCore = await executeSearchQuery(app, query.replace('demo-search-1', 'non-core'));
      assert.equal((nonCore.result as { mode: string }).mode, 'bm25');
      assert.equal(app.counts().marketplaceTransmissions, beforeNonCore + 1);
      app.gateway.chain.isShardingTableMember = member;
      const state = namedNode(`urn:prototype:search:${vector.id}:state`);
      const readiness = app.store.match(state, namedNode(NS + 'ready'), null);
      readiness.forEach((q) => app.store.delete(q));
      const before = app.counts();
      const partial = await executeSearchQuery(app, query.replace('demo-search-1', 'partial'));
      assert.equal((partial.result as { mode: string }).mode, 'bm25');
      assert.equal((partial.result as { partial: boolean }).partial, true);
      assert.equal(app.counts().marketplaceTransmissions, before.marketplaceTransmissions + 1);
      readiness.forEach((q) => app.store.add(q));
      // Both advertise a missing generation: adapter readiness rejects before marketplace dispatch.
      for (const q of app.store.match(null, namedNode(NS + 'sourceRevisionManifest'), null)) {
        app.store.delete(q);
        app.store.add(quad(q.subject, q.predicate, namedNode('urn:missing:snapshot'), q.graph));
      }
      const sends = app.counts().marketplaceTransmissions;
      const unavailable = await executeSearchQuery(app, query.replace('demo-search-1', 'unavailable'));
      assert.equal((unavailable.result as { status: string }).status, 'failed');
      assert.equal(app.counts().marketplaceTransmissions, sends);
      // Receipts are written by the existing marketplace, not fabricated by this harness.
      const ledger = await readFile(join(dir, 'buyer', 'buyer-ledger.jsonl'), 'utf8');
      assert.ok(ledger.includes('receipt'));
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
