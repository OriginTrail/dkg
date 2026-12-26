import { createServer } from 'node:http';
import { Wallet } from 'ethers';
import { handleKnowledgeAssetsRoutes } from '../../src/daemon/routes/knowledge-assets.js';
import { requestAuthentication } from './request-authentication.js';
import { expect, vi } from 'vitest';
import { assertionLifecycleUri } from '@origintrail-official/dkg-core';
import { OxigraphStore, StoreSchedulerBusyError, type Quad } from '@origintrail-official/dkg-storage';
import { createPromotionAgentForTest } from '../../../agent/test/_helpers/promotion-agent.js';
import { makeTestKaNumberAllocator } from '../../../agent/test/_helpers/ka-allocator.js';
import { finalizeRootlessAssertionForTest } from '../../../publisher/test/_helpers/rootless-lifecycle.js';

export const signer = new Wallet(`0x${'11'.repeat(32)}`);

export const CG = 'durable-sync-2963', NAME = 'asset', AUTHOR = signer.address.toLowerCase();

export const lifecycle = assertionLifecycleUri(CG, AUTHOR, NAME);

class FaultStore extends OxigraphStore {
  remaining = 0;
  typed = true;
  override async insert(quads: Quad[]): Promise<void> {
    if (this.remaining && quads.some(q => q.subject === lifecycle && q.predicate.endsWith('/state') && q.object === '"promoted"')) {
      this.remaining--;
      throw this.typed ? new StoreSchedulerBusyError('queue_wait_timeout', 'normal', 'test.lifecycleInsert', { storeOperation: 'insert' })
        : new Error('interrupted after lifecycle deletion');
    }
    return super.insert(quads);
  }
}

export async function setup() {
  const store = new FaultStore();
  const options = { agentAddress: AUTHOR, peerId: '12D3KooWRecovery', kaAllocator: makeTestKaNumberAllocator() };
  const freshAgent = async () => {
    const { agent, publisher } = await createPromotionAgentForTest(store, options);
    // This fixture isolates publisher/queue recovery. Live validation exercises
    // actual inventory and authority; separate tests cover that handoff.
    agent.resolveRfc64CatalogReceiverAuthorityV1 = () => ({ mode: 'legacy', killSwitchActive: false });
    agent.createRfc64CatalogAuthorSignerV1 = () => ({ address: AUTHOR, signMessage: signer.signMessage.bind(signer) });
    agent.configurePromoteQueue({ backoff: () => 0, maxRetries: 1 });
    return { agent, publisher };
  };
  const { agent, publisher } = await freshAgent();
  await publisher.assertionCreate(CG, NAME, AUTHOR);
  await publisher.assertionWrite(CG, NAME, AUTHOR, [{ subject: 'urn:asset', predicate: 'https://schema.org/name', object: '"original"' }]);
  const finalized = await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME, agentAddress: AUTHOR });
  return { store, agent, publisher, freshAgent, finalized };
}

export async function serveShares(agent: Awaited<ReturnType<typeof setup>>['agent']) {
  vi.spyOn(agent, 'listContextGraphs').mockResolvedValue([{ id: CG, uri: `did:dkg:context-graph:${CG}`, name: CG, subscribed: true, synced: true }] as any);
  vi.spyOn(agent, 'contextGraphExists').mockResolvedValue(true);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://127.0.0.1');
    try {
      await handleKnowledgeAssetsRoutes({ req, res, url, path: url.pathname, agent,
        requestAgentAddress: AUTHOR, authentication: requestAuthentication({ kind: 'anonymous' }),
        extractionStatus: new Map(), assertionImportLocks: new Map(), emitMemoryGraphChanged: () => {}, publisherControl: {},
      } as any);
      if (!res.writableEnded) { res.writeHead(404); res.end('{}'); }
    } catch (error) {
      // The cause goes to this test's output; the reply carries a fixed JSON body.
      console.error('share route threw', error);
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'share route threw' }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  const post = () => fetch(`http://127.0.0.1:${address.port}/api/knowledge-assets/${NAME}/swm/share`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contextGraphId: CG }),
  });
  return { post, async close() {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  } };
}

export async function graphContent(store: FaultStore, graph: string) {
  return store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
}

/** The real authority resolver and responsibility registry, refresh-fenced or not responsible. */
export function useInactiveCatalogAuthority(agent: Awaited<ReturnType<typeof setup>>['agent'], authority: 'not-responsible' | 'refresh-fenced') {
  // Drop the fixture's legacy override.
  delete (agent as any).resolveRfc64CatalogReceiverAuthorityV1;
  agent.config = { nodeRole: 'edge', rfc64CatalogExecutionPlan: {
    killSwitchActive: false, responsibilityDefaultMode: 'catalog', selectedAuthority: {}, contextGraphModes: {},
  } } as any;
  if (authority === 'refresh-fenced') {
    // Responsible, but its authority has not been accepted yet (a new graph, a pending roster read
    // or a restart). The receiver-lane start-up work is outside this share path.
    (agent as any).handleRfc64CatalogReceiverSelectionTransitionV1 = vi.fn();
    (agent as any).subscribedContextGraphs = new Map([[CG, { subscribed: true, synced: true }]]);
    agent.commitRfc64CatalogResponsibilityV1(CG, 'edge-subscription');
    expect(agent.readRfc64CatalogResponsibilityV1(CG)).toMatchObject({ responsible: true, active: true, mode: 'catalog' });
  }
  expect(agent.resolveRfc64CatalogReceiverAuthorityV1(CG)).toMatchObject({
    mode: 'catalog', killSwitchActive: false, authoringAllowed: false, reconciliationLane: 'disabled',
  });
}
