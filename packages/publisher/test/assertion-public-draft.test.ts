import { CG, AGENT, NAME, SCHEMA, DKG, ENTITY_1, ENTITY_2, ENTITY_3, makePublisher, q, key, seedDirtyDraft, seedShared, cleanupPullFixtures } from './_helpers/assertion-pull.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GraphManager, PrivateContentStore, OxigraphStore, SharedMemoryLiteralBlobStore } from '@origintrail-official/dkg-storage';
import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import { ASSERTION_SEAL_PREDICATES, MemoryLayer, TypedEventBus, assertionLifecycleUri, contextGraphAssertionUri, contextGraphMetaUri, contextGraphPrivateUri, createGraphKnowledgeAssetScope, generateEd25519Keypair, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { assertionWorkingGraph } from '../src/metadata.js';
import { DKGPublisher, assertionScopedGraphUri } from '../src/index.js';
import { finalizeRootlessAssertionForTest } from './_helpers/rootless-lifecycle.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupPullFixtures();
});


describe('public offer draft replacement', () => {
  it.each(['mismatched', 'duplicate'])('refuses a %s reservation before reuse or replacement', async mode => {
    const { publisher, store } = await makePublisher();
    const stage = (value: string) => publisher.assertionReplacePublicDraft(CG, NAME, AGENT,
      [q(ENTITY_1, SCHEMA, JSON.stringify(value))], undefined,
      async () => ({ number: 7n, reservedUal: `did:dkg:31337/${AGENT}/7` }));
    await stage('first');
    const graph = contextGraphMetaUri(CG);
    const subject = assertionLifecycleUri(CG, AGENT, NAME);
    const predicate = DKG + 'reservedUal';
    if (mode === 'mismatched') await store.deleteByPattern({ graph, subject, predicate });
    await store.insert([q(subject, predicate, JSON.stringify(`did:dkg:31337/${AGENT}/8`), graph)]);
    const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    const before = await snapshot();
    for (const value of ['first', 'later']) {
      await expect(stage(value)).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_CORRUPT' });
      expect(await snapshot()).toEqual(before);
    }
  });

  it('rejects protocol-owned subjects without creating a lifecycle or reserving an ID', async () => {
    const { publisher, store } = await makePublisher();
    const read = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    const before = await read();
    const allocate = vi.fn(async () => ({ number: 7n, reservedUal: `did:dkg:31337/${AGENT}/7` }));
    await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT,
      [q('urn:dkg:file:abc', SCHEMA, '"forged"')], undefined, allocate)).rejects.toThrow(/reserved|protocol/i);
    expect(allocate).not.toHaveBeenCalled();
    expect(await read()).toEqual(before);
  });

  it('normalizes large typed literals on a fresh blob store and replays without reallocation', async () => {
    const blobDir = await mkdtemp(join(tmpdir(), 'draft-typed-'));
    const store = new SharedMemoryLiteralBlobStore(new OxigraphStore(), { blobDir, thresholdBytes: 100 });
    try {
      const publisher = new DKGPublisher({
        store, chain: new NoChainAdapter(), eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(),
      });
      const allocate = vi.fn(async () => ({ number: 7n, reservedUal: `did:dkg:31337/${AGENT}/7` }));
      const object = JSON.stringify('v'.repeat(120)) + '^^<urn:test:offer>';
      const write = () => publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_1, SCHEMA, object)], undefined, allocate);
      const commit = vi.spyOn(store, 'update');
      // Reuse advances only the stale-write fence. Keep all other metadata and content identical.
      const history = () => store.query(`SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o }
        FILTER(?p != <${DKG}publicDraftCommit>) } ORDER BY ?g ?s ?p ?o`);
      await write();
      expect(commit).toHaveBeenCalledOnce();
      const before = await history();
      await write();
      expect(commit).toHaveBeenCalledTimes(2);
      expect(commit.mock.calls[1]![0]).toContain(DKG + 'publicDraftCommit');
      expect(await history()).toEqual(before);
      expect(allocate).toHaveBeenCalledTimes(1);
      expect(await publisher.assertionQuery(CG, NAME, AGENT)).toMatchObject([{ object }]);
    } finally { await store.close(); await rm(blobDir, { recursive: true, force: true }); }
  });

  it('rejects both attempts to create an unreserved offer without an allocator before writing', async () => {
    const { publisher, store } = await makePublisher();
    const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    const before = await snapshot();
    for (let i = 0; i < 2; i++) {
      await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_1, SCHEMA, '"new"')]))
        .rejects.toThrow('requires a KA allocator');
      expect(await snapshot()).toEqual(before);
    }
  });

  it.each(['absent', 'competing', 'graph-only', 'promoted', 'existing', 'reuse', 'standalone', 'append', 'private', 'named', 'unstamped'])('ignores a late timed-out replacement with %s lifecycle', async initial => {
    const { publisher, store } = await makePublisher();
    const replace = (n: number, value: string) => publisher.assertionReplacePublicDraft(CG, NAME, AGENT,
      [q(ENTITY_1, SCHEMA, JSON.stringify(value))], undefined,
      async () => ({ number: BigInt(n), reservedUal: `did:dkg:31337/${AGENT}/${n}` }));
    if (!['absent', 'competing', 'graph-only', 'promoted'].includes(initial)) await replace(6, 'old');
    const apply = store.update.bind(store);
    let delayed!: Parameters<typeof apply>;
    vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
      delayed = args;
      throw new Error('timeout');
    });
    await expect(replace(7, 'stale')).rejects.toThrow('timeout');
    if (initial === 'competing' || initial === 'graph-only' || initial === 'promoted') {
      await publisher.assertionCreate(CG, 'other-offer', AGENT, undefined, {
        allocateKaNumber: async () => ({ number: 7n, reservedUal: `did:dkg:31337/${AGENT}/7` }),
      });
      if (initial === 'graph-only') {
        const owner = assertionLifecycleUri(CG, AGENT, 'other-offer');
        expect(await store.deleteByPattern({ graph: contextGraphMetaUri(CG), subject: owner,
          predicate: DKG + 'reservedUal' })).toBe(1);
      }
      if (initial === 'promoted') {
        await publisher.assertionWrite(CG, 'other-offer', AGENT, [q(ENTITY_2, SCHEMA, '"owned"')]);
        await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: 'other-offer', agentAddress: AGENT });
        await publisher.assertionPromote(CG, 'other-offer', AGENT);
      }
      const state = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
      const before = await state();
      await apply(...delayed);
      expect(await state()).toEqual(before);
      if (initial === 'competing') expect(await publisher.assertionQuery(CG, 'other-offer', AGENT)).toEqual([]);
      return;
    }
    if (initial === 'private' || initial === 'named') {
      const root = await publisher.wmGraphUri(CG, AGENT, NAME);
      const child = assertionScopedGraphUri(root, 'urn:child');
      if (initial === 'private') await publisher.assertionWritePrivate(CG, NAME, AGENT, [q(ENTITY_2, SCHEMA, '"secret"')]);
      else await store.insert([q(ENTITY_2, SCHEMA, '"child"', child)]);
      const state = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
      const before = await state();
      await apply(...delayed);
      expect(await state()).toEqual(before);
      expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key)).toContain(key(q(ENTITY_1, SCHEMA, '"old"')));
      return;
    }
    if (initial === 'unstamped') {
      const lifecycle = assertionLifecycleUri(CG, AGENT, NAME);
      const finalize = () => finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME, agentAddress: AGENT });
      const insert = store.insert.bind(store);
      const fault = vi.spyOn(store, 'insert').mockImplementation(async rows => {
        if (rows.some(row => row.subject === lifecycle && row.predicate === ASSERTION_SEAL_PREDICATES.ASSERTION_VERSION)) {
          await insert(rows.filter(row => row.subject !== lifecycle));
          throw new Error('lost version stamp');
        }
        return insert(rows);
      });
      await expect(finalize()).rejects.toThrow('lost version stamp');
      fault.mockRestore();
      const seal = contextGraphAssertionUri(CG, AGENT, NAME);
      const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
      const before = await snapshot();
      expect(await store.query(`ASK { GRAPH ?g { <${seal}> <${ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT}> ?o } }`))
        .toMatchObject({ value: true });
      await apply(...delayed);
      expect(await snapshot()).toEqual(before);
      expect((await finalize()).publicQuads.map(key)).toEqual([key(q(ENTITY_1, SCHEMA, '"old"'))]);
      return;
    }
    if (initial === 'standalone') {
      await replace(6, 'old');
      await apply(...delayed);
      const seal = await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME, agentAddress: AGENT });
      expect(seal.publicQuads.map(key)).toEqual([key(q(ENTITY_1, SCHEMA, '"old"'))]);
      return;
    }
    if (initial === 'reuse') {
      await publisher.withDraftPublication(CG, NAME, undefined, async owner => {
        await publisher.assertionReplacePublicDraft(CG, NAME, AGENT,
          [q(ENTITY_1, SCHEMA, '"old"')], undefined, undefined, owner);
        await apply(...delayed);
        const seal = await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME, agentAddress: AGENT });
        expect(seal.publicQuads.map(key)).toEqual([key(q(ENTITY_1, SCHEMA, '"old"'))]);
      });
      return;
    }
    if (initial === 'append') {
      const appended = q(ENTITY_2, SCHEMA, '"appended"');
      await publisher.assertionWrite(CG, NAME, AGENT, [appended]);
      await apply(...delayed);
      expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort())
        .toEqual([q(ENTITY_1, SCHEMA, '"old"'), appended].map(key).sort());
      return;
    }
    await replace(8, 'winner');
    const seal = await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME, agentAddress: AGENT });
    expect(seal.kaUal).toBe(`did:dkg:31337/${AGENT}/${initial === 'absent' ? 8 : 6}`);
    expect(seal.publicQuads.map(key)).toEqual([key(q(ENTITY_1, SCHEMA, '"winner"'))]);
    const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    const before = await snapshot();
    await apply(...delayed);
    expect(await snapshot()).toEqual(before);
  });

  it('clears active and both archive seals together without touching unrelated metadata', async () => {
    const { publisher, store } = await makePublisher();
    await seedShared(publisher, store);
    const seal = contextGraphAssertionUri(CG, AGENT, NAME);
    const original = seal + '/_recovery_seal';
    const meta = contextGraphMetaUri(CG);
    const archive = contextGraphPrivateUri(CG);
    const predicates = Object.values(ASSERTION_SEAL_PREDICATES);
    const active = await store.query(`CONSTRUCT { <${seal}> ?p ?o } WHERE { GRAPH <${meta}> { <${seal}> ?p ?o } }`);
    if (active.type !== 'quads' || !active.quads.length) throw new Error('missing active seal');
    const copies = [original, original + '/swm'].flatMap(subject => active.quads
      .filter(row => predicates.some(predicate => row.predicate === predicate))
      .map(row => ({ ...row, graph: archive, subject })));
    expect(copies.length).toBeGreaterThan(6);
    const notes = [q(seal, 'urn:note', '"keep"', meta), q(original, 'urn:note', '"keep"', archive)];
    await store.insert([...notes, ...copies]);
    const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    const before = await snapshot();
    const clear = () => publisher.clearAssertionSeal(CG, NAME, AGENT);
    const updates = vi.spyOn(store, 'update').mockRejectedValueOnce(new Error('clear refused'));
    await expect(clear()).rejects.toThrow('clear refused');
    expect(await snapshot()).toEqual(before);
    await clear();
    expect(updates).toHaveBeenCalledTimes(2);
    for (const row of notes) {
      expect(await store.query(`ASK { GRAPH <${row.graph}> { <${row.subject}> <urn:note> "keep" } }`)).toMatchObject({ value: true });
    }
    for (const subject of [seal, original, original + '/swm']) {
      const fields = predicates.map(predicate => '<' + predicate + '>').join(' ');
      expect(await store.query(`ASK { VALUES ?p { ${fields} } GRAPH ?g { <${subject}> ?p ?o } }`)).toMatchObject({ value: false });
    }
  });

  it('rejects a real conditional no-op despite an earlier receipt for the same payload', async () => {
    const { publisher, store } = await makePublisher();
    const payload = [q(ENTITY_1, SCHEMA, '"original"')];
    const stage = () => publisher.assertionReplacePublicDraft(CG, NAME, AGENT, payload, undefined,
      async () => ({ number: 6n, reservedUal: `did:dkg:31337/${AGENT}/6` }));
    await stage();
    const first = q(ENTITY_2, SCHEMA, '"first"');
    await publisher.assertionWrite(CG, NAME, AGENT, [first]);
    const graph = await publisher.wmGraphUri(CG, AGENT, NAME);
    const second = q(ENTITY_3, SCHEMA, '"second"', graph);
    const apply = store.update.bind(store);
    vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
      await store.insert([second]);
      return apply(...args);
    });
    await expect(stage()).rejects.toThrow('lifecycle changed');
    expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort())
      .toEqual([...payload, first, second].map(key).sort());
  });

  it('waits for the same commit marker on a lagging replica without restaging', async () => {
    const { publisher, store } = await makePublisher();
    await seedShared(publisher, store);
    Object.defineProperty(store, 'atomicSparqlReadback', { value: false });
    const read = store.query.bind(store);
    const update = vi.spyOn(store, 'update');
    const checks: string[] = [];
    vi.spyOn(store, 'query').mockImplementation((query, options) => {
      if (query.startsWith('ASK') && query.includes('publicDraftCommit')) {
        checks.push(query);
        if (checks.length === 1) return Promise.resolve({ type: 'boolean', value: false });
      }
      return read(query, options);
    });
    const next = [q(ENTITY_3, SCHEMA, '"new"')];
    await publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next);
    expect(checks).toEqual([checks[0], checks[0]]);
    expect(update).toHaveBeenCalledTimes(1);
    expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key)).toEqual(next.map(key));
  });

  it('leaves the allocator untouched on unsupported first-listing retries', async () => {
    const { publisher, store } = await makePublisher();
    Object.defineProperty(store, 'atomicSparqlModify', { value: undefined });
    const allocate = vi.fn(async () => ({ number: 7n, reservedUal: `did:dkg:31337/${AGENT}/7` }));
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT,
        [q(ENTITY_3, SCHEMA, '"new"')], undefined, allocate)).rejects.toThrow('atomic public draft');
    }
    expect(allocate).not.toHaveBeenCalled();
  });

  it.each(['ordinary', 'named child', 'blank', 'changed blank', 'collapsed blanks'])('guards the old name-keyed graph during migration (%s)', async mode => {
    const { publisher, store } = await makePublisher();
    const old = await publisher.assertionCreate(CG, NAME, AGENT);
    const previous = mode === 'ordinary' || mode === 'named child' ? [q(ENTITY_1, SCHEMA, '"old"')] : [
      q(ENTITY_1, SCHEMA, '_:item'), q('_:item', SCHEMA, '_:other'), q('_:other', SCHEMA, '"old"'),
    ];
    await publisher.assertionWrite(CG, NAME, AGENT, previous);
    const next = [q(ENTITY_3, SCHEMA, '"new"')];
    const replace = () => publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next, undefined,
      async () => ({ number: 7n, reservedUal: `did:dkg:31337/${AGENT}/7` }));
    if (mode === 'blank') {
      await replace();
      expect(await store.countQuads(old)).toBe(0);
      expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key)).toEqual(next.map(key));
      return;
    }
    const apply = store.update.bind(store);
    let delayed!: Parameters<typeof apply>;
    vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
      delayed = args;
      throw new Error('timeout');
    });
    await expect(replace()).rejects.toThrow('timeout');
    if (mode === 'named child') {
      await store.insert([q(ENTITY_2, SCHEMA, '"child"', assertionScopedGraphUri(old, 'urn:graph:late'))]);
    } else if (mode === 'changed blank') {
      await store.update(`DELETE { GRAPH <${old}> { ?b <${SCHEMA}> "old" } }
        INSERT { GRAPH <${old}> { ?b <${SCHEMA}> "edited" } }
        WHERE { GRAPH <${old}> { ?b <${SCHEMA}> "old" FILTER(isBlank(?b)) } }`);
      expect(await store.query(`ASK { GRAPH <${old}> { <${ENTITY_1}> <${SCHEMA}> ?a .
        ?a <${SCHEMA}> ?b . ?b <${SCHEMA}> "edited" FILTER(isBlank(?a) && isBlank(?b) && ?a != ?b) } }`))
        .toMatchObject({ type: 'boolean', value: true });
    } else if (mode === 'collapsed blanks') {
      await store.dropGraph(old);
      await store.insert([q(ENTITY_1, SCHEMA, '_:x', old), q('_:x', SCHEMA, '_:x', old), q('_:x', SCHEMA, '"old"', old)]);
    } else await store.insert([q(ENTITY_2, SCHEMA, '"intervening"', old)]);
    const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    const before = await snapshot();
    await apply(...delayed);
    expect(await snapshot()).toEqual(before);
  });

  it.each([false, true])('allocates once when replacing an unreserved name-keyed draft (discarded %s)', async discarded => {
    const { publisher, store } = await makePublisher();
    const old = await publisher.assertionCreate(CG, NAME, AGENT);
    await publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_1, SCHEMA, '"old"')]);
    if (discarded) await publisher.assertionDiscard(CG, NAME, AGENT);
    const allocate = vi.fn(async () => ({ number: 7n, reservedUal: `did:dkg:31337/${AGENT}/7` }));
    const next = [q(ENTITY_3, SCHEMA, '"new"')];
    await publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next, undefined, allocate);
    await publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next, undefined, allocate);
    expect(allocate).toHaveBeenCalledTimes(1);
    expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key)).toEqual(next.map(key));
    expect(await store.countQuads(old)).toBe(0);
  });

  it('reports an unconfirmed write when a lagging endpoint misses a committed marker', async () => {
    const { publisher, store } = await makePublisher();
    await seedShared(publisher, store);
    Object.defineProperty(store, 'atomicSparqlReadback', { value: false });
    const read = store.query.bind(store);
    vi.spyOn(store, 'query').mockImplementation((query, options) =>
      query.startsWith('ASK') && query.includes('publicDraftCommit')
        ? Promise.resolve({ type: 'boolean', value: false }) : read(query, options));
    const next = [q(ENTITY_3, SCHEMA, '"new"')];
    await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next))
      .rejects.toMatchObject({ code: 'ASSERTION_WRITE_UNCONFIRMED' });
    expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key)).toEqual(next.map(key));
  });

  it('detects a conditional no-op even when the transport succeeds', async () => {
    const { publisher, store } = await makePublisher();
    await seedShared(publisher, store);
    vi.spyOn(store, 'update').mockResolvedValueOnce(undefined);
    await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"new"')]))
      .rejects.toThrow('lifecycle changed');
  });

  it('keeps the signer-owned WM graph when the lifecycle belongs to a peer', async () => {
    const { publisher, store } = await makePublisher();
    const peer = '12D3KooWLegacyAuthor';
    const reservedUal = `did:dkg:31337/${AGENT}/42`;
    const scope = createGraphKnowledgeAssetScope(reservedUal, 1);
    const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.WorkingMemory, scope);
    await publisher.assertionCreate(CG, NAME, peer, undefined, {
      allocateKaNumber: async () => ({ number: 42n, reservedUal }),
    });
    await store.insert([q(ENTITY_1, SCHEMA, '"old"', graph)]);
    const next = [q(ENTITY_2, SCHEMA, '"new"')];
    await publisher.assertionReplacePublicDraft(CG, NAME, peer, next);
    expect(await publisher.wmGraphUri(CG, peer, NAME)).toBe(graph);
    expect((await publisher.assertionQuery(CG, NAME, peer)).map(key)).toEqual(next.map(key));
    const pointers = () => store.query(`SELECT ?g WHERE { GRAPH <${contextGraphMetaUri(CG)}> {
      <${assertionLifecycleUri(CG, peer, NAME)}> <${DKG}assertionGraph> ?g
    } }`);
    expect(await pointers()).toMatchObject({ bindings: [{ g: graph }] });
    await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, agentAddress: peer,
      signerAddress: AGENT, name: NAME, assertionVersion: 1 });
    // A pre-upgrade writer used the peer identifier for this graph pointer.
    const oldGraph = assertionWorkingGraph(CG, peer, NAME, 42n);
    expect(oldGraph).not.toEqual(graph);
    await store.insert([q(assertionLifecycleUri(CG, peer, NAME), DKG + 'assertionGraph', oldGraph, contextGraphMetaUri(CG))]);
    await publisher.assertionPromote(CG, NAME, peer);
    const shared = knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory, scope);
    expect(await pointers()).toMatchObject({ bindings: [{ g: shared }] });
    expect(await store.countQuads(shared)).toBeGreaterThan(0);
  });

  it('rejects an altered sealed WM successor even with a valid SWM source', async () => {
    const { publisher, store } = await makePublisher();
    await seedShared(publisher, store);
    await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm');
    await finalizeRootlessAssertionForTest({
      publisher, store, contextGraphId: CG, name: NAME, agentAddress: AGENT, assertionVersion: 2,
    });
    const graph = await publisher.wmGraphUri(CG, AGENT, NAME);
    await store.insert([q(ENTITY_3, SCHEMA, '"damaged"', graph)]);
    const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    const before = await snapshot();
    await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_2, SCHEMA, '"new"')]))
      .rejects.toThrow(/triple-count mismatch/);
    expect(await snapshot()).toEqual(before);
  });

  it('keeps both draft partitions when a public edit encounters private content', async () => {
    const { publisher, store } = await makePublisher();
    await seedShared(publisher, store);
    const publicPart = [q(ENTITY_1, SCHEMA, '"unsaved"')];
    const privatePart = [q(ENTITY_2, SCHEMA, '"private"')];
    await seedDirtyDraft(publisher, store, publicPart, privatePart);
    await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"new"')]))
      .rejects.toThrow('private draft');
    expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key)).toEqual(publicPart.map(key));
    expect((await publisher.assertionQueryPrivate(CG, NAME, AGENT)).map(key)).toEqual(privatePart.map(key));
  });

  it('preserves a shared offer and existing WM on bad terms or an atomic store rejection', async () => {
    const { publisher, store } = await makePublisher();
    const prior = await seedShared(publisher, store);
    const archive = contextGraphAssertionUri(CG, AGENT, NAME) + '/_recovery_seal/swm';
    const readArchive = () => store.query(`SELECT ?p ?o WHERE {
      GRAPH <${contextGraphPrivateUri(CG)}> { <${archive}> ?p ?o }
    } ORDER BY ?p ?o`);
    await seedDirtyDraft(publisher, store, [q(ENTITY_1, SCHEMA, '"unsaved"')]);
    const snapshot = async () => [
      await readArchive(),
      (await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort(),
      await store.query(`SELECT ?s ?p ?o WHERE {
        GRAPH <${contextGraphMetaUri(CG)}> { ?s ?p ?o }
      } ORDER BY ?s ?p ?o`),
    ];
    const before = await snapshot();
    const replace = (p: string) => publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_3, p, '"new"')]);
    await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"new"', 'urn:named')]))
      .rejects.toThrow('without named graphs');
    expect(await snapshot()).toEqual(before);
    await expect(replace('urn:invalid predicate')).rejects.toThrow('IRI');
    expect(await snapshot()).toEqual(before);
    vi.spyOn(store, 'update').mockRejectedValueOnce(new Error('write refused'));
    await expect(replace(SCHEMA)).rejects.toThrow('write refused');
    expect(await snapshot()).toEqual(before);
    await replace(SCHEMA);
    expect(await readArchive()).toMatchObject({ type: 'bindings', bindings: expect.arrayContaining([{
      p: ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT,
      o: `"${prior.merkleRoot.slice(2)}"^^<http://www.w3.org/2001/XMLSchema#hexBinary>`,
    }]) });
    expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key)).toEqual([key(q(ENTITY_3, SCHEMA, '"new"'))]);
  });

  it('keeps the public WM, seal and private data of a finalized successor intact', async () => {
    const { publisher, store } = await makePublisher();
    await seedShared(publisher, store);
    await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm');
    await publisher.assertionWritePrivate(CG, NAME, AGENT, [q(ENTITY_2, SCHEMA, '"private"')]);
    const successor = await finalizeRootlessAssertionForTest({
      publisher, store, contextGraphId: CG, name: NAME, agentAddress: AGENT, assertionVersion: 2,
    });
    expect(successor.privateQuads).toHaveLength(1);
    const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    const before = await snapshot();
    await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"new"')]))
      .rejects.toThrow('private draft');
    expect(await snapshot()).toEqual(before);
  });

  it('verifies hydrated SWM and fences the stored terms when a literal is externalized', async () => {
    const blobDir = await mkdtemp(join(tmpdir(), 'draft-swm-'));
    const raw = new OxigraphStore();
    const store = new SharedMemoryLiteralBlobStore(raw, { blobDir, thresholdBytes: 100 });
    try {
      const publisher = new DKGPublisher({
        store, chain: new NoChainAdapter(), eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(),
      });
      const signature = JSON.stringify('0x' + '11'.repeat(65));
      const publicQuads = [q(ENTITY_1, SCHEMA, signature), q(ENTITY_2, SCHEMA, '"small"')];
      const { sharedGraphUri } = await seedShared(publisher, store, { publicQuads });
      const select = `SELECT ?o WHERE { GRAPH <${sharedGraphUri}> { <${ENTITY_1}> <${SCHEMA}> ?o } }`;
      expect(await store.query(select)).toMatchObject({ bindings: [{ o: signature }] });
      const physical = await raw.query(select);
      expect(physical).toMatchObject({ bindings: [{ o: expect.any(String) }] });
      expect(physical).not.toMatchObject({ bindings: [{ o: signature }] });
      const replace = (value: string) => publisher.assertionReplacePublicDraft(CG, NAME, AGENT,
        [q(ENTITY_3, SCHEMA, JSON.stringify(value))]);
      await replace('accepted');
      const apply = store.update.bind(store);
      const update = vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
        await store.replaceGraph(sharedGraphUri, [
          q(ENTITY_1, SCHEMA, JSON.stringify('0x' + '22'.repeat(65)), sharedGraphUri),
          { ...publicQuads[1]!, graph: sharedGraphUri },
        ]);
        await apply(...args);
      });
      await expect(replace('stale')).rejects.toThrow('Public draft lifecycle changed during replacement');
      expect(update).toHaveBeenCalledOnce();
      expect(await raw.query(select)).not.toEqual(physical);
      expect(await store.query(select)).toMatchObject({ bindings: [{ o: JSON.stringify('0x' + '22'.repeat(65)) }] });
      expect(await publisher.assertionQuery(CG, NAME, AGENT)).toMatchObject([{ object: '"accepted"' }]);
    } finally {
      await store.close();
      await rm(blobDir, { recursive: true, force: true });
    }
  });

  it('renews a lowercase offer from the checksummed wallet without allocating again', async () => {
    const { publisher, store } = await makePublisher();
    const first = await seedShared(publisher, store);
    const allocate = vi.fn(async () => { throw new Error('unexpected second reservation'); });
    const next = [q(ENTITY_3, SCHEMA, '"new"')];
    const checked = AGENT.slice(0, -2) + 'A1';
    const owner = await publisher.assertionReplacePublicDraft(CG, NAME, checked, next, undefined, allocate);
    expect(owner.agentAddress).toBe(AGENT);
    expect(allocate).not.toHaveBeenCalled();
    const second = await finalizeRootlessAssertionForTest({
      publisher, store, contextGraphId: CG, name: NAME, agentAddress: owner.agentAddress, assertionVersion: 2,
    });
    expect(second.kaUal).toBe(first.kaUal);
    await publisher.assertionPromote(CG, NAME, owner.agentAddress);
    await store.insert([q(assertionLifecycleUri(CG, checked, NAME), DKG + 'assertionName', JSON.stringify(NAME), contextGraphMetaUri(CG))]);
    await expect(publisher.assertionReplacePublicDraft(CG, NAME, checked, next, undefined, allocate))
      .rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_CORRUPT' });
    expect(allocate).not.toHaveBeenCalled();
  });

  it('replaces normalized WM after retirement independently of the next submission', async () => {
    const { publisher, store } = await makePublisher();
    const first = await seedShared(publisher, store);
    const payload = [q(ENTITY_3, SCHEMA, '"007"^^<http://www.w3.org/2001/XMLSchema#integer>')];
    await publisher.assertionReplacePublicDraft(CG, NAME, AGENT, payload);
    await store.dropGraph(first.sharedGraphUri);
    const next = [...payload, q(ENTITY_2, SCHEMA, '"revised"')];
    await publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next);
    expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key)).toContain(key(next[1]!));
  });

  it('requires a new completed share even when a replacement has the same RDF', async () => {
    const { publisher, store } = await makePublisher();
    const first = await seedShared(publisher, store);
    const eligible = () => publisher.hasSwmShareComplete(CG, NAME, AGENT);
    expect(await eligible()).toBe(true);
    await publisher.assertionReplacePublicDraft(CG, NAME, AGENT, first.publicQuads);
    expect(await eligible()).toBe(false);
    const next = await finalizeRootlessAssertionForTest({
      publisher, store, contextGraphId: CG, name: NAME, agentAddress: AGENT, assertionVersion: 2,
    });
    expect(next.kaUal).toBe(first.kaUal);
    expect(await eligible()).toBe(false);
    await publisher.assertionPromote(CG, NAME, AGENT);
    expect(await eligible()).toBe(true);
  });

  it.each(['public', 'private', 'head', 'live', 'named', 'operation', 'removed'])('rejects a delayed replacement if the SWM %s partition changes', async part => {
    const { publisher, store } = await makePublisher();
    const first = await seedShared(publisher, store);
    const stage = (value: string) => publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, JSON.stringify(value))]);
    await stage('first');
    if (!['live', 'operation', 'removed'].includes(part)) await store.dropGraph(first.sharedGraphUri);
    const apply = store.update.bind(store);
    let delayed!: Parameters<typeof apply>;
    vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
      delayed = args;
      throw new Error('delayed retirement');
    });
    await expect(stage('next')).rejects.toThrow('delayed retirement');
    const manager = new GraphManager(store);
    if (part === 'operation' || part === 'removed') {
      const graph = manager.sharedMemoryMetaUri(CG);
      const result = await store.query(`SELECT ?op WHERE { GRAPH <${graph}> {
        ?op a <${DKG}WorkspaceOperation> ; <${DKG}kaUal> <${first.kaUal}> } }`);
      const op = result.type === 'bindings' && result.bindings[0]?.op;
      if (!op) throw new Error('missing live share operation');
      if (part === 'removed') await store.deleteByPattern({ graph, subject: op });
      else await store.insert([q(op, DKG + 'publisherPeerId', '"other-peer"', graph)]);
    } else if (part === 'live') {
      await store.insert([q(ENTITY_2, SCHEMA, '"later"', first.sharedGraphUri)]);
    } else if (part === 'named') {
      const child = assertionScopedGraphUri(first.sharedGraphUri, 'urn:restored');
      await store.insert([q(ENTITY_2, SCHEMA, '"later"', child)]);
      expect(await store.countQuads(first.sharedGraphUri)).toBe(0);
    } else if (part === 'public') {
      await store.insert(first.publicQuads.map(row => ({ ...row, graph: first.sharedGraphUri })));
    } else if (part === 'private') {
      await new PrivateContentStore(store, manager).replaceKnowledgeAssetPrivateTriples(
        CG, createGraphKnowledgeAssetScope(first.kaUal, first.assertionVersion), [q(ENTITY_2, SCHEMA, '"private"')]);
    } else {
      await store.insert([q(first.kaUal + '#dkg-swm-head', DKG + 'shareOperationId', '"new-head"', manager.sharedMemoryMetaUri(CG))]);
    }
    const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    const restored = await snapshot();
    await apply(...delayed);
    expect(await snapshot()).toEqual(restored);
  });

  it.each(['integer', 'int'])('accepts the exact %s receipt after SWM retirement and rejects a changed WM graph', async datatype => {
    const { publisher, store } = await makePublisher();
    const first = await seedShared(publisher, store);
    const payload = [q(ENTITY_3, SCHEMA, `"007"^^<http://www.w3.org/2001/XMLSchema#${datatype}>`)];
    const retry = () => publisher.assertionReplacePublicDraft(CG, NAME, AGENT, payload);
    await retry();
    await store.dropGraph(first.sharedGraphUri);
    const update = vi.spyOn(store, 'update');
    await retry();
    expect(update).toHaveBeenCalledOnce();
    expect(update.mock.calls[0]![0]).toContain(DKG + 'publicDraftCommit');
    await seedDirtyDraft(publisher, store, [q(ENTITY_1, SCHEMA, '"changed"')]);
    await expect(retry()).rejects.toThrow(/Cannot verify the current SWM offer/);
  });

  it.each(['private residue', 'modified WM', 'partial public'])('refuses a retired SWM retry with %s', async residue => {
    const { publisher, store } = await makePublisher();
    const first = await seedShared(publisher, store, { publicQuads: [
      q(ENTITY_1, SCHEMA, '"first"'), q(ENTITY_2, SCHEMA, '"second"'),
    ] });
    const stage = (value = 'next') => publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, JSON.stringify(value))]);
    await stage();
    if (residue === 'partial public') {
      await store.delete([{ ...first.publicQuads[0]!, graph: first.sharedGraphUri }]);
      expect(await store.query(`ASK { GRAPH <${first.sharedGraphUri}> { <${ENTITY_2}> <${SCHEMA}> "second" } }`)).toMatchObject({ value: true });
    } else await store.dropGraph(first.sharedGraphUri);
    if (residue === 'private residue') {
      await new PrivateContentStore(store, new GraphManager(store)).replaceKnowledgeAssetPrivateTriples(
        CG, createGraphKnowledgeAssetScope(first.kaUal, first.assertionVersion), [q(ENTITY_2, SCHEMA, '"private"')]);
    } else if (residue === 'modified WM') {
      await seedDirtyDraft(publisher, store, [q(ENTITY_1, SCHEMA, '"changed"')]);
    }
    const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    const before = await snapshot();
    await expect(stage('retry')).rejects.toThrow(/Cannot verify the current SWM offer/);
    expect(await snapshot()).toEqual(before);
  });

  it.each([false, true])('tries both same-version SWM seals and rejects two stale roots (%s)', async bothStale => {
    const { publisher, store } = await makePublisher();
    const shared = await seedShared(publisher, store);
    await publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"next"')]);
    const graph = contextGraphPrivateUri(CG);
    const original = contextGraphAssertionUri(CG, AGENT, NAME) + '/_recovery_seal';
    const stale = async (slot: string, byte: string) => {
      const field = ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT;
      await store.update(`WITH <${graph}> DELETE { <${slot}> <${field}> ?o }
        INSERT { <${slot}> <${field}> "${byte.repeat(32)}"^^<http://www.w3.org/2001/XMLSchema#hexBinary> }
        WHERE { <${slot}> <${field}> ?o }`);
    };
    await store.update(`WITH <${graph}> INSERT { <${original}> ?p ?o } WHERE { <${original}/swm> ?p ?o }`);
    await stale(original + '/swm', 'dd');
    if (bothStale) await stale(original, 'cc');
    const pull = publisher.assertionPullFrom(CG, NAME, AGENT, 'swm', { onConflict: 'replace' });
    if (bothStale) {
      await expect(pull).rejects.toThrow('Merkle mismatch');
      expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key)).toEqual([key(q(ENTITY_3, SCHEMA, '"next"'))]);
    } else {
      await expect(pull).resolves.toMatchObject({ assertionVersion: shared.assertionVersion, kaUal: shared.kaUal });
      expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort()).toEqual(shared.publicQuads.map(key).sort());
    }
  });

  it.each([true, false])('reopens archived SWM after staging a successor, discard %s', async discard => {
    const { publisher, store } = await makePublisher();
    const first = await seedShared(publisher, store);
    const seal = contextGraphAssertionUri(CG, AGENT, NAME);
    const unrelated = [
      q(seal, 'urn:note', '"retained"', contextGraphMetaUri(CG)),
      q(seal + '/_recovery_seal/swm', 'urn:note', '"retained"', contextGraphPrivateUri(CG)),
    ];
    await store.insert(unrelated);
    await publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"next"')]);
    for (const row of unrelated) {
      expect(await store.query(`ASK { GRAPH <${row.graph}> { <${row.subject}> <urn:note> "retained" } }`))
        .toMatchObject({ value: true });
    }
    if (discard) await publisher.assertionDiscard(CG, NAME, AGENT);
    const pulled = await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm', { onConflict: 'replace' });
    expect(pulled).toMatchObject({ assertionVersion: first.assertionVersion, kaUal: first.kaUal });
    expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort()).toEqual(first.publicQuads.map(key).sort());
  });

  it.each(['same', 'language', 'integer', 'int', 'different', 'appended'])('recovers a lost commit reply with a %s payload and stable history', async retry => {
    const { publisher, store } = await makePublisher();
    const first = await seedShared(publisher, store);
    const integer = '"007"^^<http://www.w3.org/2001/XMLSchema#integer>';
    const numeric = retry === 'integer' || retry === 'int';
    const payload = [q(ENTITY_3, SCHEMA, numeric ? integer.replace('#integer', '#' + retry) : retry === 'language' ? '"replacement"@EN-gb'
      : '"replacement"^^<http://www.w3.org/2001/XMLSchema#string>')];
    const events = async () => {
      const rows = await store.query(`SELECT ?event ?type WHERE {
        GRAPH <${contextGraphMetaUri(CG)}> {
          VALUES ?type { <${DKG}AssertionCreated> <${DKG}AssertionWritten> }
          ?event a ?type .
        }
      } ORDER BY ?event`);
      if (rows.type !== 'bindings') throw new Error('Missing event history');
      return rows.bindings;
    };
    const prior = await events();
    const update = store.update.bind(store);
    const atomic = vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
      await update(...args);
      throw new Error('lost commit reply');
    });
    await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT, payload)).rejects.toThrow('lost commit reply');
    const committed = await events();
    expect(committed).toEqual(expect.arrayContaining(prior));
    const added = committed.filter(row => !prior.some(p => p.event === row.event));
    expect(added.map(row => row.type).sort()).toEqual([DKG + 'AssertionCreated', DKG + 'AssertionWritten']);
    const restarted = new DKGPublisher({ store, chain: new NoChainAdapter(),
      eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair() });
    if (retry === 'appended') {
      const extra = q(ENTITY_2, SCHEMA, '"intervening"');
      await restarted.assertionWrite(CG, NAME, AGENT, [extra]);
      expect((await restarted.assertionQuery(CG, NAME, AGENT)).map(key)).toContain(key(extra));
      atomic.mockClear();
    }
    const beforeRetry = await events();
    const next = [q(ENTITY_3, SCHEMA, retry === 'different' ? '"another"' : retry === 'language' ? '"replacement"@en-gb' : '"replacement"')];
    if (numeric) next[0]!.object = integer.replace('007', '7');
    await restarted.assertionReplacePublicDraft(CG, NAME, AGENT, numeric ? payload : next);
    expect(atomic).toHaveBeenCalledTimes(retry === 'appended' ? 1 : 2);
    if (retry !== 'different' && retry !== 'appended') {
      expect(atomic.mock.calls[1]![0]).toContain(DKG + 'publicDraftCommit');
    }
    const after = await events();
    expect(after).toEqual(expect.arrayContaining(committed));
    expect(after).toHaveLength(beforeRetry.length + (retry === 'different' || retry === 'appended' ? 2 : 0));
    expect((await restarted.assertionQuery(CG, NAME, AGENT)).map(key)).toEqual(next.map(key));
    const second = await finalizeRootlessAssertionForTest({
      publisher: restarted, store, contextGraphId: CG, name: NAME, agentAddress: AGENT, assertionVersion: 2,
    });
    expect(second.kaUal).toBe(first.kaUal);
    expect(second.publicQuads.map(key)).toEqual(next.map(key));
    await restarted.assertionPromote(CG, NAME, AGENT);
  });

  it.each([
    { legacy: true, tampered: true }, { legacy: true, tampered: false },
    { legacy: false, tampered: true }, { legacy: false, tampered: false },
  ])('reopens a discarded draft with its original reservation (legacy $legacy, tampered $tampered)', async ({ legacy, tampered }) => {
    const { publisher, store } = await makePublisher();
    const shared = await seedShared(publisher, store);
    const lifecycle = assertionLifecycleUri(CG, AGENT, NAME);
    await store.insert([q(lifecycle, DKG + 'swmCurrentAssertion',
      JSON.stringify(shared.merkleRoot.slice(2)), contextGraphMetaUri(CG))]);
    if (legacy) await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm');
    else await publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"discard me"')]);
    await publisher.assertionDiscard(CG, NAME, AGENT);
    await publisher.assertionCreate(CG, NAME, AGENT);
    expect(await publisher.hasSwmShareComplete(CG, NAME, AGENT)).toBe(false);
    if (legacy) {
      // Simulate an older release retaining the seal in its only slot.
      const old = contextGraphAssertionUri(CG, AGENT, NAME) + '/_recovery_seal';
      await store.update(`WITH <${contextGraphPrivateUri(CG)}>
        DELETE { <${old}/swm> ?p ?o } INSERT { <${old}> ?p ?o } WHERE { <${old}/swm> ?p ?o }`);
    }
    const restarted = new DKGPublisher({ store, chain: new NoChainAdapter(),
      eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair() });
    const next = [q(ENTITY_3, SCHEMA, '"renewed"')];
    const replace = () => restarted.assertionReplacePublicDraft(CG, NAME, AGENT, next, shared.publicQuads);
    if (tampered) {
      const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory,
        createGraphKnowledgeAssetScope(shared.kaUal, shared.assertionVersion));
      await store.insert([q(ENTITY_1, SCHEMA, '"tampered"', graph)]);
      await expect(replace()).rejects.toThrow();
      expect(await restarted.assertionQuery(CG, NAME, AGENT)).toEqual([]);
      return;
    }
    await replace();
    const second = await finalizeRootlessAssertionForTest({
      publisher: restarted, store, contextGraphId: CG, name: NAME, agentAddress: AGENT, assertionVersion: 2,
    });
    expect(second.kaUal).toBe(shared.kaUal);
    expect(second.publicQuads.map(key)).toEqual(next.map(key));
  });

  it('refuses a damaged shared projection even when the local copy is valid', async () => {
    const { publisher, store } = await makePublisher();
    const source = await seedShared(publisher, store);
    const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory,
      createGraphKnowledgeAssetScope(source.kaUal, source.assertionVersion));
    await store.insert([q(ENTITY_1, SCHEMA, '"modified"', graph)]);
    const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    const before = await snapshot();
    await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT,
      [q(ENTITY_3, SCHEMA, '"new"')], source.publicQuads)).rejects.toThrow();
    expect(await snapshot()).toEqual(before);
  });

  it('rejects named children before loading WM and reads the accepted root once for the commit guard', async () => {
    const { publisher, store } = await makePublisher();
    await seedShared(publisher, store);
    await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm');
    const root = await publisher.wmGraphUri(CG, AGENT, NAME);
    const child = assertionScopedGraphUri(root, 'urn:child');
    const named = q(ENTITY_1, SCHEMA, '"named"', child);
    await store.insert([named]);
    const reads = vi.spyOn(store, 'query');
    const replace = () => publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"next"')]);
    await expect(replace()).rejects.toThrow('named graphs');
    const rootReads = () => reads.mock.calls.filter(([query]) => query.includes(`GRAPH <${root}>`) && /CONSTRUCT/i.test(query));
    expect(rootReads()).toHaveLength(0);
    await store.delete([named]);
    await store.createGraph(child);
    await replace();
    expect(rootReads()).toHaveLength(1);
  });

  it.each(['source', 'commit'])('serializes a concurrent append during %s', async stage => {
    const { publisher, store } = await makePublisher();
    const first = await seedShared(publisher, store);
    const swm = knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory,
      createGraphKnowledgeAssetScope(first.kaUal, first.assertionVersion));
    const replace = store.update.bind(store);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let signal!: () => void;
    const started = new Promise<void>(resolve => { signal = resolve; });
    if (stage === 'source') {
      const read = store.query.bind(store);
      vi.spyOn(store, 'query').mockImplementation(async (query, options) => {
        if (query.includes(`GRAPH <${swm}>`) && /CONSTRUCT/i.test(query)) {
          signal();
          await gate;
        }
        return read(query, options);
      });
    } else {
      vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
        signal();
        await gate;
        return replace(...args);
      });
    }
    const updated = q(ENTITY_3, SCHEMA, '"new"');
    const extra = q(ENTITY_2, SCHEMA, '"append"');
    const replacement = publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [updated]);
    await Promise.race([started, replacement.then(() => { throw new Error('Missing atomic write'); })]);
    const appended = vi.fn();
    const append = publisher.assertionWrite(CG, NAME, AGENT, [extra]).then(appended);
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(appended).not.toHaveBeenCalled();
    } finally {
      release();
    }
    await Promise.all([replacement, append]);
    expect(new Set((await publisher.assertionQuery(CG, NAME, AGENT)).map(key))).toEqual(new Set([updated, extra].map(key)));
  });

  it.each([false, true])('verifies a legacy VM draft with a stale SWM pointer (sealed successor %s)', async sealed => {
    const { publisher, store } = await makePublisher();
    const first = await seedShared(publisher, store);
    const scope = createGraphKnowledgeAssetScope(first.kaUal, first.assertionVersion);
    const vm = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, scope);
    const lifecycle = assertionLifecycleUri(CG, AGENT, NAME);
    const meta = contextGraphMetaUri(CG);
    await store.insert([
      ...first.publicQuads.map(row => ({ ...row, graph: vm })),
      q(lifecycle, DKG + 'vmCurrentAssertion', JSON.stringify(first.merkleRoot.slice(2)), meta),
      q(scope.ual, DKG + 'assertionVersion', `"${scope.assertionVersion}"^^<http://www.w3.org/2001/XMLSchema#integer>`, meta),
      q(scope.ual, DKG + 'merkleRoot', JSON.stringify(first.merkleRoot.slice(2)), meta),
      q(scope.ual, DKG + 'status', '"confirmed"', meta),
    ]);
    await publisher.assertionPullFrom(CG, NAME, AGENT, 'vm', { onConflict: 'replace' });
    for (const field of ['draftVmBase', 'publicDraftDigest', 'swmCurrentAssertion']) {
      await store.update(`DELETE WHERE { GRAPH <${meta}> { <${lifecycle}> <${DKG}${field}> ?o } }`);
    }
    await store.insert([q(lifecycle, DKG + 'swmCurrentAssertion', JSON.stringify('aa'.repeat(32)), meta)]);
    const next = [q(ENTITY_3, SCHEMA, '"renewed"')];
    const replace = () => publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next);
    if (sealed) {
      await publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_2, SCHEMA, '"successor"')]);
      await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME,
        agentAddress: AGENT, assertionVersion: 2 });
    }
    const tamper = q(ENTITY_3, SCHEMA, '"changed"', vm);
    await store.insert([tamper]);
    await expect(replace()).rejects.toThrow('mismatch');
    await store.delete([tamper]);
    const annotation = q(ENTITY_1, DKG + 'trustLevel', '"1"', vm);
    await store.insert([annotation]);
    const apply = store.update.bind(store);
    let delayed!: Parameters<typeof apply>;
    vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
      delayed = args;
      throw new Error('delayed renewal');
    });
    await expect(replace()).rejects.toThrow('delayed renewal');
    const successorPrivate = new PrivateContentStore(store, new GraphManager(store))
      .knowledgeAssetPrivateGraphUri(CG, createGraphKnowledgeAssetScope(first.kaUal, 2));
    const changed = sealed ? q(ENTITY_2, SCHEMA, '"private"', successorPrivate)
      : { ...annotation, subject: ENTITY_2 };
    await store.insert([changed]);
    const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    const before = await snapshot();
    await apply(...delayed);
    expect(await snapshot()).toEqual(before);
    await store.delete([changed]);
    await replace();
    const renewal = await finalizeRootlessAssertionForTest({
      publisher, store, contextGraphId: CG, name: NAME, agentAddress: AGENT, assertionVersion: 2,
    });
    expect(renewal.kaUal).toBe(first.kaUal);
  });

  it('accepts only a public copy matching the confirmed VM pointer, reservation and seal', async () => {
    const { publisher, store } = await makePublisher();
    const finalized = await seedShared(publisher, store);
    const scope = createGraphKnowledgeAssetScope(finalized.kaUal, finalized.assertionVersion);
    const vm = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, scope);
    const vmPublicCopy = finalized.publicQuads.map(quad => ({ ...quad, graph: '' }));
    const wrong = vmPublicCopy.map(quad => ({ ...quad, object: '"Changed"' }));
    await store.insert(wrong.map(quad => ({ ...quad, graph: vm })));
    const lifecycle = assertionLifecycleUri(CG, AGENT, NAME);
    const meta = contextGraphMetaUri(CG);
    const pointer = q(lifecycle, `${DKG}vmCurrentAssertion`, `"${finalized.merkleRoot.slice(2)}"`, meta);
    const version = (v: string) => q(scope.ual, DKG + 'assertionVersion',
      `"${v}"^^<http://www.w3.org/2001/XMLSchema#integer>`, meta);
    const confirmed = q(scope.ual, DKG + 'status', '"confirmed"', meta);
    const current = version(String(scope.assertionVersion));
    const replacement = [q(ENTITY_3, SCHEMA, '"Renewed"')];
    const replace = (copy = vmPublicCopy) =>
      publisher.assertionReplacePublicDraft(CG, NAME, AGENT, replacement, copy);
    const unchanged = async () => expect(await publisher.assertionQuery(CG, NAME, AGENT)).toHaveLength(0);
    await store.delete([q(lifecycle, DKG + 'state', '"promoted"', meta)]);
    await store.insert([q(lifecycle, DKG + 'state', '"published"', meta), confirmed, current]);
    await expect(replace()).rejects.toThrow('confirmed VM');
    await store.insert([pointer]);
    // A cached payload and lifecycle agree but the confirmed KA has a different root.
    const root = q(scope.ual, DKG + 'merkleRoot', pointer.object, meta);
    const mismatch = { ...root, object: JSON.stringify('ff'.repeat(32)) };
    await store.insert([mismatch]);
    await expect(replace()).rejects.toThrow('confirmed VM');
    await unchanged();
    await store.delete([mismatch]);
    await store.insert([root]);
    const tentative = { ...confirmed, object: '"tentative"' };
    await store.delete([confirmed]);
    await store.insert([tentative]);
    const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    const before = await snapshot();
    await expect(replace()).rejects.toThrow('confirmed VM');
    expect(await snapshot()).toEqual(before);
    await store.delete([tentative]);
    await store.insert([confirmed]);
    await store.delete([current]);
    await expect(replace()).rejects.toThrow('confirmed VM');
    const untyped = { ...current, object: JSON.stringify(String(scope.assertionVersion)) };
    await store.insert([untyped]);
    await expect(replace()).rejects.toThrow('confirmed VM');
    await store.delete([untyped]);
    await store.insert([current]);
    await expect(replace(wrong)).rejects.toThrow('Merkle mismatch');
    await expect(replace(vmPublicCopy.slice(1))).rejects.toThrow('triple-count mismatch');
    const other = { ...pointer, object: `"${'0'.repeat(64)}"` };
    const reservation = q(lifecycle, DKG + 'reservedUal', JSON.stringify(scope.ual), meta);
    const different = { ...reservation, object: '"did:dkg:stale"' };
    for (const [valid, invalid] of [[pointer, other], [reservation, different]] as const) {
      const rejected = () => valid === reservation
        ? expect(replace()).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_CORRUPT' })
        : expect(replace()).rejects.toThrow('confirmed VM');
      await store.insert([invalid]);
      await rejected();
      await unchanged();
      await store.delete([valid]);
      await rejected();
      await unchanged();
      await store.delete([invalid]);
      await store.insert([valid]);
    }
    // Same Merkle root, different confirmed version. The old seal cannot authorize replacement.
    const next = version(String(BigInt(scope.assertionVersion) + 1n));
    await store.insert([next]);
    await expect(replace()).rejects.toThrow('confirmed VM');
    await store.delete([current]);
    await expect(replace()).rejects.toThrow('confirmed VM');
    await unchanged();
    await store.delete([next]);
    await store.insert([current]);
    // Commit the real delayed update after a validated live source changes.
    await store.dropGraph(vm);
    const live = vmPublicCopy.map(row => ({ ...row, graph: vm }));
    await store.insert(live);
    const write = store.update.bind(store);
    let pending!: Parameters<typeof write>;
    vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
      pending = args;
      throw new Error('held live VM write');
    });
    await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT, replacement)).rejects.toThrow('held live VM write');
    const child = assertionScopedGraphUri(vm, 'urn:late');
    await store.insert([q(ENTITY_2, SCHEMA, '"late"', child)]);
    const withChild = await snapshot();
    await write(...pending);
    expect(await snapshot()).toEqual(withChild);
    await store.dropGraph(child);
    await store.dropGraph(vm);
    await write(...pending);
    await unchanged();
    await store.insert(live);
    const privateGraph = new PrivateContentStore(store, new GraphManager(store)).knowledgeAssetPrivateGraphUri(CG, scope);
    await store.insert([q(ENTITY_2, SCHEMA, '"later"', privateGraph)]);
    await write(...pending);
    await unchanged();
    await store.dropGraph(privateGraph);
    await store.dropGraph(vm);
    await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT, replacement))
      .rejects.toMatchObject({ code: 'PULL_FROM_EMPTY_SOURCE' });
    await expect(replace(wrong)).rejects.toThrow('Merkle mismatch');
    await unchanged();
    const wm = await publisher.wmGraphUri(CG, AGENT, NAME);
    const note = q(wm, 'urn:note', '"retained"', meta);
    const apply = store.update.bind(store);
    let delayed!: Parameters<typeof apply>;
    vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
      delayed = args;
      throw new Error('timed out before commit');
    });
    const beforeTimeout = await snapshot();
    await expect(replace()).rejects.toThrow('timed out before commit');
    expect(await snapshot()).toEqual(beforeTimeout);
    await store.delete([current]);
    await store.insert([next]);
    const advanced = await snapshot();
    await apply(...delayed);
    expect(await snapshot()).toEqual(advanced);
    await store.delete([next]);
    await store.insert([current]);
    await store.insert([q(wm, DKG + 'memoryLayer', '"VM"', meta), note]);
    await replace();
    expect(await store.query(`SELECT ?layer WHERE { GRAPH <${meta}> { <${wm}> <${DKG}memoryLayer> ?layer } }`))
      .toMatchObject({ bindings: [{ layer: '"WM"' }] });
    expect(await store.query(`ASK { GRAPH <${meta}> { <${wm}> <urn:note> "retained" } }`)).toMatchObject({ value: true });
    expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key)).toEqual(replacement.map(key));
  });
});
