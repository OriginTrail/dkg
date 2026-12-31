import { describe, it, expect } from 'vitest';
import { waitForSharedMemorySubscriber } from './_helpers/gossip-readiness.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { DKGAgent as RealDKGAgent } from '../src/index.js';
import { createEVMAdapter, HARDHAT_KEYS } from '../../chain/test/evm-test-context.js';
import { extractFromMarkdown } from '../../cli/src/extraction/markdown-extractor.js';
import { contextGraphAssertionUri } from '@origintrail-official/dkg-core';
import { DKGAgent, agents, ENTITY_BASE, sleep } from './_helpers/memory-layers.js';

describe('WM → SWM gossip → VM (2 nodes)', () => {
  async function pollUntil(
    queryFn: () => Promise<{ bindings: any[] }>,
    predicate: (bindings: any[]) => boolean,
    timeoutMs: number,
  ): Promise<any[]> {
    const deadline = Date.now() + timeoutMs;
    let lastResult: any[] = [];
    while (Date.now() < deadline) {
      const result = await queryFn();
      lastResult = result.bindings;
      if (predicate(lastResult)) return lastResult;
      await sleep(500);
    }
    return lastResult;
  }

  it('keeps legacy root SWM delivery for two omitted-config agents without dataDir', async () => {
    const contextGraphId = 'ephemeral-default-legacy-lane';
    const entity = `${ENTITY_BASE}:ephemeral-default-legacy`;
    const sharedChain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const nodeA = await RealDKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'EphemeralDefaultLegacyA',
      listenPort: 0,
      chainAdapter: sharedChain,
      nodeRole: 'core',
      syncOnConnectEnabled: false,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
      agentProfileHeartbeatMs: 0,
    });
    agents.push(nodeA);
    const nodeB = await RealDKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'EphemeralDefaultLegacyB',
      listenPort: 0,
      chainAdapter: sharedChain,
      nodeRole: 'core',
      syncOnConnectEnabled: false,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
      agentProfileHeartbeatMs: 0,
    });
    agents.push(nodeB);

    for (const node of [nodeA, nodeB]) {
      expect((node as any).config.rfc64CatalogExecutionPlan)
        .toMatchObject({ responsibilityDefaultMode: 'legacy' });
      await node.start();
      expect(node.rfc64PublicCatalogStatsV1()).toBeNull();
    }
    await nodeB.connectTo(nodeA.multiaddrs[0]!);
    await sleep(1_000);

    await nodeA.createContextGraph({
      id: contextGraphId,
      name: 'Ephemeral default legacy lane',
    });
    await nodeA.registerContextGraph(contextGraphId);
    nodeA.subscribeToContextGraph(contextGraphId);
    nodeB.subscribeToContextGraph(contextGraphId);
    await sleep(1_500);
    for (const node of [nodeA, nodeB]) {
      expect(node.resolveRfc64CatalogReceiverAuthorityV1(contextGraphId)).toMatchObject({
        mode: 'legacy',
        legacySyncAllowed: true,
        reconciliationLane: 'legacy',
      });
    }

    await nodeA.assertion.create(contextGraphId, 'ephemeral-root');
    await nodeA.assertion.write(contextGraphId, 'ephemeral-root', [{
      subject: entity,
      predicate: 'http://schema.org/name',
      object: '"Ephemeral root replicated"',
    }]);
    await nodeA.assertion.promote(contextGraphId, 'ephemeral-root');

    const replicated = await pollUntil(
      () => nodeB.query(
        `SELECT ?name WHERE { <${entity}> <http://schema.org/name> ?name }`,
        { contextGraphId, graphSuffix: '_shared_memory' },
      ),
      (bindings) => bindings.length > 0,
      15_000,
    );
    expect(replicated).toEqual([expect.objectContaining({
      name: '"Ephemeral root replicated"',
    })]);
  }, 45_000);

  it('an imported Markdown KA survives WM → SWM gossip → VM on a second node', async () => {
    const CG_ID = 'memory-layers-markdown-e2e';
    const nodeA = await DKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'LayersA',
      listenPort: 0,
      chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
      nodeRole: 'core',
    });
    agents.push(nodeA);

    const nodeB = await DKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'LayersB',
      listenPort: 0,
      chainAdapter: createEVMAdapter(HARDHAT_KEYS.REC1_OP),
      nodeRole: 'core',
    });
    agents.push(nodeB);

    await nodeA.start();
    await nodeB.start();
    const addrA = nodeA.multiaddrs.find(a => a.includes('/tcp/') && !a.includes('/p2p-circuit'))!;
    await nodeB.connectTo(addrA);

    await nodeA.createContextGraph({ id: CG_ID, name: 'Two-Node Memory Layers' });
    await nodeA.registerContextGraph(CG_ID);
    // A receiver cannot subscribe until graph discovery supplies its metadata.
    // Keep this scenario separate from the other cases' chain history and wait
    // for the actual topic subscription before publishing the Markdown KA.
    await expect.poll(() => nodeB.contextGraphExists(CG_ID), { timeout: 10_000 }).toBe(true);
    nodeA.subscribeToContextGraph(CG_ID);
    nodeB.subscribeToContextGraph(CG_ID);
    await waitForSharedMemorySubscriber(nodeA, CG_ID, nodeB);

    // Step 1: use the production Markdown extractor, including the blank-node
    // section hierarchy that originally made imported KAs appear empty on the
    // receiving node. The two daemon-owned linkage rows below are written by
    // the real import-file route alongside this extractor output.
    const assertionName = 'two-node-markdown';
    const assertionUri = contextGraphAssertionUri(
      CG_ID,
      nodeA.defaultAgentAddress ?? nodeA.peerId,
      assertionName,
    );
    const fileUri = `urn:dkg:file:keccak256:${'a'.repeat(64)}`;
    const extracted = extractFromMarkdown({
      markdown: [
        '---',
        'type: Report',
        'title: Construction safety notes',
        'status: approved',
        '---',
        '',
        '# Construction safety notes',
        '',
        'Shared with [[Site Alpha]] and tagged #safety.',
        '',
        '## Equipment',
        '',
        'Inspect lifting equipment.',
        '',
        '### Cranes',
        '',
        'Check every crane before use.',
      ].join('\n'),
      agentDid: `did:dkg:agent:${nodeA.defaultAgentAddress ?? nodeA.peerId}`,
      documentIri: assertionUri,
      sourceFileIri: fileUri,
    });
    expect(extracted.triples.some((quad) => quad.subject.startsWith('_:dkg-md-section-'))).toBe(true);

    await nodeA.assertion.create(CG_ID, assertionName);
    await nodeA.assertion.write(CG_ID, assertionName, [
      ...extracted.triples,
      ...extracted.sourceFileLinkage,
      {
        subject: extracted.subjectIri,
        predicate: 'http://dkg.io/ontology/sourceContentType',
        object: '"text/markdown"',
      },
      {
        subject: extracted.subjectIri,
        predicate: 'http://dkg.io/ontology/markdownForm',
        object: fileUri,
      },
    ]);

    // Step 2: A promotes to SWM (gossips to B)
    await nodeA.assertion.promote(CG_ID, assertionName);

    const receiverMarkdownQuery = `SELECT ?title ?contentType ?section ?sectionName WHERE {
      <${assertionUri}> <http://schema.org/name> ?title ;
        <http://dkg.io/ontology/sourceContentType> ?contentType ;
        <http://dkg.io/ontology/hasSection> ?section .
      ?section <http://schema.org/name> ?sectionName .
    }`;

    // Step 3: B receives the document and its canonicalized section entity via gossip.
    const bSwm = await pollUntil(
      () => nodeB.query(
        receiverMarkdownQuery,
        { contextGraphId: CG_ID, graphSuffix: '_shared_memory' },
      ),
      (b) => b.length > 0,
      15_000,
    );
    expect(bSwm.length).toBe(1);
    expect(bSwm[0]).toMatchObject({
      title: '"Construction safety notes"',
      contentType: '"text/markdown"',
      sectionName: '"Equipment"',
    });
    expect(bSwm[0]?.['section']).toMatch(/^urn:dkg:ka-skolem:c14n\d+$/);

    // Step 4: A publishes the shared assertion → chain (graph-scoped; a
    // 10.0.19 receiver refuses legacy, not graph-scoped, ACK requests)
    const pubResult = await nodeA.publishFromFinalizedAssertion(CG_ID, assertionName);
    expect(pubResult.status).toBe('confirmed');

    // Step 5: B receives finalization and exposes the same document/entity
    // relationship from VM, proving publication does not lose Markdown content.
    const bData = await pollUntil(
      () => nodeB.query(receiverMarkdownQuery, CG_ID),
      (b) => b.length > 0,
      20_000,
    );
    expect(bData.length).toBe(1);
    expect(bData[0]).toEqual(bSwm[0]);
  }, 60_000);
});
