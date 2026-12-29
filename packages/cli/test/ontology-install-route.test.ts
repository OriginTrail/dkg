// SPDX-License-Identifier: Apache-2.0

/**
 * What the dashboard does after "create a context graph": it installs the chosen starter ontology. The real installer
 * runs here against the real routes and a real agent with an in-memory store. Its test in node-ui answers every call
 * itself, so it can't see an answer that the node gives differently.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Wallet } from 'ethers';
import { DKGAgent } from '@origintrail-official/dkg-agent';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { contextGraphAssertionUri } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { handleContextGraphRoutes } from '../src/daemon/routes/context-graph.js';
import { handleKnowledgeAssetsRoutes } from '../src/daemon/routes/knowledge-assets.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { daemonState } from '../src/daemon/state.js';
import { createPromoteWorkerSupervisor } from '../src/daemon/worker/async-promote-worker.js';
import { installOntology } from '../../node-ui/src/ui/lib/ontologyInstall.js';
import { makeTestKaNumberAllocator } from '../../agent/test/_helpers/ka-allocator.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

describe.sequential('installing a starter ontology through the node routes', { timeout: 120_000 }, () => {
  const nodeFetch = globalThis.fetch;
  const calls: Array<{ path: string; status: number; body: any }> = [];
  let agent: DKGAgent;
  let store: OxigraphStore;
  let shareWorker: ReturnType<typeof createPromoteWorkerSupervisor>;
  let server: Server;
  let root: string;
  let base: string;
  let cg: string;

  const post = async (path: string, body: unknown) => {
    const response = await fetch(path, { method: 'POST', body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const get = async (path: string) => (await nodeFetch(`${base}${path}`)).json();
  const descriptor = () => get(`/api/knowledge-assets/project-ontology?contextGraphId=${encodeURIComponent(cg)}&subGraphName=meta`);

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'dkg-ontology-install-'));
    const wallet = Wallet.createRandom();
    const chain = new MockChainAdapter('mock:31337', wallet.address);
    chain.setMockACKSigner(wallet);
    // The node's default agent is made from this key at the start.
    Object.assign(chain, { getOperationalPrivateKey: () => wallet.privateKey });
    store = new OxigraphStore();
    agent = await DKGAgent.create({
      name: 'OntologyInstall', dataDir: join(root, 'agent'), listenHost: '127.0.0.1', nodeRole: 'edge',
      chainAdapter: chain, store, kaNumberAllocator: makeTestKaNumberAllocator(), rfc64CatalogActivation: { enabled: false },
    });
    await agent.start();
    shareWorker = createPromoteWorkerSupervisor({ agent, log: () => undefined });
    await shareWorker.start();
    daemonState.promoteWorkerAvailable = true;
    cg = `${agent.getDefaultAgentAddress()}/ontology-install`;
    await agent.createContextGraph({ id: cg, name: 'Ontology install' });
    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const ctx = {
        req, res, url, path: url.pathname, agent, requestAgentAddress: agent.getDefaultAgentAddress(),
        authentication: requestAuthentication({ kind: 'nodeOperator' }),
        extractionStatus: new Map(), assertionImportLocks: new Map(), emitMemoryGraphChanged: () => {}, publisherControl: {},
      } as unknown as RequestContext;
      try {
        await handleContextGraphRoutes(ctx);
        if (!res.writableEnded) await handleKnowledgeAssetsRoutes(ctx);
        if (!res.writableEnded) { res.writeHead(404); res.end('{"error":"no route"}'); }
      } catch (error) {
        console.error(error);
        res.writeHead(500, { 'Content-Type': 'application/json' }); res.end('{"error":"the route failed"}');
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('the route server did not start');
    base = `http://127.0.0.1:${address.port}`;
    // The installer runs in a browser, where a path is enough.
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
      const response = await nodeFetch(`${base}${input}`, init);
      calls.push({ path: input, status: response.status, body: await response.clone().json() });
      return response;
    }) as typeof fetch;
  }, 120_000);

  afterAll(async () => {
    globalThis.fetch = nodeFetch;
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    daemonState.promoteWorkerAvailable = false;
    await shareWorker?.stop();
    await agent?.stop();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('installs and shares the ontology in a new context graph', async () => {
    const installed = await installOntology(cg, 'coding-project');
    expect(calls.map(({ path, status }) => `${path} ${status}`)).toEqual([
      '/api/sub-graph/create 200',
      '/api/knowledge-assets/project-ontology/wm/discard 404',
      '/api/knowledge-assets/project-ontology/wm/write 200',
      '/api/knowledge-assets/project-ontology/swm/share 200',
    ]);
    expect(calls[1]!.body).toMatchObject({ code: 'KA_NOT_FOUND', error: expect.stringContaining('not found') });
    expect(calls[3]!.body).toMatchObject({ promotedCount: installed.tripleCount });
    expect(await descriptor()).toMatchObject({ status: 'swm-shared' });
    const text = await store.query(`SELECT ?g ?source WHERE { GRAPH ?g {
      <${installed.ontologyUri}> <http://purl.org/dc/terms/source> ?source ; <http://schema.org/text> ?text } }`);
    expect(text.type === 'bindings' && text.bindings).toEqual([
      { g: expect.stringContaining('/meta/_shared_memory/'), source: '"coding-project"' },
    ]);
  });

  it('discards a draft, and refuses an asset of an older version without touching it', async () => {
    const name = 'older-asset';
    const discard = (of: string) => post(`/api/knowledge-assets/${of}/wm/discard`, { contextGraphId: cg, subGraphName: 'meta' });
    const quad = { subject: 'urn:older:entity', predicate: 'http://schema.org/name', object: '"Kept"' };
    const graph = contextGraphAssertionUri(cg, agent.getDefaultAgentAddress()!, name, 'meta');
    await store.insert([{ ...quad, graph }]);
    expect(await discard(name)).toEqual({
      status: 409, body: { code: 'LEGACY_KA_READ_ONLY', error: 'Legacy root-scoped Knowledge Assets are read-only' },
    });
    expect(await store.countQuads(graph)).toBe(1);

    expect((await post('/api/knowledge-assets/draft/wm/write', { contextGraphId: cg, subGraphName: 'meta', quads: [quad] })).status).toBe(200);
    expect(await discard('draft')).toEqual({ status: 200, body: { discarded: true } });
  });

  it('replaces the ontology when it is installed again', async () => {
    const sources = async (uri: string) => {
      const result = await store.query(`SELECT ?source WHERE { GRAPH ?g { <${uri}> <http://purl.org/dc/terms/source> ?source } }`);
      return result.type === 'bindings' ? result.bindings.map(({ source }) => source) : [];
    };
    const { ontologyUri } = await installOntology(cg, 'coding-project');
    expect(await sources(ontologyUri)).toEqual(['"coding-project"']);
    await installOntology(cg, 'pkm');
    expect(await sources(ontologyUri)).toEqual(['"pkm"']);
    expect(await descriptor()).toMatchObject({ status: 'swm-shared' });
  });

  it('installs the ontology after an attempt that stopped behind the discard', async () => {
    const target = `${cg}-stopped`;
    await agent.createContextGraph({ id: target, name: 'Stopped install' });
    await agent.createSubGraph(target, 'meta');
    const step = (verb: string, body = {}) => post(`/api/knowledge-assets/project-ontology/${verb}`, { contextGraphId: target, subGraphName: 'meta', ...body });
    const quads = [{ subject: 'urn:earlier', predicate: 'urn:p', object: '"earlier"' }];
    expect((await step('wm/write', { quads })).status).toBe(200);
    expect((await step('wm/discard')).status).toBe(200);
    const installed = await installOntology(target, 'pkm');
    expect(installed.tripleCount).toBeGreaterThan(0);
    const earlier = await store.query('ASK { GRAPH ?g { <urn:earlier> ?p ?o } }');
    expect(earlier.type === 'boolean' && earlier.value).toBe(false);
  });
});
