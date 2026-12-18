import { CG, AGENT, NAME, SCHEMA, DKG, ENTITY_1, ENTITY_3, makePublisher, q, key, seedShared, cleanupPullFixtures } from './_helpers/assertion-pull.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ASSERTION_SEAL_PREDICATES, MemoryLayer, contextGraphSharedMemoryMetaUri, assertionLifecycleUri, contextGraphAssertionUri, contextGraphMetaUri, contextGraphPrivateUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { GraphManager, PrivateContentStore } from '@origintrail-official/dkg-storage';
import { computeFlatKCRootV10 } from '../src/index.js';
import { finalizeRootlessAssertionForTest } from './_helpers/rootless-lifecycle.js';

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupPullFixtures();
});


describe('guarded seal archival and source recovery', () => {
  it('reopens an equivalent legacy archive twice without needing a workspace head', async () => {
    const { publisher, store } = await makePublisher();
    const original = await seedShared(publisher, store);
    const reopen = () => publisher.assertionPullFrom(CG, NAME, AGENT, 'swm', { onConflict: 'replace' });
    await reopen();
    const archive = contextGraphAssertionUri(CG, AGENT, NAME) + '/_recovery_seal';
    const graph = contextGraphPrivateUri(CG);
    const rows = await store.query(`CONSTRUCT { <${archive}/swm> ?p ?o } WHERE { GRAPH <${graph}> { <${archive}/swm> ?p ?o } }`);
    if (rows.type !== 'quads' || !rows.quads.length) throw new Error('missing archived seal');
    await store.insert(rows.quads.map(row => ({ ...row, subject: archive, graph })));
    await store.deleteByPattern({ graph, subject: archive + '/swm' });
    const meta = contextGraphSharedMemoryMetaUri(CG);
    const subject = original.kaUal + '#dkg-swm-head';
    const saved = await store.query(`CONSTRUCT { <${subject}> ?p ?o } WHERE { GRAPH <${meta}> { <${subject}> ?p ?o } }`);
    if (saved.type !== 'quads' || !saved.quads.length) throw new Error('missing workspace head');
    expect(await store.deleteByPattern({ graph: meta, subject })).toBeGreaterThan(0);
    for (let attempt = 0; attempt < 2; attempt++) {
      await reopen();
      expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort()).toEqual(original.publicQuads.map(key).sort());
    }
    // Unlike a legacy pull, an intervening seller replacement requires
    // the durable head for its compare-and-swap.
    await store.insert(saved.quads.map(row => ({ ...row, graph: meta })));
    await publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"unpublished"')]);
    await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME,
      agentAddress: AGENT, assertionVersion: 2 });
    expect(await store.deleteByPattern({ graph: meta, subject })).toBeGreaterThan(0);
    await reopen();
    expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort()).toEqual(original.publicQuads.map(key).sort());
  });

  it.each(['archive', 'active', 'finalization'])('a late archive MODIFY cannot clear a newer %s', async change => {
    const { publisher, store } = await makePublisher();
    await seedShared(publisher, store);
    const apply = store.update.bind(store);
    let delayed!: Parameters<typeof apply>;
    vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
      delayed = args;
      throw new Error('archive timed out');
    });
    const reopen = () => publisher.assertionPullFrom(CG, NAME, AGENT, 'swm');
    await expect(reopen()).rejects.toThrow('archive timed out');
    if (change !== 'finalization') {
      if (change === 'active') {
        const graph = contextGraphMetaUri(CG);
        const predicate = ASSERTION_SEAL_PREDICATES.AUTHOR_SCHEME_VERSION;
        const rows = await store.query(`SELECT ?s WHERE { GRAPH <${graph}> { ?s <${predicate}> ?v } }`);
        if (rows.type !== 'bindings' || !rows.bindings[0]?.s) throw new Error('missing active seal');
        await store.insert([q(rows.bindings[0].s, predicate, '"973"', graph)]);
      } else {
        const archive = contextGraphAssertionUri(CG, AGENT, NAME) + '/_recovery_seal/swm';
        await store.insert([q(archive, ASSERTION_SEAL_PREDICATES.AUTHOR_SCHEME_VERSION, '"2"', contextGraphPrivateUri(CG))]);
      }
      const all = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
      const unchanged = await all();
      await apply(...delayed);
      expect(await all()).toEqual(unchanged);
      return;
    }
    await reopen();
    await publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"successor"')]);
    await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME,
      agentAddress: AGENT, assertionVersion: 2 });
    const state = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    const before = await state();
    await apply(...delayed);
    expect(await state()).toEqual(before);
  });

  it('aborts reopening when the archive reports success without applying the guarded transition', async () => {
    const { publisher, store } = await makePublisher();
    await seedShared(publisher, store);
    vi.spyOn(store, 'update').mockResolvedValueOnce(undefined);
    await expect(publisher.assertionPullFrom(CG, NAME, AGENT, 'swm')).rejects.toThrow('changed during archival');
  });

  it('keeps the old archive, unrelated fields and active seal when atomic archival fails', async () => {
    const { publisher, store } = await makePublisher();
    await seedShared(publisher, store);
    const graph = contextGraphPrivateUri(CG);
    const archive = contextGraphAssertionUri(CG, AGENT, NAME) + '/_recovery_seal/swm';
    const note = q(archive, 'urn:note', '"keep"', graph);
    await store.insert([note, q(archive, ASSERTION_SEAL_PREDICATES.AUTHOR_SCHEME_VERSION, '"2"', graph)]);
    const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    const before = await snapshot();
    const update = vi.spyOn(store, 'update').mockRejectedValueOnce(new Error('archive update rejected'));
    await expect(publisher.assertionPullFrom(CG, NAME, AGENT, 'swm')).rejects.toThrow('archive update rejected');
    expect(update.mock.calls[0][0]).toContain(archive);
    expect(update.mock.calls[0][0]).toContain('<' + contextGraphAssertionUri(CG, AGENT, NAME) + '>');
    expect(update).toHaveBeenCalledOnce();
    expect(await snapshot()).toEqual(before);
    update.mockRestore();
    await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm');
    expect(await store.query(`ASK { GRAPH <${graph}> { <${archive}> <urn:note> "keep" } }`)).toMatchObject({ value: true });
  });

  it.each(['delete', 'insert'])('retries failed archive replacement at %s without clearing the active seal (#3332)', async (stage) => {
    const { publisher, store } = await makePublisher();
    await seedShared(publisher, store);
    const archive = `${contextGraphAssertionUri(CG, AGENT, NAME)}/_recovery_seal/swm`;
    // Force the compatibility path for stores without atomic MODIFY.
    Object.defineProperty(store, 'atomicSparqlModify', { configurable: true, value: false });
    const originalDelete = store.deleteByPatternWithoutCount.bind(store);
    const originalInsert = store.insert.bind(store);
    const fault = stage === 'delete'
      ? vi.spyOn(store, 'deleteByPatternWithoutCount').mockImplementation(async (pattern, options) => {
        if (pattern.subject === archive) throw new Error('injected archive failure');
        return originalDelete(pattern, options);
      })
      : vi.spyOn(store, 'insert').mockImplementation(async (quads, options) => {
        if (quads.some((quad) => quad.subject === archive)) throw new Error('injected archive failure');
        return originalInsert(quads, options);
      });
    await expect(publisher.assertionPullFrom(CG, NAME, AGENT, 'swm')).rejects.toThrow('injected archive failure');
    fault.mockRestore();
    await expect(publisher.assertionPullFrom(CG, NAME, AGENT, 'swm')).resolves.toMatchObject({ seededPublic: 2 });
  });

  it.each(['confirmed v2', 'pull v1', 'reject v2 retry', 'live swm v2', 'sealed v3'])('pins VM selection with competing live payloads: %s', async action => {
    const { publisher, store } = await makePublisher();
    const v1 = await seedShared(publisher, store);
    await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm');
    // VM is keyed by KA, not version. Keep identical bytes so either seal
    // validates against the same graph and only confirmation selects it.
    if (action === 'confirmed v2') await publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"added"')]);
    const finalized = await finalizeRootlessAssertionForTest({
      publisher, store, contextGraphId: CG, name: NAME, agentAddress: AGENT, assertionVersion: 2,
    });
    const v2 = { ...finalized, merkleRoot: `0x${Buffer.from(computeFlatKCRootV10(finalized.publicQuads, [])).toString('hex')}` };
    expect(v2.merkleRoot === v1.merkleRoot).toBe(action !== 'confirmed v2');
    const meta = contextGraphMetaUri(CG);
    const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory,
      createGraphKnowledgeAssetScope(v2.kaUal, v2.assertionVersion));
    await store.insert(v2.publicQuads.map(row => ({ ...row, graph })));
    if (action === 'live swm v2' || action === 'sealed v3') await publisher.assertionPromote(CG, NAME, AGENT);
    const confirmed = action === 'confirmed v2' || action === 'live swm v2' || action === 'sealed v3' ? v2 : v1;
    await store.insert([
      q(assertionLifecycleUri(CG, AGENT, NAME), DKG + 'vmCurrentAssertion', JSON.stringify(confirmed.merkleRoot.slice(2)), meta),
      q(v2.kaUal, DKG + 'merkleRoot', JSON.stringify(confirmed.merkleRoot.slice(2)), meta),
      q(v2.kaUal, DKG + 'status', '"confirmed"', meta),
      q(v2.kaUal, DKG + 'assertionVersion', `"${confirmed.assertionVersion}"^^<http://www.w3.org/2001/XMLSchema#integer>`, meta),
    ]);
    const retry = (recoverExact: typeof v2) => publisher.assertionPullFrom(CG, NAME, AGENT, 'vm', { recoverExact });
    if (action === 'reject v2 retry') {
      await expect(retry(v2)).rejects.toMatchObject({ code: 'WM_RECOVERY_SOURCE_UNAVAILABLE' });
      return;
    }
    if (action === 'pull v1') {
      await expect(publisher.assertionPullFrom(CG, NAME, AGENT, 'vm', { onConflict: 'replace' }))
        .resolves.toMatchObject({ assertionVersion: '1', merkleRoot: v1.merkleRoot });
      expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort()).toEqual(v1.publicQuads.map(key).sort());
      return;
    }
    const pulled = await publisher.assertionPullFrom(CG, NAME, AGENT, 'vm', { onConflict: 'replace' });
    expect(pulled).toMatchObject({ assertionVersion: '2', merkleRoot: v2.merkleRoot });
    if (action === 'sealed v3') {
      await publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"successor"')]);
      await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME,
        agentAddress: AGENT, assertionVersion: 3 });
      await expect(publisher.assertionPullFrom(CG, NAME, AGENT, 'swm', { recoverExact: v2 }))
        .rejects.toMatchObject({ code: 'WM_RECOVERY_SOURCE_UNAVAILABLE' });
      await expect(publisher.assertionPullFrom(CG, NAME, AGENT, 'swm', { onConflict: 'replace' }))
        .resolves.toMatchObject({ assertionVersion: '2', merkleRoot: v2.merkleRoot });
      return;
    }
    if (action === 'live swm v2') {
      const recover = (recoverExact: typeof v2) => publisher.assertionPullFrom(CG, NAME, AGENT, 'swm', { recoverExact });
      await expect(recover(v2)).resolves.toMatchObject({ assertionVersion: '2', recovered: true });
      await publisher.assertionDiscard(CG, NAME, AGENT);
      expect(await publisher.hasSwmShareComplete(CG, NAME, AGENT)).toBe(false);
      await expect(publisher.assertionPullFrom(CG, NAME, AGENT, 'swm')).resolves.toMatchObject({ assertionVersion: '2' });
      await expect(recover(v2)).resolves.toMatchObject({ assertionVersion: '2', recovered: true });
      await expect(recover(v1)).rejects.toMatchObject({ code: 'WM_RECOVERY_SOURCE_UNAVAILABLE' });
    }
    await expect(retry(v2)).resolves.toMatchObject({ assertionVersion: '2', recovered: true });
    await expect(retry(v1)).rejects.toMatchObject({ code: 'WM_RECOVERY_SOURCE_UNAVAILABLE' });
    expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort()).toEqual(v2.publicQuads.map(key).sort());
  });

  const large = (part: string) => Array.from({ length: 150 }, (_, i) =>
    q(ENTITY_1, 'urn:field:' + i, JSON.stringify(part + i + 'x'.repeat(58_980))));

  async function confirmedVersion(oversize = false, firstPull: 'swm' | 'vm' = 'swm') {
    const { publisher, store } = await makePublisher();
    const prior = await seedShared(publisher, store, oversize
      ? { publicQuads: large('v1'), privateQuads: large('secret1') } : {});
    const vm = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory,
      createGraphKnowledgeAssetScope(prior.kaUal, prior.assertionVersion));
    const meta = contextGraphMetaUri(CG);
    await store.insert([
      ...prior.publicQuads.map(row => ({ ...row, graph: vm })),
      q(assertionLifecycleUri(CG, AGENT, NAME), DKG + 'vmCurrentAssertion', JSON.stringify(prior.merkleRoot.slice(2)), meta),
      q(prior.kaUal, DKG + 'merkleRoot', JSON.stringify(prior.merkleRoot.slice(2)), meta),
      q(prior.kaUal, DKG + 'status', '"confirmed"', meta),
      q(prior.kaUal, DKG + 'assertionVersion', `"${prior.assertionVersion}"^^<http://www.w3.org/2001/XMLSchema#integer>`, meta),
    ]);
    await publisher.assertionPullFrom(CG, NAME, AGENT, firstPull);
    const next = [q(ENTITY_3, SCHEMA, '"renewed"')];
    const pull = () => publisher.assertionPullFrom(CG, NAME, AGENT, 'vm', { onConflict: 'replace' });
    const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
    const advance = async () => {
      const version = (n: bigint) => q(prior.kaUal, DKG + 'assertionVersion',
        `"${n}"^^<http://www.w3.org/2001/XMLSchema#integer>`, meta);
      const current = BigInt(prior.assertionVersion);
      await store.delete([version(current)]);
      await store.insert([version(current + 1n)]);
    };
    const draft = async () => (await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort();
    const renew = () => publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next);
    return { publisher, store, prior, vm, next, pull, snapshot, advance, draft, renew };
  }

  it('preserves a large unpublished successor when reopening a large confirmed version', async () => {
    const { publisher, store, pull, vm } = await confirmedVersion(true);
    const privateStore = new PrivateContentStore(store, new GraphManager(store));
    await store.dropGraph(await publisher.wmGraphUri(CG, AGENT, NAME));
    await privateStore.deleteKnowledgeAssetPrivateDraft(CG, AGENT, NAME);
    await publisher.assertionWrite(CG, NAME, AGENT, large('v2'));
    await publisher.assertionWritePrivate(CG, NAME, AGENT, large('secret2'));
    await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME,
      agentAddress: AGENT, assertionVersion: 2 });
    await publisher.assertionPromote(CG, NAME, AGENT);
    const apply = store.update.bind(store);
    const original = { ...large('v1')[0]!, graph: vm };
    const changed = { ...original, object: '"later"' };
    vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
      await store.delete([original]);
      await store.insert([changed]);
      return apply(...args);
    });
    await expect(pull()).rejects.toThrow(/changed during archival/);
    await store.delete([changed]);
    await store.insert([original]);
    await expect(pull()).resolves.toMatchObject({ seededPublic: 150, seededPrivate: 150, assertionVersion: '1' });
    expect((await publisher.assertionQueryPrivate(CG, NAME, AGENT))[0]?.object.startsWith('"secret1')).toBe(true);
    await expect(publisher.assertionPullFrom(CG, NAME, AGENT, 'swm', { onConflict: 'replace' }))
      .resolves.toMatchObject({ seededPublic: 150, seededPrivate: 150, assertionVersion: '2' });
    expect((await publisher.assertionQueryPrivate(CG, NAME, AGENT))[0]?.object.startsWith('"secret2')).toBe(true);
  }, 240_000);

  async function withSuccessor(promote = true) {
    const fixture = await confirmedVersion();
    const { publisher, store, draft, prior, pull } = fixture;
    await publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"unpublished"')]);
    const newer = await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME,
      agentAddress: AGENT, assertionVersion: 2 });
    if (promote) await publisher.assertionPromote(CG, NAME, AGENT);
    const pullShared = () => publisher.assertionPullFrom(CG, NAME, AGENT, 'swm', { onConflict: 'replace' });
    const reopenConfirmed = async () => {
      expect(await pull()).toMatchObject({ kaUal: prior.kaUal, assertionVersion: prior.assertionVersion });
      expect(await draft()).toEqual(prior.publicQuads.map(key).sort());
    };
    const roundTrip = async () => {
      await reopenConfirmed();
      expect(await pullShared()).toMatchObject({ kaUal: newer.kaUal, assertionVersion: newer.assertionVersion });
      expect(await draft()).toEqual(newer.publicQuads.map(key).sort());
    };
    return { ...fixture, newer, pullShared, reopenConfirmed, roundTrip };
  }

  it.each([true, false])('requires a complete head only for a live successor (promoted %s)', async promoted => {
    const { store, prior, snapshot, pull, reopenConfirmed } = await withSuccessor(promoted);
    const workspace = 'did:dkg:context-graph:' + CG + '/_shared_memory_meta';
    const head = prior.kaUal + '#dkg-swm-head';
    await store.deleteByPattern({ graph: workspace, subject: head, predicate: DKG + 'shareOperationId' });
    await store.insert([q(head, DKG + 'shareOperationId', '"dangling"', workspace)]);
    if (!promoted) return reopenConfirmed();
    const before = await snapshot();
    await expect(pull()).rejects.toThrow('unfinished promote');
    expect(await snapshot()).toEqual(before);
  });

  it.each(['version', 'payload'])('does not commit a shared seal pull across VM %s drift', async drift => {
    const { store, vm, publisher, pull, snapshot, advance } = await confirmedVersion();
    await publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"unsaved"')]);
    const apply = store.update.bind(store);
    let before: Awaited<ReturnType<typeof snapshot>> | undefined;
    vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
      if (drift === 'version') await advance();
      else await store.insert([q(ENTITY_3, SCHEMA, '"unexpected"', vm)]);
      before = await snapshot();
      return apply(...args);
    });
    await expect(pull()).rejects.toThrow(/changed during archival/);
    expect(await snapshot()).toEqual(before);
  });

  it('records VM preference only after reseeding succeeds and clears it on SWM reopen', async () => {
    const { publisher, store, pull, pullShared } = await withSuccessor();
    const hasBase = async () => {
      const result = await store.query(`ASK { GRAPH <${contextGraphMetaUri(CG)}> {
        <${assertionLifecycleUri(CG, AGENT, NAME)}> <${DKG}draftVmBase> ?root } }`);
      return result.type === 'boolean' && result.value;
    };
    vi.spyOn(publisher as any, 'replaceExactKnowledgeAssetGraph').mockRejectedValueOnce(new Error('interrupted reseed'));
    await expect(pull()).rejects.toThrow('interrupted reseed');
    expect(await hasBase()).toBe(false);
    await pull();
    expect(await hasBase()).toBe(true);
    await pullShared();
    expect(await hasBase()).toBe(false);
  });

  it.each(['version', 'payload'])('rejects a delayed SWM retirement after VM %s changes', async drift => {
    const { store, renew, advance, snapshot, vm } = await withSuccessor();
    const apply = store.update.bind(store);
    let delayed!: Parameters<typeof apply>;
    vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
      delayed = args;
      throw new Error('queued retirement');
    });
    await expect(renew()).rejects.toThrow('queued retirement');
    if (drift === 'version') await advance();
    else await store.insert([q(ENTITY_3, SCHEMA, '"unexpected"', vm)]);
    const advanced = await snapshot();
    await apply(...delayed);
    expect(await snapshot()).toEqual(advanced);
  });

  it('leaves the active seal intact when the VM predecessor is missing', async () => {
    const { store, vm, snapshot, pullShared } = await withSuccessor();
    await store.dropGraph(vm);
    const before = await snapshot();
    await expect(pullShared()).rejects.toThrow(/exact VM content/);
    expect(await snapshot()).toEqual(before);
  });

  it('preserves state and retries after a predecessor copy fails without atomic MODIFY', async () => {
    const { store, pullShared, snapshot, roundTrip } = await withSuccessor();
    Object.defineProperty(store, 'atomicSparqlModify', { configurable: true, value: false });
    const insert = store.insert.bind(store);
    const original = contextGraphAssertionUri(CG, AGENT, NAME) + '/_recovery_seal';
    const failure = vi.spyOn(store, 'insert').mockImplementation(async (quads, options) => {
      if (quads.some(row => row.subject === original)) throw new Error('predecessor copy failed');
      return insert(quads, options);
    });
    const before = await snapshot();
    await expect(pullShared()).rejects.toThrow('predecessor copy failed');
    failure.mockRestore();
    expect(await snapshot()).toEqual(before);
    await pullShared();
    await roundTrip();
  });

  it.each([true, false])('round-trips both layers after a shared pull (atomic %s)', async atomic => {
    const { store, pullShared, roundTrip } = await withSuccessor();
    if (!atomic) Object.defineProperty(store, 'atomicSparqlModify', { configurable: true, value: false });
    await pullShared();
    await roundTrip();
  });

  it.each(['absent', 'partial', 'tentative'])('keeps the predecessor if VM confirmation arrives during archival (%s)', async state => {
    const { store, prior, pullShared, snapshot, roundTrip } = await withSuccessor();
    const graph = contextGraphMetaUri(CG);
    const status = q(prior.kaUal, DKG + 'status', '"confirmed"', graph);
    const facts = [status, q(prior.kaUal, DKG + 'merkleRoot', JSON.stringify(prior.merkleRoot.slice(2)), graph),
      q(prior.kaUal, DKG + 'assertionVersion', `"${prior.assertionVersion}"^^<http://www.w3.org/2001/XMLSchema#integer>`, graph)];
    const pending = { ...status, object: '"tentative"' };
    await store.delete(state === 'absent' ? facts : [status]);
    if (state === 'tentative') await store.insert([pending]);
    const update = store.update.bind(store);
    let before: Awaited<ReturnType<typeof snapshot>> | undefined;
    vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
      if (state === 'tentative') await store.delete([pending]);
      await store.insert(facts);
      before = await snapshot();
      return update(...args);
    });
    await expect(pullShared()).rejects.toThrow(/changed during archival/);
    expect(await snapshot()).toEqual(before);
    await pullShared();
    await roundTrip();
  });

  it('round-trips both layers after renewing a shared successor', async () => {
    const { renew, roundTrip } = await withSuccessor();
    await renew();
    await roundTrip();
  });

  it('recreates from VM after the live successor graph disappears', async () => {
    const { pullShared, reopenConfirmed, publisher, store, newer, renew, draft, next } = await withSuccessor();
    await pullShared();
    await reopenConfirmed();
    await publisher.assertionDiscard(CG, NAME, AGENT);
    await publisher.assertionCreate(CG, NAME, AGENT);
    await store.dropGraph(knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory,
      createGraphKnowledgeAssetScope(newer.kaUal, newer.assertionVersion)));
    await renew();
    expect(await draft()).toEqual(next.map(key));
  });

  it('rejects a stale shared seal after VM advances', async () => {
    const { advance, pull, draft, prior } = await confirmedVersion();
    await advance();
    await expect(pull()).rejects.toThrow(/seal/i);
    expect(await draft()).toEqual(prior.publicQuads.map(key).sort());
  });

  it.each([true, false])('requires exact VM evidence when the live graph is gone (archived %s)', async archived => {
    const { publisher, store, vm, pull, prior, next, draft } = await confirmedVersion();
    if (archived) await pull();
    await store.dropGraph(vm);
    const renew = () => publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next, prior.publicQuads);
    if (!archived) {
      await expect(renew()).rejects.toThrow(/No exact VM/);
      return;
    }
    await renew();
    expect(await draft()).toEqual(next.map(key).sort());
  });

  it('preserves the VM-only confirmation when an unpublished seal has identical content', async () => {
    const { publisher, store, pull, renew, next, draft } = await confirmedVersion(false, 'vm');
    await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME,
      agentAddress: AGENT, assertionVersion: 2 });
    await expect(pull()).resolves.toMatchObject({ assertionVersion: '1' });
    await renew();
    expect(await draft()).toEqual(next.map(key).sort());
  });

  it.each(['matching', 'version', 'root'])('checks remote VM evidence without a local lifecycle pointer (%s)', async mode => {
    const { store, pull, draft, prior, advance } = await confirmedVersion();
    const graph = contextGraphMetaUri(CG);
    await store.deleteByPattern({ graph, subject: assertionLifecycleUri(CG, AGENT, NAME), predicate: DKG + 'vmCurrentAssertion' });
    if (mode === 'version') await advance();
    if (mode === 'root') {
      await store.deleteByPattern({ graph, subject: prior.kaUal, predicate: DKG + 'merkleRoot' });
      await store.insert([q(prior.kaUal, DKG + 'merkleRoot', JSON.stringify('0'.repeat(64)), graph)]);
    }
    if (mode === 'matching') await expect(pull()).resolves.toMatchObject({ assertionVersion: '1' });
    else await expect(pull()).rejects.toMatchObject({ code: 'UNSEALED_PULL_FROM_BLOCKED' });
    expect(await draft()).toEqual(prior.publicQuads.map(key).sort());
  });

  it('pulls a confirmed version from the shared archive', async () => {
    const { pull, draft, prior } = await confirmedVersion();
    await pull();
    expect(await draft()).toEqual(prior.publicQuads.map(key).sort());
  });

  it('renews directly from a confirmed version with a shared seal', async () => {
    const { renew, draft, next } = await confirmedVersion();
    await renew();
    expect(await draft()).toEqual(next.map(key).sort());
  });

  it('cannot reopen an archived seal when the same root is confirmed at a newer version', async () => {
    const { publisher, store } = await makePublisher();
    const prior = await seedShared(publisher, store);
    await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm');
    const stale = knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory,
      createGraphKnowledgeAssetScope(prior.kaUal, prior.assertionVersion));
    await store.insert(prior.publicQuads.map(q => ({ ...q, graph: stale })));
    const original = contextGraphAssertionUri(CG, AGENT, NAME) + '/_recovery_seal';
    await store.update(`WITH <${contextGraphPrivateUri(CG)}>
      DELETE { <${original}/swm> ?p ?o } INSERT { <${original}> ?p ?o } WHERE { <${original}/swm> ?p ?o }`);
    const meta = contextGraphMetaUri(CG);
    const version = (n: bigint) => q(prior.kaUal, DKG + 'assertionVersion', `"${n}"^^<http://www.w3.org/2001/XMLSchema#integer>`, meta);
    const current = BigInt(prior.assertionVersion);
    await store.insert([
      q(assertionLifecycleUri(CG, AGENT, NAME), DKG + 'vmCurrentAssertion', JSON.stringify(prior.merkleRoot.slice(2)), meta),
      q(prior.kaUal, DKG + 'merkleRoot', JSON.stringify(prior.merkleRoot.slice(2)), meta),
      q(prior.kaUal, DKG + 'status', '"confirmed"', meta),
      version(current),
    ]);
    const next = [q(ENTITY_3, SCHEMA, '"New"')];
    await publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next);
    const before = await publisher.assertionQuery(CG, NAME, AGENT);
    expect(before.map(key)).toEqual(next.map(key));
    await store.delete([version(current)]);
    await store.insert([version(current + 1n)]);
    await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next)).rejects.toThrow('confirmed VM');
    await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next, prior.publicQuads)).rejects.toThrow('confirmed VM');
    expect(await publisher.assertionQuery(CG, NAME, AGENT)).toEqual(before);
  });
});
