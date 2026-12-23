import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { namedNode, quad } from 'oxigraph';
import { SearchPrototype } from '../host.js';
import { randomUUID } from 'node:crypto';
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
      const freshQuery = () => query.replace('9e5fba71-734c-44ab-ad9e-18e3710a564d', randomUUID());
      const initial = app.counts();
      await assert.rejects(
        executeSearchQuery(app, query.replace('Serbian invoice line items', 'č'.repeat(2049))),
        /INVALID_REQUEST/,
      );
      await assert.rejects(
        app.search('9e5fba71-734c-44ab-ad9e-18e3710a564d', {
          text: 'x'.repeat(4097),
          limit: 20,
          filters: {},
        }),
        /INVALID_REQUEST/,
      );
      assert.deepEqual(app.counts(), initial);
      const first = await executeSearchQuery(app, query);
      assert.equal(first.bindings.length, 1);
      assert.equal(first.bindings[0].label, 'Serbian invoice extraction');
      assert.equal(first.bindings[0].partial, 'false');
      assert.equal(Number(first.bindings[0].score), 2 / 61);
      assert.deepEqual(
        first.result.hits[0].contributions,
        ['bm25', 'vector'].map((channel) => ({ channel, rank: 1, value: 1 / 61 })),
      );
      const ledger = await readFile(join(dir, 'buyer', 'buyer-ledger.jsonl'), 'utf8');
      const held = ledger
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
        .filter((row) => row.type === 'call' && row.state === 'held');
      assert.equal(held.length, 2);
      assert.equal(new Set(first.result.channels.map((c) => c.evidence?.callId)).size, 2);
      for (const channel of first.result.channels) {
        const evidence = channel.evidence!;
        const seller = app.providers.find((p) => p.method === channel.method)!;
        const row = held.find((r) => r.callId === evidence.callId);
        assert.ok(row);
        assert.equal(row.request.serviceId, seller.offer.serviceId);
        assert.equal(BigInt(row.seller), seller.identityId);
        assert.equal(row.receipt.requestDigest, evidence.callId);
        assert.equal(row.receipt.valueWei, evidence.chargedWei);
        assert.equal(row.charge.value, evidence.chargedWei);
        assert.equal(BigInt(evidence.chargedWei), seller.offer.pricePerUnit);
        assert.equal(evidence.receiptRef, 'urn:prototype:buyer-ledger:' + row.callId);
      }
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
      assert.deepEqual(replay.result, first.result);
      await assert.rejects(
        executeSearchQuery(app, query.replace('invoice line items', 'other text')),
        /REQUEST_ID_CONFLICT/,
      );
      await assert.rejects(
        executeSearchQuery(app, query.replace('SELECT ?offer ?serviceId', 'SELECT ?serviceId')),
        /REQUEST_ID_CONFLICT/,
      );
      await assert.rejects(executeSearchQuery(app, query.replace('ORDER BY DESC(?score)', 'ORDER BY DESC(')));
      assert.deepEqual(app.counts(), first.counts);
      const fresh = await executeSearchQuery(app, freshQuery());
      assert.equal(fresh.replayed, false);
      assert.equal(fresh.counts.marketplaceTransmissions, 4); // No cross-request result cache.
      const empty = await executeSearchQuery(
        app,
        freshQuery().replace('Serbian invoice line items', 'unseenxyzvocabulary'),
      );
      assert.equal(empty.bindings.length, 0);
      assert.equal((empty.result as { status: string }).status, 'succeeded');
      const vector = app.providers.find((p) => p.method === 'vector')!;
      const pick = app.gateway.router.pickFor.bind(app.gateway.router);
      app.gateway.router.pickFor = async (id, ...rest) =>
        id === vector.offer.serviceId ? { route: null, reason: 'no_seller' } : pick(id, ...rest);
      const beforeRefusal = app.counts().marketplaceTransmissions;
      const refused = await executeSearchQuery(app, freshQuery());
      assert.equal(refused.result.mode, 'bm25');
      assert.equal(refused.result.partial, true);
      assert.equal(refused.result.channels.find((ch) => ch.method === 'vector')?.status, 'rejected');
      assert.equal(app.counts().marketplaceTransmissions, beforeRefusal + 1);
      app.gateway.router.pickFor = pick;
      const member = app.gateway.chain.isShardingTableMember.bind(app.gateway.chain);
      app.gateway.chain.isShardingTableMember = async (id) => id !== vector.identityId && (await member(id));
      const beforeNonCore = app.counts().marketplaceTransmissions;
      const nonCore = await executeSearchQuery(app, freshQuery());
      assert.equal((nonCore.result as { mode: string }).mode, 'bm25');
      assert.equal(app.counts().marketplaceTransmissions, beforeNonCore + 1);
      app.gateway.chain.isShardingTableMember = member;
      const state = namedNode(`urn:prototype:search:${vector.id}:state`);
      const readiness = app.store.match(state, namedNode(NS + 'ready'), null);
      readiness.forEach((q) => app.store.delete(q));
      const before = app.counts();
      const partial = await executeSearchQuery(app, freshQuery());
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
      const unavailable = await executeSearchQuery(app, freshQuery());
      assert.equal((unavailable.result as { status: string }).status, 'failed');
      assert.equal(app.counts().marketplaceTransmissions, sends);
      for (const q of app.store.match(null, namedNode(NS + 'sourceRevisionManifest'), null)) {
        app.store.delete(q);
        app.store.add(quad(q.subject, q.predicate, namedNode(app.snapshot.ref), q.graph));
      }
      const serve = vector.seller.serve.bind(vector.seller);
      let served = false;
      vector.seller.serve = async (raw, from) => {
        await serve(raw, from);
        served = true;
        throw new Error('LOST_RESPONSE');
      };
      const ambiguous = freshQuery();
      await assert.rejects(executeSearchQuery(app, ambiguous));
      assert.equal(served, true);
      const afterLost = app.counts().marketplaceTransmissions;
      await assert.rejects(executeSearchQuery(app, ambiguous), /RECONCILIATION_REQUIRED/);
      assert.equal(app.counts().marketplaceTransmissions, afterLost);
    } finally {
      await app.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
