import { describe, it, expect, vi } from 'vitest';
import { ethers } from 'ethers';
import {
  assertionLifecycleUri,
  contextGraphMetaUri,
  contextGraphLayerUri,
  MemoryLayer,
} from '@origintrail-official/dkg-core';
import { createAgent, CG_ID, ENTITY_BASE, expectSharedNames, sleep } from './_helpers/memory-layers.js';

describe('Memory layer isolation (single agent)', () => {
  it('resolveByKaId recovers a non-default lifecycle author from the KA record', async () => {
    const agent = await createAgent('ForeignAuthorResolverBot');
    const metaGraph = contextGraphMetaUri(CG_ID);
    const DKG = 'http://dkg.io/ontology/';
    const XSD_INT = 'http://www.w3.org/2001/XMLSchema#integer';
    const foreignAuthor = ethers.getAddress('0x00000000000000000000000000000000000000aa');
    const defaultAuthor = agent.defaultAgentAddress ?? agent.peerId;
    const name = 'foreign-author-ka';
    const decoyName = 'default-author-decoy';
    const kaNumber = 987654n;
    const packedKaId = (BigInt(foreignAuthor) << 96n) | kaNumber;
    const lifecycleUri = assertionLifecycleUri(CG_ID, foreignAuthor, name);
    const decoyLifecycleUri = assertionLifecycleUri(CG_ID, defaultAuthor, decoyName);
    const vmGraph = contextGraphLayerUri(CG_ID, MemoryLayer.VerifiableMemory, foreignAuthor.toLowerCase(), kaNumber);

    await (agent as any).store.insert([
      { subject: decoyLifecycleUri, predicate: `${DKG}kaId`, object: `"${kaNumber}"^^<${XSD_INT}>`, graph: metaGraph },
      { subject: decoyLifecycleUri, predicate: `${DKG}assertionName`, object: `"${decoyName}"`, graph: metaGraph },
      { subject: decoyLifecycleUri, predicate: `${DKG}state`, object: '"published"', graph: metaGraph },
      { subject: decoyLifecycleUri, predicate: `${DKG}memoryLayer`, object: `"${MemoryLayer.VerifiableMemory}"`, graph: metaGraph },
      { subject: lifecycleUri, predicate: `${DKG}kaId`, object: `"${kaNumber}"^^<${XSD_INT}>`, graph: metaGraph },
      { subject: lifecycleUri, predicate: `${DKG}assertionName`, object: `"${name}"`, graph: metaGraph },
      { subject: lifecycleUri, predicate: `${DKG}state`, object: '"published"', graph: metaGraph },
      { subject: lifecycleUri, predicate: `${DKG}memoryLayer`, object: `"${MemoryLayer.VerifiableMemory}"`, graph: metaGraph },
      { subject: lifecycleUri, predicate: `${DKG}assertionGraph`, object: vmGraph, graph: metaGraph },
      { subject: lifecycleUri, predicate: 'http://www.w3.org/ns/prov#wasAttributedTo', object: `did:dkg:agent:${foreignAuthor.toLowerCase()}`, graph: metaGraph },
    ]);

    const desc = await (agent as any).assertion.resolveByKaId(CG_ID, packedKaId);

    expect(desc).toBeTruthy();
    expect(desc.agentAddress).toBe(foreignAuthor);
    expect(desc.agentAddress.toLowerCase()).not.toBe(defaultAuthor.toLowerCase());
    expect(desc.name).toBe(name);
    expect(desc.memoryLayer).toBe(MemoryLayer.VerifiableMemory);
  });

  it('WM data is not visible in SWM or default data graph', async () => {
    const agent = await createAgent('IsolationBot');
    await agent.createContextGraph({ id: CG_ID, name: 'Memory Layers E2E' });

    // Write to working memory
    await agent.assertion.create(CG_ID, 'wm-only');
    await agent.assertion.write(CG_ID, 'wm-only', [
      { subject: `${ENTITY_BASE}:wm`, predicate: 'http://schema.org/name', object: '"WM Only"' },
    ]);

    // Visible in WM
    const wmQuads = await agent.assertion.query(CG_ID, 'wm-only');
    expect(wmQuads.length).toBe(1);

    // Not in SWM
    const swm = await agent.query(
      `SELECT ?name WHERE { <${ENTITY_BASE}:wm> <http://schema.org/name> ?name }`,
      { contextGraphId: CG_ID, graphSuffix: '_shared_memory' },
    );
    expect(swm.bindings.length).toBe(0);

    // Not in default data graph
    const data = await agent.query(
      `SELECT ?name WHERE { <${ENTITY_BASE}:wm> <http://schema.org/name> ?name }`,
      CG_ID,
    );
    expect(data.bindings.length).toBe(0);
  }, 15_000);

  it('SWM data is not visible in default data graph', async () => {
    const agent = await createAgent('SWMIsolationBot');
    await agent.createContextGraph({ id: CG_ID, name: 'Memory Layers E2E' });

    await agent.share(CG_ID, [
      { subject: `${ENTITY_BASE}:swm`, predicate: 'http://schema.org/name', object: '"SWM Only"', graph: '' },
    ], { localOnly: true });

    // Visible in SWM
    const swm = await agent.query(
      `SELECT ?name WHERE { <${ENTITY_BASE}:swm> <http://schema.org/name> ?name }`,
      { contextGraphId: CG_ID, graphSuffix: '_shared_memory' },
    );
    expect(swm.bindings.length).toBe(1);

    // Not in default data graph
    const data = await agent.query(
      `SELECT ?name WHERE { <${ENTITY_BASE}:swm> <http://schema.org/name> ?name }`,
      CG_ID,
    );
    expect(data.bindings.length).toBe(0);
  }, 15_000);

  it('returns a named WM to SWM promote before the RFC-64 inventory shadow settles', async () => {
    const contextGraphId = 'shadow-promote-nonblocking';
    const name = 'shadow-nonblocking';
    const agent = await createAgent('ShadowPromoteNonblockingBot');
    await agent.createContextGraph({
      id: contextGraphId,
      name: 'Shadow Promote Nonblocking',
    });
    await agent.registerContextGraph(contextGraphId);
    await agent.assertion.create(contextGraphId, name);
    await agent.assertion.write(contextGraphId, name, [{
      subject: `${ENTITY_BASE}:shadow`,
      predicate: 'http://schema.org/name',
      object: '"Shadow remains observational"',
    }]);
    let releaseShadow!: () => void;
    const deferredShadow = new Promise<void>((resolve) => { releaseShadow = resolve; });
    const shadow = vi
      .spyOn(agent, 'recordRfc64SwmAuthorInventoryShadowV1')
      .mockImplementation(async () => {
        await deferredShadow;
        return {
          status: 'dormant',
          action: 'upsert',
          attempts: 0,
          headObjectDigest: null,
          error: null,
        };
      });

    const result = await Promise.race([
      agent.assertion.promote(contextGraphId, name),
      sleep(2_000).then(() => { throw new Error('promote waited for shadow observer'); }),
    ]);

    expect(result.sealed).toBe(true);
    expect(result.publishReady).toBe(true);
    expect(result.shareOperationId).toEqual(expect.any(String));
    expect(shadow).toHaveBeenCalledWith(expect.objectContaining({
      contextGraphId,
      assertionCoordinate: name,
      shareOperationId: result.shareOperationId,
    }));
    expect(agent.inFlightRfc64SwmInventoryObserverCountV1()).toBe(1);
    releaseShadow();
    await agent.awaitInFlightRfc64SwmInventoryObserversV1();
    expect(agent.inFlightRfc64SwmInventoryObserverCountV1()).toBe(0);
    const swm = await agent.query(
      `SELECT ?name WHERE { <${ENTITY_BASE}:shadow> <http://schema.org/name> ?name }`,
      { contextGraphId, graphSuffix: '_shared_memory' },
    );
    expect(swm.bindings).toHaveLength(1);
    shadow.mockRestore();
  }, 30_000);

  it('published data is in data graph but not SWM', async () => {
    const agent = await createAgent('PublishedBot');
    await agent.createContextGraph({ id: CG_ID, name: 'Memory Layers E2E' });

    const quads = [
      { subject: `${ENTITY_BASE}:pub`, predicate: 'http://schema.org/name', object: '"Published"', graph: '' },
    ];
    await agent.publish(CG_ID, quads);
    // Something that is only shared, so that the read of shared memory below has something to find.
    await agent.share(CG_ID, [
      { subject: `${ENTITY_BASE}:only-shared`, predicate: 'http://schema.org/name', object: '"Only shared"', graph: '' },
    ], { localOnly: true });

    // Visible in data graph
    const data = await agent.query(
      `SELECT ?name WHERE { <${ENTITY_BASE}:pub> <http://schema.org/name> ?name }`,
      CG_ID,
    );
    expect(data.bindings.length).toBe(1);

    // Not in SWM
    await expectSharedNames(agent, `${ENTITY_BASE}:only-shared`, 1);
    await expectSharedNames(agent, `${ENTITY_BASE}:pub`, 0);
  }, 15_000);
});
