// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ASSERTION_SEAL_PREDICATES, assertionLifecycleUri, contextGraphMetaUri, contextGraphAssertionUri, parseAssertionSealQuads, buildAuthorAttestationTypedData } from '@origintrail-official/dkg-core';
import { GraphManager } from '@origintrail-official/dkg-storage';
import { workspaceOperationSubject, workspacePublicQuadsDigest, swmKaWriteLockKey, withKeyedLocks, computeFlatKCRootV10, storeKnowledgeAssetOperationPublicQuads, resolveKnowledgeAssetWorkspaceHead } from '@origintrail-official/dkg-publisher';
import { DKGAgent } from '@origintrail-official/dkg-agent';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { makeTestKaNumberAllocator } from '../../agent/test/_helpers/ka-allocator.js';
import { createKnowledgeAssetRouteHarness, CG_ID, ASSERTION_NAME } from './_helpers/knowledge-asset-route.js';

describe('signed creation through pinned publication', () => {
  const { startWith, postRoot, post } = createKnowledgeAssetRouteHarness();
  it.each(['signer', 'default', 'discarded', 'numbered', 'both'])('first signed finalize uses the open %s draft without an allocator', async lane => {
    const operator = ethers.Wallet.createRandom();
    const wallet = ethers.Wallet.createRandom();
    const chain = new MockChainAdapter('mock:31337', operator.address);
    const agent = await DKGAgent.create({
      name: 'FirstFinalize', listenHost: '127.0.0.1', nodeRole: 'edge', chainAdapter: chain,
      rfc64CatalogActivation: { enabled: false },
    });
    onTestFinished(() => agent.stop());
    await agent.start();
    Object.assign(agent, { defaultAgentAddress: operator.address });
    await agent.createContextGraph({ id: CG_ID, name: CG_ID, callerAgentAddress: operator.address });
    await agent.registerContextGraph(CG_ID, { accessPolicy: 0, publishPolicy: 1, callerAgentAddress: operator.address });
    await startWith({ create: agent.assertion.create.bind(agent.assertion), history: agent.assertion.history.bind(agent.assertion),
      write: agent.assertion.write.bind(agent.assertion), finalize: agent.assertion.finalize.bind(agent.assertion) });
    const reservedKaId = (BigInt(wallet.address) << 96n) | 7n;
    const quads = [{ subject: 'urn:test:first', predicate: 'urn:label', object: '"signed"', graph: '' }];
    const typed = buildAuthorAttestationTypedData({
      chainId: await chain.getEvmChainId(), kav10Address: await chain.getKnowledgeAssetsLifecycleAddress(),
      authorAddress: wallet.address, reservedKaId, schemeVersion: 1, merkleRoot: computeFlatKCRootV10(quads, []),
    });
    const sig = ethers.Signature.from(await wallet.signTypedData(typed.domain, typed.types, typed.message));
    const useSigner = lane === 'signer' || lane === 'discarded' || lane === 'numbered';
    const author = useSigner ? wallet.address : operator.address;
    const other = useSigner ? operator.address : wallet.address;
    if (lane === 'discarded' || lane === 'numbered') {
      if (lane === 'numbered') {
        await agent.publisher.assertionCreate(CG_ID, ASSERTION_NAME, operator.address, undefined, {
          allocateKaNumber: async () => ({ number: 11n, reservedUal: `did:dkg:mock:31337/${operator.address}/11` }),
        });
      } else await agent.assertion.create(CG_ID, ASSERTION_NAME, { agentAddress: operator.address });
      await agent.assertion.discard(CG_ID, ASSERTION_NAME, { agentAddress: operator.address });
    }
    if (useSigner) {
      await agent.assertion.create(CG_ID, ASSERTION_NAME, { agentAddress: wallet.address });
      await agent.assertion.write(CG_ID, ASSERTION_NAME, quads, { agentAddress: wallet.address });
    } else {
      const opened = await postRoot({ contextGraphId: CG_ID, name: ASSERTION_NAME, quads, finalize: false });
      expect(opened.status, JSON.stringify(opened.body)).toBe(201);
      await agent.assertion.create(CG_ID, ASSERTION_NAME, { agentAddress: wallet.address, ...(lane === 'default' && { reservedKaId: reservedKaId + 1n }) });
      await agent.assertion.write(CG_ID, ASSERTION_NAME, [{ ...quads[0], object: '"other"' }], { agentAddress: wallet.address });
    }
    const snapshot = (owner: string) => agent.store.query(`SELECT ?s ?p ?o WHERE {
        VALUES ?s { <${assertionLifecycleUri(CG_ID, owner, ASSERTION_NAME)}> <${contextGraphAssertionUri(CG_ID, owner, ASSERTION_NAME)}> }
        GRAPH <${contextGraphMetaUri(CG_ID)}> { ?s ?p ?o }
      } ORDER BY ?s ?p ?o`);
    const before = await snapshot(other);
    // Pause after checking the free slot, before persisting it. An ordinary
    // create for the same author and number must not pass that check too.
    let resume!: () => void;
    let reached!: () => void;
    const paused = new Promise<void>(resolve => { reached = resolve; });
    const release = new Promise<void>(resolve => { resume = resolve; });
    const insert = agent.store.insert.bind(agent.store);
    const spy = vi.spyOn(agent.store, 'insert').mockImplementation(async (rows, options) => {
      if (lane === 'signer' && rows.some(q => q.predicate === ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT)) {
        reached();
        await release;
      }
      return insert(rows, options);
    });
    const finalize = post('wm/finalize', { contextGraphId: CG_ID, preSignedAuthorAttestation: {
      address: wallet.address.toLowerCase(), reservedKaId: String(reservedKaId), signature: { r: sig.r, vs: sig.yParityAndS },
    } });
    let claim: Promise<unknown> | undefined;
    try {
      if (lane === 'signer') {
        await Promise.race([paused, finalize.then(() => { throw new Error('seal write never paused'); })]);
        const allocateKaNumber = vi.fn(async () => ({ number: 7n, reservedUal: `did:dkg:mock:31337/${author.toLowerCase()}/7` }));
        claim = agent.publisher.assertionCreate(CG_ID, 'racer', author, undefined, { allocateKaNumber })
          .then(() => 'claimed', error => error);
        await new Promise(resolve => setImmediate(resolve));
        expect(allocateKaNumber).not.toHaveBeenCalled();
      }
    } finally { resume(); spy.mockRestore(); }
    const result = await finalize;
    if (claim) {
      await expect(claim).resolves.toMatchObject({ code: 'KA_SLOT_ALREADY_CLAIMED' });
      await expect(agent.store.query(`SELECT ?s ?o WHERE { GRAPH <${contextGraphMetaUri(CG_ID)}> {
        ?s <http://dkg.io/ontology/kaId> ?o } }`)).resolves.toMatchObject({
          type: 'bindings', bindings: [{ s: assertionLifecycleUri(CG_ID, author, ASSERTION_NAME), o: expect.stringMatching(/^"7"/) }],
        });
    }
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body).toMatchObject({
      eip712Digest: ethers.TypedDataEncoder.hash(typed.domain, typed.types, typed.message),
      assertionUri: contextGraphAssertionUri(CG_ID, author, ASSERTION_NAME),
    });
    expect(await snapshot(other)).toEqual(before);
    expect(await snapshot(author)).toMatchObject({ type: 'bindings', bindings: expect.arrayContaining([
      expect.objectContaining({ p: ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT }),
      expect.objectContaining({ p: 'http://dkg.io/ontology/kaId', o: expect.stringMatching(/^"7"/) }),
    ]) });
    if (lane === 'signer' || lane === 'default') {
      const opts = { agentAddress: wallet.address };
      const signed = { ...opts, preSignedAuthorAttestation: {
        address: wallet.address, reservedKaId,
        signature: { r: ethers.getBytes(sig.r), vs: ethers.getBytes(sig.yParityAndS) },
      } };
      await agent.assertion.create(CG_ID, 'other-slot', opts);
      const competing = [{ ...quads[0]!, object: '"competing"' }];
      await agent.assertion.write(CG_ID, 'other-slot', competing, opts);
      const rival = buildAuthorAttestationTypedData({
        chainId: await chain.getEvmChainId(), kav10Address: await chain.getKnowledgeAssetsLifecycleAddress(),
        authorAddress: wallet.address, reservedKaId, schemeVersion: 1, merkleRoot: computeFlatKCRootV10(competing, []),
      });
      const otherSig = ethers.Signature.from(await wallet.signTypedData(rival.domain, rival.types, rival.message));
      const competitor = { ...opts, preSignedAuthorAttestation: {
        address: wallet.address, reservedKaId,
        signature: { r: ethers.getBytes(otherSig.r), vs: ethers.getBytes(otherSig.yParityAndS) },
      } };
      const read = () => agent.store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
      const intact = await read();
      await expect(agent.assertion.finalize(CG_ID, 'other-slot', competitor)).rejects.toMatchObject({ code: 'KA_SLOT_ALREADY_CLAIMED' });
      expect(await read()).toEqual(intact);
      if (lane === 'signer') await expect(agent.assertion.finalize(CG_ID, ASSERTION_NAME, signed))
        .resolves.toMatchObject({ eip712Digest: result.body.eip712Digest });
    }
    if (!useSigner) {
      expect(await agent.assertion.query(CG_ID, ASSERTION_NAME, { agentAddress: wallet.address }))
        .toEqual([expect.objectContaining({ object: '"other"' })]);
    }
  });

  it.each([[true, true, true], [true, true, false], [true, false, false], [false, true, false], [false, false, false], [true, true, false, true], [true, true, true, false, true], [true, true, false, true, false, true]])(
    'keeps the signed commitment (agent token %s, atomic share %s, named %s, retire %s, accessors %s, replace %s)', async (scoped, atomic, named, retireSeal = false, accessors = false, replaceSeal = false) => {
    // Each request sequence owns its chain state, including the publisher's grant.
    const operator = ethers.Wallet.createRandom();
    const chain = new MockChainAdapter('mock:31337', operator.address);
    chain.setMockACKSigner(operator);
    const agent = await DKGAgent.create({
      name: 'PinnedAuthor', listenHost: '127.0.0.1', nodeRole: 'edge', chainAdapter: chain,
      kaNumberAllocator: makeTestKaNumberAllocator(), rfc64CatalogActivation: { enabled: false },
    });
    onTestFinished(() => agent.stop());
    await agent.start();
    // The in-process mock chain has no remote storage peers.
    Object.assign(chain, { getUpdateAckDigestFields: async () => ({
      contextGraphId: 1n, preUpdateMerkleRootCount: 1n, newTokenAmount: 0n, mintAmount: 0n, burnTokenIds: [],
    }) });
    const mockAcks = () => async () => [{
      peerId: 'mock-storage', nodeIdentityId: 1n, signatureR: new Uint8Array(32), signatureVS: new Uint8Array(32),
    }];
    Object.assign(agent, { defaultAgentAddress: operator.address, createV10ACKProvider: mockAcks, createV10UpdateACKProvider: mockAcks });
    await agent.createContextGraph({ id: CG_ID, name: CG_ID, callerAgentAddress: operator.address });
    await agent.registerContextGraph(CG_ID, { accessPolicy: 0, publishPolicy: 1, callerAgentAddress: operator.address });
    // A confirmed update needs the publisher EOA to sign UpdateAuthorAttestation.
    const wallet = scoped && atomic ? operator : ethers.Wallet.createRandom();
    const reservedKaId = (BigInt(wallet.address) << 96n) | 7n;
    const quads = [{ subject: 'urn:test:pin', predicate: 'urn:label', object: '"signed"', graph: '' }];
    const typed = buildAuthorAttestationTypedData({
      chainId: await agent.chain.getEvmChainId!(), kav10Address: await agent.chain.getKnowledgeAssetsLifecycleAddress!(),
      authorAddress: wallet.address, reservedKaId, schemeVersion: 1, merkleRoot: computeFlatKCRootV10(quads, []),
    });
    const sig = ethers.Signature.from(await wallet.signTypedData(typed.domain, typed.types, typed.message));
    const spelling = !scoped && !atomic ? '0x' + wallet.address.slice(2).toUpperCase() : wallet.address;
    const preSignedAuthorAttestation = { address: spelling, reservedKaId: reservedKaId.toString(),
      signature: { r: sig.r, vs: sig.yParityAndS } };
    const originalSubmit = agent.publishFromSharedMemory.bind(agent);
    const submit = vi.spyOn(agent, 'publishFromSharedMemory');
    await startWith({ create: agent.assertion.create.bind(agent.assertion), history: agent.assertion.history.bind(agent.assertion),
      promote: agent.assertion.promote.bind(agent.assertion),
      prepareDurableShare: agent.assertion.prepareDurableShare.bind(agent.assertion),
      write: agent.assertion.write.bind(agent.assertion), finalize: agent.assertion.finalize.bind(agent.assertion) },
      { resolveAgentByToken: (token: string) => token === 'pinned' ? wallet.address : undefined,
        publishFromFinalizedAssertion: agent.publishFromFinalizedAssertion.bind(agent) },
      scoped ? { requestAgentAddress: wallet.address, requestToken: 'pinned' } : {});
    const previous = buildAuthorAttestationTypedData({
      chainId: await agent.chain.getEvmChainId!(), kav10Address: await agent.chain.getKnowledgeAssetsLifecycleAddress!(),
      authorAddress: wallet.address, reservedKaId, schemeVersion: 1,
      merkleRoot: computeFlatKCRootV10([{ ...quads[0], object: '"original"' }], []),
    });
    const original = ethers.Signature.from(await wallet.signTypedData(previous.domain, previous.types, previous.message));
    const subGraphName = named ? 'notes' : undefined;
    if (subGraphName) {
      await agent.createSubGraph(CG_ID, subGraphName);
      const rootId = reservedKaId - 1n;
      const root = buildAuthorAttestationTypedData({
        chainId: await chain.getEvmChainId(), kav10Address: await chain.getKnowledgeAssetsLifecycleAddress(),
        authorAddress: wallet.address, reservedKaId: rootId, schemeVersion: 1, merkleRoot: computeFlatKCRootV10(quads, []),
      });
      const signature = ethers.Signature.from(await wallet.signTypedData(root.domain, root.types, root.message));
      const sibling = await postRoot({ contextGraphId: CG_ID, name: ASSERTION_NAME, quads, alsoShareSwm: true,
        preSignedAuthorAttestation: { address: spelling, reservedKaId: String(rootId),
          signature: { r: signature.r, vs: signature.yParityAndS } } });
      expect(sibling.status, JSON.stringify(sibling.body)).toBe(201);
    }
    const prior = await postRoot({ contextGraphId: CG_ID, subGraphName, name: ASSERTION_NAME, quads: [{ ...quads[0], object: '"original"' }],
      preSignedAuthorAttestation: { ...preSignedAuthorAttestation, signature: { r: original.r, vs: original.yParityAndS } } });
    expect(prior.status, JSON.stringify(prior.body)).toBe(201);
    expect(prior.body.authorDigest).toBe(ethers.TypedDataEncoder.hash(previous.domain, previous.types, previous.message));
    await agent.assertion.discard(CG_ID, ASSERTION_NAME, { agentAddress: spelling, subGraphName });
    const signed = { contextGraphId: CG_ID, subGraphName, preSignedAuthorAttestation };
    const created = await postRoot({ ...signed, name: ASSERTION_NAME, quads, alsoShareSwm: atomic });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const expectedAuthorDigest = created.body.authorDigest;
    expect(expectedAuthorDigest).toBe(ethers.TypedDataEncoder.hash(typed.domain, typed.types, typed.message));
    if (!scoped) {
      const slot = (BigInt(operator.address) << 96n) | 9n;
      const data = buildAuthorAttestationTypedData({
        chainId: await chain.getEvmChainId(), kav10Address: await chain.getKnowledgeAssetsLifecycleAddress(),
        authorAddress: operator.address, reservedKaId: slot, schemeVersion: 1, merkleRoot: computeFlatKCRootV10(quads, []),
      });
      const other = ethers.Signature.from(await operator.signTypedData(data.domain, data.types, data.message));
      const competing = await postRoot({ contextGraphId: CG_ID, subGraphName, name: ASSERTION_NAME, quads, preSignedAuthorAttestation: {
        address: operator.address, reservedKaId: slot.toString(), signature: { r: other.r, vs: other.yParityAndS },
      } });
      expect(competing.status, JSON.stringify(competing.body)).toBe(201);
      expect(competing.body.authorDigest).not.toBe(expectedAuthorDigest);
    }
    const historical = wallet.address === wallet.address.toLowerCase()
      ? '0x' + wallet.address.slice(2).toUpperCase() : wallet.address.toLowerCase();
    if (scoped && !atomic) {
      await agent.publisher.assertionCreate(CG_ID, ASSERTION_NAME, historical, subGraphName, {
        allocateKaNumber: async () => ({ number: 17n, reservedUal: `did:dkg:mock:31337/${historical}/17` }),
      });
    }
    let expectedShareOperationId = created.body.shareOperationId;
    if (!atomic) {
      const conflict = await post('wm/finalize', { ...signed, preSignedAuthorAttestation: {
        ...preSignedAuthorAttestation, signature: { ...preSignedAuthorAttestation.signature, r: ethers.ZeroHash },
      } });
      expect(conflict, JSON.stringify(conflict.body)).toMatchObject({ status: 409, body: { code: 'AUTHOR_ATTESTATION_CONFLICT' } });
      const retry = await post('wm/finalize', { ...signed, preSignedAuthorAttestation: {
        ...preSignedAuthorAttestation, address: wallet.address.toLowerCase(),
      } });
      expect(retry, JSON.stringify(retry.body)).toMatchObject({ status: 200, body: { eip712Digest: expectedAuthorDigest } });
      expectedShareOperationId = (await agent.assertion.promote(CG_ID, ASSERTION_NAME, { agentAddress: spelling, subGraphName })).shareOperationId;
    } else {
      expect(created.body.swmShared).toBe(true);
    }
    expect(expectedShareOperationId).toBeTruthy();
    const publish = { contextGraphId: CG_ID, subGraphName, selectedAuthorAgentAddress: spelling, expectedAuthorDigest, expectedShareOperationId };
    // Simulate a sync union. Both IDs have an equivalent persisted operation
    // with the same signed content. Only one is the current local promotion.
    const alias = 'zzzz-equivalent-operation';
    const graphManager = new GraphManager(agent.store);
    const kaUal = `did:dkg:${chain.chainId}/${wallet.address.toLowerCase()}/7`;
    const input = { store: agent.store, graphManager, contextGraphId: CG_ID, subGraphName, kaUal };
    const head = (await resolveKnowledgeAssetWorkspaceHead(input))!;
    if (!scoped && !atomic) {
      const digest = { subject: workspaceOperationSubject(CG_ID, expectedShareOperationId),
        predicate: 'http://dkg.io/ontology/publicQuadsDigest', graph: graphManager.sharedMemoryMetaUri(CG_ID, subGraphName),
        object: JSON.stringify(head.publicQuadsDigest) };
      const altered = { ...digest, object: JSON.stringify(workspacePublicQuadsDigest([{ ...quads[0]!, object: '"other"' }])) };
      const mint = vi.spyOn(chain, 'createKnowledgeAssets');
      const locator = await agent.store.query(`SELECT ?g WHERE { GRAPH <${digest.graph}> {
        <${digest.subject}> <http://dkg.io/ontology/publicSnapshotGraph> ?g } }`);
      const graph = locator.type === 'bindings' && locator.bindings[0]?.g;
      if (!graph) throw new Error('missing operation snapshot');
      const damaged = { ...quads[0]!, object: '"damaged"', graph };
      const stage = vi.spyOn(agent.publisher, 'stageKnowledgeAssetSharedWorkingMemoryV1');
      await agent.store.insert([damaged]);
      try {
        expect((await resolveKnowledgeAssetWorkspaceHead(input))?.publicQuadsDigest).toBe(head.publicQuadsDigest);
        const corrupt = await post('vm/publish-pinned', publish);
        expect(corrupt.status).toBeGreaterThanOrEqual(400);
        expect(stage).toHaveBeenCalledWith(expect.objectContaining({ reuseExistingOperation: 'verify-only' }));
        expect(mint).not.toHaveBeenCalled();
      } finally {
        stage.mockRestore();
        await agent.store.delete([damaged]);
      }
      await agent.store.delete([digest]);
      await agent.store.insert([altered]);
      try {
        expect((await resolveKnowledgeAssetWorkspaceHead(input))?.publicQuadsDigest).not.toBe(head.publicQuadsDigest);
        expect(await post('vm/publish-pinned', publish)).toMatchObject({ status: 409, body: { code: 'PUBLISH_INTENT_STALE' } });
        expect(submit).not.toHaveBeenCalled();
        expect(mint).not.toHaveBeenCalled();
      } finally {
        await agent.store.delete([altered]);
        await agent.store.insert([digest]);
        mint.mockRestore();
      }
    }
    await storeKnowledgeAssetOperationPublicQuads({
      ...input, shareOperationId: alias, assertionVersion: head.assertionVersion, quads,
      publisherPeerId: head.publisherPeerId, privateTripleCount: head.privateTripleCount,
      accessPolicy: head.access.accessPolicy, allowedPeers: [...(head.access.allowedPeers ?? [])],
      agentAddress: wallet.address, timestamp: new Date(Date.now() + 60_000),
    });
    await agent.store.insert([{
      subject: kaUal + '#dkg-swm-head', predicate: 'http://dkg.io/ontology/shareOperationId',
      object: JSON.stringify(alias), graph: graphManager.sharedMemoryMetaUri(CG_ID, subGraphName),
    }]);
    const current = await resolveKnowledgeAssetWorkspaceHead(input);
    expect(current?.shareOperationId).toBe(alias);
    expect(current?.shareOperationIds).toContain(expectedShareOperationId);
    // Each call has exactly one stale field. Dropping either pin during
    // author resolution would submit an unintended transaction.
    for (const staleField of [{ expectedShareOperationId: alias }, { expectedAuthorDigest: prior.body.authorDigest }]) {
      const options = { agentAddress: spelling, subGraphName, expectedAuthorDigest, expectedShareOperationId, ...staleField };
      const resolve = agent.resolveFinalizedAssertionPublishAuthor.bind(agent);
      let resume!: () => void;
      const gate = new Promise<void>(ready => { resume = ready; });
      const paused = vi.spyOn(agent, 'resolveFinalizedAssertionPublishAuthor').mockImplementationOnce(async (...args) => {
        await gate;
        return resolve(...args);
      });
      const pending = agent.publishFromFinalizedAssertion(CG_ID, ASSERTION_NAME, options);
      try {
        expect(paused).toHaveBeenCalledOnce();
        Object.assign(options, { expectedAuthorDigest: undefined, expectedShareOperationId: undefined });
      } finally { resume(); paused.mockRestore(); }
      await expect(pending).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
    }
    const stale = await post('vm/publish-pinned', { ...publish, expectedShareOperationId: alias });
    expect(stale, JSON.stringify(stale.body)).toMatchObject({ status: 409, body: { code: 'PUBLISH_INTENT_STALE' } });
    const denied = await post('vm/publish-pinned', { ...publish, expectedAuthorDigest: prior.body.authorDigest });
    expect(denied, JSON.stringify(denied.body)).toMatchObject({ status: 409, body: { code: 'PUBLISH_INTENT_STALE' } });
    expect(submit).not.toHaveBeenCalled();
    // Advance the complete SWM head during payload loading, retaining
    // the marker and the alternate operation's verified payload.
    const key = swmKaWriteLockKey(CG_ID, subGraphName, kaUal);
    const pinnedRow = { subject: kaUal + '#dkg-swm-head', predicate: 'http://dkg.io/ontology/shareOperationId',
      object: JSON.stringify(expectedShareOperationId), graph: graphManager.sharedMemoryMetaUri(CG_ID, subGraphName) };
    const loader = agent as unknown as { _loadSelectedSWMQuads(...args: unknown[]): Promise<unknown> };
    const load = loader._loadSelectedSWMQuads.bind(loader);
    if (retireSeal) {
      const clearing = vi.spyOn(loader, '_loadSelectedSWMQuads').mockImplementationOnce(async (...args) => {
        const data = await load(...args);
        if (replaceSeal) {
          const subject = contextGraphAssertionUri(CG_ID, spelling, ASSERTION_NAME, subGraphName);
          const graph = contextGraphMetaUri(CG_ID);
          const rows = await agent.store.query(`CONSTRUCT { <${subject}> ?p ?o } WHERE { GRAPH <${graph}> { <${subject}> ?p ?o } }`);
          if (rows.type !== 'quads') throw new Error('missing seal');
          const r = rows.quads.find(row => row.predicate === ASSERTION_SEAL_PREDICATES.AUTHOR_ATTESTATION_R)!;
          const swapped = { ...r, graph, object: `"${original.r.slice(2)}"^^<http://www.w3.org/2001/XMLSchema#hexBinary>` };
          await agent.store.delete([{ ...r, graph }]);
          await agent.store.insert([swapped]);
          expect(parseAssertionSealQuads(rows.quads.map(row => row === r ? swapped : row), subject)).toBeTruthy();
        } else await agent.publisher.clearAssertionSeal(CG_ID, ASSERTION_NAME, spelling, subGraphName);
        return data;
      });
      const response = await post('vm/publish-pinned', publish);
      expect(clearing).toHaveBeenCalledOnce();
      expect(response).toMatchObject({ status: 409, body: { code: 'PUBLISH_INTENT_STALE' } });
      expect(submit).not.toHaveBeenCalled();
      return;
    }
    const duringLoad = vi.spyOn(loader, '_loadSelectedSWMQuads').mockImplementationOnce(async (...args) => {
      const data = await load(...args);
      await withKeyedLocks(agent.publisher.writeLocks, [key], async () => { await agent.store.delete([pinnedRow]); });
      return data;
    });
    expect((await post('vm/publish-pinned', publish)).status).toBe(409);
    expect(duringLoad).toHaveBeenCalled();
    duringLoad.mockRestore();
    expect(await agent.publisher.hasSwmShareComplete(CG_ID, ASSERTION_NAME, spelling, subGraphName)).toBe(true);
    expect(submit).not.toHaveBeenCalled();
    await agent.store.insert([pinnedRow]);
    const marker = vi.spyOn(agent.publisher, 'hasSwmShareComplete');
    marker.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect((await post('vm/publish-pinned', publish)).status).toBe(409);
    expect(marker).toHaveBeenCalledTimes(2);
    expect(submit).not.toHaveBeenCalled();
    marker.mockRestore();
    const held: boolean[] = [];
    const queued: boolean[] = [];
    let writer: Promise<void> | undefined;
    const cleanup = agent.publisher.clearPublishedKnowledgeAssetSwm.bind(agent.publisher);
    const retire = vi.spyOn(agent.publisher, 'clearPublishedKnowledgeAssetSwm').mockImplementation(async (...args) => {
      writer = withKeyedLocks(agent.publisher.writeLocks, [key], async () => {
        queued.push(await agent.publisher.hasSwmShareComplete(CG_ID, ASSERTION_NAME, spelling, subGraphName));
      });
      return cleanup(...args);
    });
    const recordSubmission = originalSubmit;
    submit.mockImplementationOnce(async (...args) => {
      held.push(agent.publisher.writeLocks.has(key));
      return recordSubmission(...args);
    });
    if (accessors) {
      // A second historical claim on the same number is ambiguous even
      // when only one of the two claims retains a matching seal.
      const meta = contextGraphMetaUri(CG_ID);
      const owner = assertionLifecycleUri(CG_ID, spelling, ASSERTION_NAME, subGraphName);
      const aliasOwner = assertionLifecycleUri(CG_ID, historical, ASSERTION_NAME, subGraphName);
      const rows = await agent.store.query(`CONSTRUCT { <${owner}> ?p ?o } WHERE { GRAPH <${meta}> { <${owner}> ?p ?o } }`);
      if (rows.type !== 'quads' || !rows.quads.length) throw new Error('missing reservation');
      const duplicate = rows.quads.map(row => ({ ...row, subject: aliasOwner, graph: meta }));
      await agent.store.insert(duplicate);
      try {
        await expect(agent.publishFromFinalizedAssertion(CG_ID, ASSERTION_NAME, {
          agentAddress: spelling, subGraphName, expectedAuthorDigest, expectedShareOperationId,
        })).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
        expect(submit).not.toHaveBeenCalled();
      } finally { await agent.store.delete(duplicate); }
      let author = historical;
      expect(author).not.toBe(spelling);
      const graph = subGraphName;
      class PublishSelection {
        get agentAddress() { return author; }
        get subGraphName() { return graph; }
        get expectedAuthorDigest() { return publish.expectedAuthorDigest; }
        get expectedShareOperationId() { return publish.expectedShareOperationId; }
        clearSharedMemoryAfter = true;
      }
      const resolve = agent.resolveFinalizedAssertionPublishAuthor.bind(agent);
      let resume!: () => void;
      const gate = new Promise<void>(ready => { resume = ready; });
      const paused = vi.spyOn(agent, 'resolveFinalizedAssertionPublishAuthor').mockImplementationOnce(async (...args) => {
        await gate;
        return resolve(...args);
      });
      const pending = agent.publishFromFinalizedAssertion(CG_ID, ASSERTION_NAME, new PublishSelection());
      try {
        expect(paused).toHaveBeenCalledOnce();
        author = ethers.Wallet.createRandom().address;
        expect(author).not.toBe(wallet.address);
        expect(graph).toBe('notes');
      } finally { resume(); paused.mockRestore(); }
      await expect(pending).resolves.toMatchObject({ status: 'confirmed' });
      expect(submit.mock.calls[0][2]?.subGraphName).toBe('notes');
    } else if (!scoped && !atomic) {
      const entered = vi.spyOn(agent as unknown as { withPinnedVmPublishLocks(...args: unknown[]): Promise<unknown> },
        'withPinnedVmPublishLocks');
      const create = chain.createKnowledgeAssets.bind(chain);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const mint = vi.spyOn(chain, 'createKnowledgeAssets').mockImplementationOnce(async args => {
        await gate;
        return create(args);
      });
      const first = post('vm/publish-pinned', publish);
      try {
        await vi.waitFor(() => expect(mint).toHaveBeenCalledOnce());
        const second = post('vm/publish-pinned', publish);
        await vi.waitFor(() => expect(entered).toHaveBeenCalledTimes(2));
        const marker = vi.spyOn(agent.publisher, 'hasSwmShareComplete');
        const ordinary = agent.publishFromFinalizedAssertion(CG_ID, ASSERTION_NAME, { agentAddress: spelling, subGraphName })
          .catch(error => error);
        await vi.waitFor(() => expect(marker).toHaveBeenCalled());
        marker.mockRestore();
        release();
        expect(await first).toMatchObject({ status: 200 });
        expect(await ordinary).toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
        expect(await second).toMatchObject({ status: 409, body: { code: 'PUBLISH_INTENT_STALE' } });
        expect(mint).toHaveBeenCalledOnce();
      } finally { release(); entered.mockRestore(); mint.mockRestore(); }
    } else {
      if (scoped && !atomic) vi.spyOn(agent, 'resolveFinalizedAssertionPublishAuthor').mockResolvedValueOnce(historical);
      const published = await post('vm/publish-pinned', publish);
      expect(published.status, JSON.stringify(published.body)).toBe(200);
    }
    expect(held).toEqual([true]);
    expect(submit).toHaveBeenCalledOnce();
    expect(await agent.publisher.hasSwmShareComplete(CG_ID, ASSERTION_NAME, spelling, subGraphName)).toBe(false);
    expect(await resolveKnowledgeAssetWorkspaceHead(input)).toBeFalsy();
    expect(submit.mock.calls[0][2]?.precomputedAttestation).toMatchObject({
      reservedKaId, signature: { r: ethers.getBytes(sig.r), vs: ethers.getBytes(sig.yParityAndS) },
    });
    expect(submit.mock.calls[0][2]?.precomputedAttestation?.authorAddress.toLowerCase()).toBe(wallet.address.toLowerCase());
    await writer;
    expect(queued).toEqual([false]);
    expect(retire).toHaveBeenCalledOnce();
    if (!scoped || !atomic) return;
    await agent.assertion.pullFrom(CG_ID, ASSERTION_NAME, 'vm', { agentAddress: spelling, subGraphName, onConflict: 'replace' });
    const changed = [{ ...quads[0], object: '"signed update"' }];
    await agent.assertion.write(CG_ID, ASSERTION_NAME, changed, { agentAddress: spelling, subGraphName });
    const updateQuads = await agent.assertion.query(CG_ID, ASSERTION_NAME, { agentAddress: spelling, subGraphName });
    const update = buildAuthorAttestationTypedData({
      chainId: await chain.getEvmChainId(), kav10Address: await chain.getKnowledgeAssetsLifecycleAddress(),
      authorAddress: wallet.address, reservedKaId, schemeVersion: 1, merkleRoot: computeFlatKCRootV10(updateQuads, []),
    });
    const signedUpdate = ethers.Signature.from(await wallet.signTypedData(update.domain, update.types, update.message));
    const finalized = await post('wm/finalize', { ...signed, preSignedAuthorAttestation: {
      ...preSignedAuthorAttestation, signature: { r: signedUpdate.r, vs: signedUpdate.yParityAndS },
    } });
    expect(finalized.status, JSON.stringify(finalized.body)).toBe(200);
    const vmAccess = () => agent.store.query(`SELECT ?p ?o WHERE { GRAPH <${contextGraphMetaUri(CG_ID)}> {
      VALUES ?p { <http://dkg.io/ontology/accessPolicy> <http://dkg.io/ontology/allowedPeer> }
      <${kaUal}> ?p ?o
    } } ORDER BY ?p ?o`);
    const priorAccess = await vmAccess();
    if (!named) expect(priorAccess).toMatchObject({ type: 'bindings', bindings: expect.arrayContaining([expect.anything()]) });
    const allowedPeers = [agent.peerId];
    const promotion = await agent.assertion.promote(CG_ID, ASSERTION_NAME, { agentAddress: spelling, subGraphName,
      ...(named ? {} : { accessPolicy: 'allowList' as const, allowedPeers }) });
    const retry = { ...publish, expectedAuthorDigest: finalized.body.eip712Digest,
      expectedShareOperationId: promotion.shareOperationId };
    if (named) {
      const subject = contextGraphAssertionUri(CG_ID, spelling, ASSERTION_NAME, subGraphName);
      const graph = contextGraphMetaUri(CG_ID);
      const rows = await agent.store.query(`CONSTRUCT { <${subject}> ?p ?o } WHERE { GRAPH <${graph}> { <${subject}> ?p ?o } }`);
      if (rows.type !== 'quads' || !rows.quads.length) throw new Error('missing update seal');
      const prepare = agent._buildPrecomputedUpdateAttestationForSeal.bind(agent);
      const signer = vi.spyOn(agent, '_buildPrecomputedUpdateAttestationForSeal').mockImplementationOnce(async (...args) => {
        const attestation = await prepare(...args);
        await agent.publisher.clearAssertionSeal(CG_ID, ASSERTION_NAME, spelling, subGraphName);
        return attestation;
      });
      const send = vi.spyOn(agent, 'update');
      try {
        const stale = await post('vm/publish-pinned', retry);
        expect(signer).toHaveBeenCalledOnce();
        expect(stale).toMatchObject({ status: 409, body: { code: 'PUBLISH_INTENT_STALE' } });
        expect(send).not.toHaveBeenCalled();
      } finally {
        signer.mockRestore();
        send.mockRestore();
        await agent.store.insert(rows.quads.map(row => ({ ...row, graph })));
      }
    }
    const ack = vi.fn(async () => { throw new Error('temporary ACK failure'); });
    const provider = vi.spyOn(agent, 'createV10UpdateACKProvider').mockReturnValueOnce(ack);
    const updates = vi.spyOn(agent, 'update');
    const failed = await post('vm/publish-pinned', retry);
    expect(ack, JSON.stringify(failed.body)).toHaveBeenCalled();
    expect(failed.status).toBeGreaterThanOrEqual(400);
    provider.mockRestore();
    const retained = await resolveKnowledgeAssetWorkspaceHead(input);
    expect(retained?.shareOperationId).toBe(promotion.shareOperationId);
    if (!named) expect(retained?.access).toMatchObject({ kind: 'persisted', accessPolicy: 'allowList', allowedPeers });
    // An ordinary update already owns the KA before it asks for SWM. Pause
    // right there and begin a pinned request, then let both reach the writer.
    const [id, graph, publicRows, privateRows, options] = updates.mock.calls[0]!;
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    const stage = vi.spyOn(agent.publisher, 'stageKnowledgeAssetSharedWorkingMemoryV1')
      .mockImplementationOnce(async () => {
        await ready;
        return withKeyedLocks(agent.publisher.writeLocks, [key], async () => {
          throw new Error('direct update stopped before write');
        });
      });
    const direct = agent.update(id, graph, publicRows, privateRows, {
      subGraphName, precomputedUpdateAttestation: options!.precomputedUpdateAttestation,
    }).catch(error => error);
    await vi.waitFor(() => expect(stage).toHaveBeenCalledOnce());
    const waiting = vi.spyOn(agent as unknown as { withPinnedVmPublishLocks(...args: unknown[]): Promise<unknown> },
      'withPinnedVmPublishLocks');
    const lifecycle = vi.spyOn(agent.publisher, 'withPinnedAssertionPublish');
    const pending = post('vm/publish-pinned', retry);
    try {
      // The KA gate installs its queue entry synchronously, before returning a promise.
      await vi.waitFor(() => expect(waiting).toHaveBeenCalledOnce());
      expect(lifecycle).not.toHaveBeenCalled();
      expect(agent.publisher.writeLocks.has(key)).toBe(false);
    } finally { release(); }
    expect(await direct).toMatchObject({ message: 'direct update stopped before write' });
    const updated = await pending;
    expect(stage.mock.calls[1]?.[0]).toMatchObject({ shareOperationId: promotion.shareOperationId,
      reuseExistingOperation: true });
    stage.mockRestore();
    waiting.mockRestore();
    lifecycle.mockRestore();
    updates.mockRestore();
    expect(updated.status, JSON.stringify(updated.body)).toBe(200);
    if (!named) expect(await vmAccess()).toEqual(priorAccess);
    expect(submit).toHaveBeenCalledOnce(); // The update used the existing numeric ID.
    expect(retire).toHaveBeenCalledTimes(2);
    await writer;
    expect(queued).toEqual([false, false]);
    if (named) expect(await agent.publisher.hasSwmShareComplete(CG_ID, ASSERTION_NAME, spelling)).toBe(true);
    expect(await agent.publisher.hasSwmShareComplete(CG_ID, ASSERTION_NAME, spelling, subGraphName)).toBe(false);
    expect(await resolveKnowledgeAssetWorkspaceHead(input)).toBeFalsy();
  }, 30_000);
});
