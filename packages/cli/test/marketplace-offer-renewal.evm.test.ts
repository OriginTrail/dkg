// SPDX-License-Identifier: Apache-2.0
import { isSwmMerkleExcludedQuad, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri, MemoryLayer } from '@origintrail-official/dkg-core';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OXIGRAPH_VERSION } from '../src/daemon/oxigraph-binary.js';
import { startManagedOxigraph } from '../src/daemon/oxigraph-managed.js';
import { freePort } from './fixtures/oxigraph-server-real-fixture.js';
import { createTripleStore, PrivateContentStore, GraphManager } from '@origintrail-official/dkg-storage';
import { expect, it, vi } from 'vitest';
// Avoid loading a second copy of the agent via the daemon readiness timer.
vi.mock('../src/daemon/context-graph-readiness-repeat.js', () => ({ CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS: [] }));
import { createAgent } from '../../agent/test/_helpers/memory-layers.js';
import { offerAssetsIn, publishOfferAsset } from '../src/daemon/marketplace-context-graph.js';
import { serviceOfferQuads, serviceIdOf } from '@origintrail-official/dkg-marketplace';

// Same checksum-pinned native fixture as okf-subgraph-roundtrip. The normal
// run covers embedded storage. Set DKG_TEST_OXIGRAPH_BINARY for managed HTTP.
it('reopens the same named marketplace asset after successive confirmed updates', async ({ onTestFinished }) => {
  let managed: Awaited<ReturnType<typeof startManagedOxigraph>>;
  const binary = process.env.DKG_TEST_OXIGRAPH_BINARY;
  if (binary) {
    const root = await mkdtemp(join(tmpdir(), 'dkg-offer-native-'));
    onTestFinished(async () => {
      await managed?.handle.stop();
      await rm(root, { recursive: true, force: true });
    });
    const cacheDir = join(root, 'native-cache');
    await mkdir(cacheDir);
    await copyFile(binary, join(cacheDir, `oxigraph-v${OXIGRAPH_VERSION}${process.platform === 'win32' ? '.exe' : ''}`));
    managed = await startManagedOxigraph({
      config: { store: { backend: 'oxigraph-server', options: {
        port: await freePort(), cacheDir, location: join(root, 'native-data'),
      } } }, dataDir: root, log: () => {},
    });
    if (!managed) throw new Error('native managed store did not start');
  }
  const agent = await createAgent('RenewOffers', managed ? { store: await createTripleStore(managed.storeConfig) } : {});
  const cg = 'offers-renewal';
  await agent.createContextGraph({ id: cg, name: 'Offer renewal' });
  await agent.registerContextGraph(cg);
  const model = 'urn:test:renew';
  const serviceId = serviceIdOf(model);
  const name = `offer-${serviceId}`;
  const archive = () => agent.store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } FILTER(CONTAINS(STR(?s), "_recovery_seal")) } ORDER BY ?g ?s ?p ?o');
  const ids = new Set<bigint>();
  let previous: ReturnType<typeof serviceOfferQuads> | undefined;
  for (let index = 0; index < 4; index++) {
    const quads = serviceOfferQuads({
      seller: 1n, serviceId, serviceClass: 1, unit: 'token', model, provenance: 'upstream-claimed',
      capacity: null, peerId: 'seller-peer', pricePerUnit: 10n + BigInt(Math.min(index, 2)), priceEpoch: 1,
      validUntilEpoch: index === 3 ? 30 : 15, withdrawn: false, signedAt: index + 1,
      signature: '0x' + (15 + index).toString(16).padStart(2, '0').repeat(65),
    });
    let reservation: string | undefined;
    if (index === 0) {
      vi.spyOn(agent as any, 'resolveWorkspaceGossipSigningAgent').mockRejectedValueOnce(new Error('signer unavailable'));
      await expect(publishOfferAsset(agent, cg, name, quads)).rejects.toThrow('signer unavailable');
      const sealed = await agent.assertion.history(cg, name);
      expect(sealed?.wmCurrentAssertion).toBeTruthy();
      reservation = sealed?.reservedUal;
      expect(reservation).toBeTruthy();
    }
    if (index >= 2) {
      const history = await agent.assertion.history(cg, name);
      expect(history?.vmCurrentAssertion).toBeTruthy();
      expect(history?.state).toBe('published');
      if (index === 3) {
        // Finalize a real unpublished successor. The archived VM seal is
        // still the only valid proof for the previous signed offer.
        await agent.assertion.pullFrom(cg, name, 'vm', { onConflict: 'replace' });
        await agent.assertion.write(cg, name, [
          { subject: 'urn:local:revision', predicate: 'urn:note', object: '"not published"' },
        ]);
        await agent.assertion.finalize(cg, name);
        const pending = await agent.assertion.history(cg, name);
        expect(pending?.wmCurrentAssertion).toBeTruthy();
        expect(pending?.vmCurrentAssertion).toBe(history!.vmCurrentAssertion);
        expect(pending?.wmCurrentAssertion).not.toBe(pending?.vmCurrentAssertion);
      }
      const scope = createGraphKnowledgeAssetScope(history!.reservedUal!, index);
      const vm = knowledgeAssetLayerGraphUri(cg, MemoryLayer.VerifiableMemory, scope);
      if (index === 3) {
        const privateStore = new PrivateContentStore(agent.store, new GraphManager(agent.store));
        const before = await archive();
        const draft = await agent.assertion.query(cg, name);
        await privateStore.replaceKnowledgeAssetPrivateTriples(cg, scope, [{
          subject: 'urn:private', predicate: 'urn:secret', object: '"unexpected"', graph: '',
        }]);
        await expect(publishOfferAsset(agent, cg, name, quads, previous)).rejects.toThrow('public-only');
        expect(await archive()).toEqual(before);
        expect(await agent.assertion.query(cg, name)).toEqual(draft);
        await privateStore.replaceKnowledgeAssetPrivateTriples(cg, scope, []);
      }
      // Simulate a local projection that has drifted since the last receipt.
      await agent.store.dropGraph(vm);
      if (index === 2) {
        await agent.store.insert(previous!.map(q => ({ ...q, graph: vm,
          object: q.predicate.endsWith('#pricePerUnit') ? '"998"' : q.object })));
      }
      const before = await agent.assertion.query(cg, name);
      await expect(publishOfferAsset(agent, cg, name, quads)).rejects.toThrow(
        index === 2 ? 'Merkle mismatch' : 'No exact VM content',
      );
      await expect(publishOfferAsset(agent, cg, name, quads, quads)).rejects.toThrow('Merkle mismatch');
      expect(await agent.assertion.query(cg, name)).toEqual(before);
    }
    // Healthy VM must win over an outdated seller cache.
    const result = await publishOfferAsset(agent, cg, name, quads, index === 1 ? quads : previous);
    if (index > 0) expect(ids.has(result.kaId)).toBe(true);
    const saved = await agent.assertion.history(cg, name);
    expect(saved?.state).toBe('published');
    const scope = createGraphKnowledgeAssetScope(saved!.reservedUal!, index + 1);
    const vm = knowledgeAssetLayerGraphUri(cg, MemoryLayer.VerifiableMemory, scope);
    const projection = await agent.store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${vm}> { ?s ?p ?o } }`);
    if (projection.type !== 'quads') throw new Error('Expected a VM projection');
    const payload = projection.quads.filter(row => !isSwmMerkleExcludedQuad(row));
    expect(payload).toHaveLength(quads.length);
    expect(payload).toEqual(expect.arrayContaining(
      quads.map(({ subject, predicate, object }) => expect.objectContaining({ subject, predicate, object })),
    ));
    if (reservation) expect((await agent.assertion.history(cg, name))?.reservedUal).toBe(reservation);
    ids.add(result.kaId);
    previous = quads;
  }
  expect(ids.size).toBe(1);
  // The sealed but unpublished successor of version 3 did not consume 4.
  // The last step renews the term without changing price. Verify the real VM
  // projection now opens normally and the earlier price is gone.
  const opened = await agent.assertion.pullFrom(cg, name, 'vm', { onConflict: 'replace' });
  expect(opened.assertionVersion).toBe('4');
  expect(await agent.chain.getMerkleRootCount!([...ids][0])).toBe(4n);
  const current = await agent.assertion.query(cg, name);
  const terms = (quads: typeof current) => quads.map(({ subject, predicate, object }) =>
    JSON.stringify([subject, predicate, object])).sort();
  expect(terms(current)).toEqual(terms(previous!));

  // A chain publish did not run after promoting the next offer. Interrupt
  // the retry again after staging from SWM, before it can promote.
  const update = previous!.map(q => q.predicate.endsWith('#pricePerUnit') ? { ...q, object: '"20"' } : q);
  await agent.assertion.replacePublicDraft(cg, name, update, previous);
  const priorPointer = (await agent.assertion.history(cg, name))?.swmCurrentAssertion;
  const originalStamp = agent._stampPointerIfDivergedFromVm.bind(agent);
  const stamp = vi.spyOn(agent, '_stampPointerIfDivergedFromVm');
  stamp.mockImplementation(async (...args) => {
    if (args[1].endsWith('swmCurrentAssertion')) throw new Error('SWM pointer write failed');
    return originalStamp(...args);
  });
  await expect(agent.assertion.promote(cg, name)).rejects.toThrow(/post-commit step failed/);
  expect(stamp.mock.calls.some(args => args[1].endsWith('swmCurrentAssertion'))).toBe(true);
  stamp.mockRestore();
  expect((await agent.assertion.history(cg, name))?.state).toBe('promoted');
  expect((await agent.assertion.history(cg, name))?.swmCurrentAssertion).toBe(priorPointer);
  await agent.assertion.replacePublicDraft(cg, name, update, previous);
  expect((await agent.assertion.history(cg, name))?.state).toBe('created');
  const renewed = update.map(q => q.predicate.endsWith('#pricePerUnit') ? { ...q, object: '"21"' } : q);
  const signer = vi.spyOn(agent as any, 'resolveWorkspaceGossipSigningAgent');
  signer.mockRejectedValueOnce(new Error('signer interrupted'));
  await expect(publishOfferAsset(agent, cg, name, renewed, previous)).rejects.toThrow('signer interrupted');
  const retry = await publishOfferAsset(agent, cg, name, renewed, previous);
  expect(ids.has(retry.kaId)).toBe(true);
  await agent.assertion.pullFrom(cg, name, 'vm', { onConflict: 'replace' });
  expect(terms(await agent.assertion.query(cg, name))).toEqual(terms(renewed));
  await agent.assertion.replacePublicDraft(cg, name, update, renewed);
  await agent.assertion.promote(cg, name);
  // Reopening an unpublished update must retain the confirmed VM proof.
  await agent.assertion.pullFrom(cg, name, 'swm', { onConflict: 'replace' });
  expect(terms(await agent.assertion.query(cg, name))).toEqual(terms(update));
  await agent.assertion.pullFrom(cg, name, 'vm', { onConflict: 'replace' });
  expect(terms(await agent.assertion.query(cg, name))).toEqual(terms(renewed));
  await agent.assertion.pullFrom(cg, name, 'swm', { onConflict: 'replace' });
  expect(terms(await agent.assertion.query(cg, name))).toEqual(terms(update));
  const before = await archive();
  const fail = vi.spyOn(agent.store, 'update').mockRejectedValueOnce(new Error('rejected transaction'));
  await expect(agent.assertion.replacePublicDraft(cg, name, renewed, renewed)).rejects.toThrow('rejected transaction');
  fail.mockRestore();
  expect(await archive()).toEqual(before);
  await agent.assertion.pullFrom(cg, name, 'vm', { onConflict: 'replace' });
  expect(terms(await agent.assertion.query(cg, name))).toEqual(terms(renewed));
  // Pull VM directly over an unpublished promotion, with no matching
  // shared archive for that promotion. Its pointer must not select WM's source.
  const pending = update.map(q => q.predicate.endsWith('#pricePerUnit') ? { ...q, object: '"22"' } : q);
  await agent.assertion.replacePublicDraft(cg, name, pending, renewed);
  await agent.assertion.promote(cg, name);
  await agent.assertion.pullFrom(cg, name, 'vm', { onConflict: 'replace' });
  expect(terms(await agent.assertion.query(cg, name))).toEqual(terms(renewed));
  await agent.assertion.replacePublicDraft(cg, name, update, renewed);
  await agent.assertion.replacePublicDraft(cg, name, update, renewed);
  expect(terms(await agent.assertion.query(cg, name))).toEqual(terms(update));
}, 120_000);

it.each(['signer', 'pre-intent', 'retired-swm'])('recovers the latest seller signature after a %s failure', async failure => {
  const { Seller } = await import('@origintrail-official/dkg-marketplace');
  const { MockChainAdapter, marketplaceChainOf } = await import('@origintrail-official/dkg-chain');
  const { Wallet } = await import('ethers');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const agent = await createAgent('FirstListing');
  const cg = 'new-listing';
  await agent.createContextGraph({ id: cg, name: 'First listing' });
  await agent.registerContextGraph(cg);
  const model = 'urn:test:scheduled';
  const serviceId = serviceIdOf(model);
  const name = `offer-${serviceId}`;
  const wallet = Wallet.createRandom();
  const mock = new MockChainAdapter('mock:31337', wallet.address);
  mock.setMockACKSigner(wallet);
  await mock.ensureProfile();
  const chain = marketplaceChainOf(mock)!;
  const times = await chain.getEpochTimes();
  let now = times.now;
  vi.spyOn(chain, 'getEpochTimes').mockImplementation(async () => ({ ...times, now }));
  const dir = await mkdtemp(join(tmpdir(), 'offer-retry-'));
  try {
    const assets = offerAssetsIn(agent, cg, () => true);
    const attempts = vi.spyOn(assets, 'publish');
    const connector = { kind: 'openai' as const, complete: async () => ({ content: 'answer', promptTokens: 1, completionTokens: 1 }) };
    const seller = new Seller({ chain, dir, signer: wallet.address, peerId: 'seller-peer',
      services: [{ model, serviceId, pricePerUnit: 10n, capacity: 4, provenance: 'upstream-claimed', connector }],
      stopServingSeconds: 180, tickSeconds: 30, offers: assets });
    await seller.load();
    if (failure === 'signer') {
      vi.spyOn(agent as any, 'resolveWorkspaceGossipSigningAgent').mockRejectedValueOnce(new Error('signer unavailable'));
    } else {
      vi.spyOn(agent, 'publishFromFinalizedAssertion').mockRejectedValueOnce(new Error('chain unavailable'));
    }
    await seller.tick();
    await seller.offers!.run();
    const first = await agent.assertion.history(cg, name);
    expect(first?.reservedUal).toBeTruthy();
    if (failure === 'signer') expect(first?.wmCurrentAssertion).toBeTruthy();
    else {
      expect(first?.state).toBe('promoted');
      now += 60;
      const encoding = vi.spyOn(agent.publisher as any, 'encodeWorkspaceGossipPayload')
        .mockRejectedValueOnce(new Error('transient encode failure'));
      await seller.offers!.run();
      expect(encoding).toHaveBeenCalledOnce();
      expect((await agent.assertion.history(cg, name))?.state).toBe('created');
      if (failure === 'retired-swm') {
        const swm = knowledgeAssetLayerGraphUri(cg, MemoryLayer.SharedWorkingMemory,
          createGraphKnowledgeAssetScope(first!.reservedUal!, 1));
        await agent.store.dropGraph(swm);
      }
    }
    now += 60;
    await seller.offers!.run();
    expect(attempts).toHaveBeenCalledTimes(failure === 'signer' ? 2 : 3);
    const signed = attempts.mock.calls.map(([, rows]) => {
      const field = (name: string) => JSON.parse(rows.find(q => q.predicate.endsWith('#' + name))!.object);
      return { time: Number(field('signedAt')), signature: field('signature') };
    });
    for (let i = 1; i < signed.length; i++) {
      expect(signed[i].time).toBeGreaterThan(signed[i - 1].time);
      expect(signed[i].signature).not.toBe(signed[i - 1].signature);
    }
    expect(signed.at(-1)!.time).toBe(now);
    expect(await agent.assertion.history(cg, name)).toMatchObject({ reservedUal: first!.reservedUal, state: 'published' });
    await agent.assertion.pullFrom(cg, name, 'vm', { onConflict: 'replace' });
    const terms = (quads: readonly { subject: string; predicate: string; object: string }[]) =>
      quads.map(({ subject, predicate, object }) => JSON.stringify([subject, predicate, object])).sort();
    expect(terms(await agent.assertion.query(cg, name))).toEqual(terms(attempts.mock.calls.at(-1)![1]));
  } finally { await rm(dir, { recursive: true, force: true }); }
}, 120_000);

it.each(['wallet', 'peer'])('recovers a claimed promotion and confirms overlapping offers in order on the same KA (%s)', async owner => {
  const agent = await createAgent('OverlapOffers-' + owner);
  const cg = 'offers-overlap-' + owner;
  await agent.createContextGraph({ id: cg, name: cg });
  await agent.registerContextGraph(cg);
  if (owner === 'peer') Reflect.set(agent, 'defaultAgentAddress', undefined);
  const model = 'urn:test:overlap';
  const serviceId = serviceIdOf(model);
  const name = `offer-${serviceId}`;
  const offer = (price: number) => serviceOfferQuads({
    seller: 1n, serviceId, serviceClass: 1, unit: 'token', model, provenance: 'upstream-claimed',
    capacity: null, peerId: 'seller-peer', pricePerUnit: BigInt(price), priceEpoch: 1,
    validUntilEpoch: 15, withdrawn: false, signedAt: price, signature: '0x' + price.toString(16).repeat(65),
  });
  const insert = agent.store.insert.bind(agent.store);
  let claimed = false;
  const fail = vi.spyOn(agent.store, 'insert').mockImplementation(async (...args) => {
    const result = await insert(...args);
    if (!claimed && args[0].some(q => q.predicate.endsWith('/promoteOperationIntent'))) {
      claimed = true;
      throw new Error('interrupted after claim');
    }
    return result;
  });
  try { await expect(publishOfferAsset(agent, cg, name, offer(20))).rejects.toThrow(); }
  finally { fail.mockRestore(); }
  expect(claimed).toBe(true);
  const reserved = (await agent.assertion.history(cg, name))!.reservedUal!;
  expect(reserved).toBeTruthy();
  if (owner === 'peer') {
    const address = await agent.publisher.publisherFallbackAuthorAddress();
    expect(reserved.toLowerCase()).toContain(address.toLowerCase());
    expect((await agent.assertion.history(cg, name, { agentAddress: agent.peerId }))?.reservedUal).toBe(reserved);
  }
  await expect(agent.assertion.replacePublicDraft(cg, name, offer(21))).rejects.toMatchObject({ code: 'KA_PROMOTE_RECOVERY_REQUIRED' });
  const submit = agent.publishFromFinalizedAssertion.bind(agent);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const committed: number[] = [];
  const publish = vi.spyOn(agent, 'publishFromFinalizedAssertion').mockImplementation(async (...args) => {
    if (!committed.length) await gate;
    const result = await submit(...args);
    const graph = knowledgeAssetLayerGraphUri(cg, MemoryLayer.VerifiableMemory,
      createGraphKnowledgeAssetScope(reserved, committed.length + 1));
    const read = await agent.store.query(`SELECT ?v WHERE { GRAPH <${graph}> {
      ?s ?p ?v FILTER(STRENDS(STR(?p), "#pricePerUnit")) } }`);
    if (read.type !== 'bindings' || read.bindings.length !== 1) throw new Error('missing confirmed price');
    committed.push(Number(JSON.parse(read.bindings[0]!.v)));
    return result;
  });
  const stage = agent.publisher.assertionReplacePublicDraft.bind(agent.publisher);
  let append: Promise<unknown> | undefined;
  const finished: string[] = [];
  const replace = vi.spyOn(agent.publisher, 'assertionReplacePublicDraft').mockImplementation(async (...args) => {
    const result = await stage(...args);
    if (!append) {
      const price = offer(99).find(row => row.predicate.endsWith('#pricePerUnit'))!;
      // The replacement's short lifecycle lock is released. Queue an append
      // before promotion has a chance to read or finalize this draft.
      append = Promise.allSettled([
        agent.assertion.discard(cg, name, result).finally(() => finished.push('discard')),
        agent.assertion.write(cg, name, [price], result).finally(() => finished.push('public')),
        agent.publisher.assertionWritePrivate(cg, name, result.agentAddress, [price]).finally(() => finished.push('private')),
        agent.assertion.pullFrom(cg, name, 'swm', { ...result, onConflict: 'replace' }).finally(() => finished.push('pull')),
        stage(cg, name, result.agentAddress, offer(22), offer(21)).finally(() => finished.push('replace')),
      ]);
      await new Promise(resolve => setImmediate(resolve));
    }
    return result;
  });
  try {
    const first = publishOfferAsset(agent, cg, name, offer(21));
    await vi.waitFor(() => expect(publish).toHaveBeenCalledTimes(1), { timeout: 10000 });
    expect(append).toBeDefined();
    // The daemon can submit this same promoted share directly while the
    // seller is paused. It must not consume the seller's confirmation.
    const selected = publish.mock.calls[0]![2]!;
    await expect(submit(cg, name, { agentAddress: selected.agentAddress }))
      .rejects.toMatchObject({ code: 'ASSERTION_PUBLICATION_IN_PROGRESS' });
    expect(finished).toEqual([]);
    const staged = replace.mock.calls.length;
    const replacement = agent.assertion.replacePublicDraft(cg, name, offer(22), offer(21));
    const later = offerAssetsIn(agent, cg, () => true).publish(name, offer(22), offer(21));
    const direct = agent.assertion.replaceAndPromotePublicDraft(cg, name, offer(23), offer(22));
    await new Promise(resolve => setImmediate(resolve));
    expect(staged).toBeGreaterThan(0);
    expect(replace).toHaveBeenCalledTimes(staged);
    release();
    const [one, two] = await Promise.all([first, later, replacement, direct]);
    expect(replace).toHaveBeenCalledTimes(staged + 3);
    expect(two.kaId).toBe(one.kaId);
    expect(committed).toEqual([21, 22]);
    // Confirmation has consumed the writable lifecycle before either append runs.
    const rejected = { status: 'rejected', reason: { code: 'KA_WM_LIFECYCLE_REQUIRED' } };
    await expect(append).resolves.toMatchObject([expect.anything(), rejected, rejected, expect.anything(), { status: 'fulfilled' }]);
    expect(finished).toEqual(['discard', 'public', 'private', 'pull', 'replace']);
    expect((await agent.assertion.history(cg, name))?.reservedUal).toBe(reserved);
  } finally { release(); publish.mockRestore(); replace.mockRestore(); }
}, 60_000);
