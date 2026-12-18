import { CG, AGENT, NAME, SCHEMA, DKG, ENTITY_3, makePublisher, q, key, seedShared, cleanupPullFixtures } from './_helpers/assertion-pull.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ASSERTION_SEAL_PREDICATES, MemoryLayer, assertionLifecycleUri, contextGraphAssertionUri, contextGraphMetaUri, contextGraphPrivateUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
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
    const resolution = await import('../src/workspace-resolution.js');
    const head = vi.spyOn(resolution, 'resolveKnowledgeAssetWorkspaceHead').mockResolvedValue(undefined);
    await reopen();
    await reopen();
    await publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"unpublished"')]);
    await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME,
      agentAddress: AGENT, assertionVersion: 2 });
    expect(head).not.toHaveBeenCalled();
    await reopen();
    expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort()).toEqual(original.publicQuads.map(key).sort());
    expect(head).not.toHaveBeenCalled();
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

  it.each(['pull', 'renew', 'both-archived', 'shared-only', 'stale-shared', 'swm-pull', 'swm-renew', 'swm-recreate', 'swm-fallback', 'swm-copy-failed', 'swm-missing-vm', 'swm-advance', 'swm-dangling', 'unpublished'])('uses a dual-layer seal after failed SWM cleanup and reopen for %s', async action => {
    const { publisher, store } = await makePublisher();
    const prior = await seedShared(publisher, store);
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
    await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm');
    const next = [q(ENTITY_3, SCHEMA, '"renewed"')];
    const pull = () => publisher.assertionPullFrom(CG, NAME, AGENT, 'vm', { onConflict: 'replace' });
    if (action.startsWith('swm-') || action === 'unpublished') {
      await publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"unpublished"')]);
      const newer = await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME,
        agentAddress: AGENT, assertionVersion: 2 });
      if (action === 'unpublished' || action === 'swm-dangling') {
        if (action === 'swm-dangling') await publisher.assertionPromote(CG, NAME, AGENT);
        const workspace = 'did:dkg:context-graph:' + CG + '/_shared_memory_meta';
        const head = prior.kaUal + '#dkg-swm-head';
        await store.deleteByPattern({ graph: workspace, subject: head, predicate: DKG + 'shareOperationId' });
        await store.insert([q(head, DKG + 'shareOperationId', '"dangling"', workspace)]);
        if (action === 'swm-dangling') {
          const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
          const before = await snapshot();
          await expect(pull()).rejects.toThrow('unfinished promote');
          expect(await snapshot()).toEqual(before);
          return;
        }
        await pull();
        expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort()).toEqual(prior.publicQuads.map(key).sort());
        return;
      }
      await publisher.assertionPromote(CG, NAME, AGENT);
      if (action === 'swm-advance') {
        const apply = store.update.bind(store);
        let delayed!: Parameters<typeof apply>;
        vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
          delayed = args;
          throw new Error('queued retirement');
        });
        await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next)).rejects.toThrow('queued retirement');
        const version = (number: bigint) => q(prior.kaUal, DKG + 'assertionVersion',
          `"${number}"^^<http://www.w3.org/2001/XMLSchema#integer>`, meta);
        const current = BigInt(prior.assertionVersion);
        await store.delete([version(current)]);
        await store.insert([version(current + 1n)]);
        const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
        const advanced = await snapshot();
        await apply(...delayed);
        expect(await snapshot()).toEqual(advanced);
        return;
      }
      if (action === 'swm-missing-vm') {
        await store.dropGraph(vm);
        const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
        const before = await snapshot();
        await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next)).rejects.toThrow(/exact VM content/);
        expect(await snapshot()).toEqual(before);
        await expect(publisher.assertionPullFrom(CG, NAME, AGENT, 'swm', { onConflict: 'replace' })).rejects.toThrow(/exact VM content/);
        expect(await snapshot()).toEqual(before);
        return;
      }
      if (action === 'swm-fallback' || action === 'swm-copy-failed') {
        Object.defineProperty(store, 'atomicSparqlModify', { configurable: true, value: false });
      }
      if (action === 'swm-copy-failed') {
        const insert = store.insert.bind(store);
        const original = contextGraphAssertionUri(CG, AGENT, NAME) + '/_recovery_seal';
        const failure = vi.spyOn(store, 'insert').mockImplementation(async (quads, options) => {
          if (quads.some(row => row.subject === original)) throw new Error('predecessor copy failed');
          return insert(quads, options);
        });
        const snapshot = () => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
        const before = await snapshot();
        await expect(publisher.assertionPullFrom(CG, NAME, AGENT, 'swm', { onConflict: 'replace' }))
          .rejects.toThrow('predecessor copy failed');
        failure.mockRestore();
        expect(await snapshot()).toEqual(before);
      }
      if (action === 'swm-renew') await publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next);
      else await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm', { onConflict: 'replace' });
      expect(await pull()).toMatchObject({ kaUal: prior.kaUal, assertionVersion: prior.assertionVersion });
      if (action === 'swm-recreate') {
        await publisher.assertionDiscard(CG, NAME, AGENT);
        await publisher.assertionCreate(CG, NAME, AGENT);
        await store.dropGraph(knowledgeAssetLayerGraphUri(CG, MemoryLayer.SharedWorkingMemory,
          createGraphKnowledgeAssetScope(newer.kaUal, newer.assertionVersion)));
        await publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next);
        expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key)).toEqual(next.map(key));
        return;
      }
      expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort()).toEqual(prior.publicQuads.map(key).sort());
      expect(await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm', { onConflict: 'replace' }))
        .toMatchObject({ kaUal: newer.kaUal, assertionVersion: newer.assertionVersion });
      expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort()).toEqual(newer.publicQuads.map(key).sort());
      return;
    }
    if (action === 'stale-shared') {
      const version = (n: bigint) => q(prior.kaUal, DKG + 'assertionVersion', `"${n}"^^<http://www.w3.org/2001/XMLSchema#integer>`, meta);
      const current = BigInt(prior.assertionVersion);
      await store.delete([version(current)]);
      await store.insert([version(current + 1n)]);
      await expect(pull()).rejects.toThrow(/seal/i);
      expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort()).toEqual(prior.publicQuads.map(key).sort());
      return;
    }
    if (action === 'both-archived') await pull();
    if (action === 'both-archived' || action === 'shared-only') {
      await store.dropGraph(vm);
      const renew = () => publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next, prior.publicQuads);
      if (action === 'shared-only') {
        await expect(renew()).rejects.toThrow(/No exact VM/);
        return;
      }
      await renew();
    } else if (action === 'pull') await pull();
    else await publisher.assertionReplacePublicDraft(CG, NAME, AGENT, next);
    expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort())
      .toEqual((action === 'pull' ? prior.publicQuads : next).map(key).sort());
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
