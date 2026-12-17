// SPDX-License-Identifier: Apache-2.0
import { assertionLifecycleUri, contextGraphMetaUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri, MemoryLayer } from '@origintrail-official/dkg-core';
import { expect, it, vi } from 'vitest';
// Avoid loading a second copy of the agent via the daemon readiness timer.
vi.mock('../src/daemon/context-graph-readiness-repeat.js', () => ({ CONTEXT_GRAPH_READINESS_REPEAT_DELAYS_MS: [] }));
import { createAgent } from '../../agent/test/_helpers/memory-layers.js';
import { publishOfferAsset } from '../src/daemon/marketplace-context-graph.js';
import { serviceOfferQuads, serviceIdOf } from '@origintrail-official/dkg-marketplace';

it('reopens the same named marketplace asset after successive confirmed updates', async () => {
  const agent = await createAgent('RenewOffers');
  const cg = 'offers-renewal';
  await agent.createContextGraph({ id: cg, name: 'Offer renewal' });
  await agent.registerContextGraph(cg);
  const model = 'urn:test:renew';
  const serviceId = serviceIdOf(model);
  const name = `offer-${serviceId}`;
  const ids = new Set<bigint>();
  let previous: ReturnType<typeof serviceOfferQuads> | undefined;
  for (let index = 0; index < 4; index++) {
    const quads = serviceOfferQuads({
      seller: 1n, serviceId, serviceClass: 1, unit: 'token', model, provenance: 'upstream-claimed',
      capacity: null, peerId: 'seller-peer', pricePerUnit: 10n + BigInt(Math.min(index, 2)), priceEpoch: 1,
      validUntilEpoch: index === 3 ? 30 : 15, withdrawn: false, signedAt: index + 1,
      signature: '0x' + (15 + index).toString(16).padStart(2, '0').repeat(65),
    });
    if (index >= 2) {
      const history = await agent.assertion.history(cg, name);
      expect(history?.vmCurrentAssertion).toBeTruthy();
      expect(history?.state).toBe('published');
      if (index === 3) {
        // Advance the local lifecycle without changing the confirmed VM pointer or seal.
        const marker = {
          subject: assertionLifecycleUri(cg, history!.agentAddress, name), graph: contextGraphMetaUri(cg),
          predicate: 'http://dkg.io/ontology/state', object: '"published"',
        };
        await agent.store.delete([marker]);
        await agent.store.insert([{ ...marker, object: '"finalized"' }]);
        expect((await agent.assertion.history(cg, name))?.state).toBe('finalized');
      }
      const scope = createGraphKnowledgeAssetScope(history!.reservedUal!, index);
      const vm = knowledgeAssetLayerGraphUri(cg, MemoryLayer.VerifiableMemory, scope);
      // Simulate a local projection that has drifted since the last receipt.
      await agent.store.dropGraph(vm);
      await agent.store.insert(previous!.map(q => ({ ...q, graph: vm,
        object: q.predicate.endsWith('#pricePerUnit') ? '"998"' : q.object })));
      await expect(agent.assertion.pullFrom(cg, name, 'vm', { onConflict: 'replace' }))
        .rejects.toThrow('Merkle mismatch');
      await expect(publishOfferAsset(agent, cg, name, quads, quads)).rejects.toThrow('Merkle mismatch');
    }
    const result = await publishOfferAsset(agent, cg, name, quads, previous);
    ids.add(result.kaId);
    previous = quads;
  }
  expect(ids.size).toBe(1);
  // The last step renews the term without changing price. Verify the real VM
  // projection now opens normally and the earlier price is gone.
  await agent.assertion.pullFrom(cg, name, 'vm', { onConflict: 'replace' });
  const current = await agent.assertion.query(cg, name);
  const terms = (quads: typeof current) => quads.map(({ subject, predicate, object }) =>
    JSON.stringify([subject, predicate, object])).sort();
  expect(terms(current)).toEqual(terms(previous!));
}, 120_000);
