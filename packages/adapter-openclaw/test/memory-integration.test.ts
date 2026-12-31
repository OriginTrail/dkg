/**
 * Memory round trip: what the write tool stores, the recall finds.
 *
 * The daemon is replaced by a store of its own behind the real query engine, so
 * the search text, the views and the graphs are those of a node. A write puts its
 * quads where a node keeps the drafts of the plugin's agent. The routes between
 * the plugin and a node are not part of this test.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { contextGraphDataUri, contextGraphLayerUri, contextGraphSharedMemoryUri, MemoryLayer } from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGQueryEngine } from '../../query/src/index.js';
import { DkgMemorySearchManager } from '../src/DkgMemoryPlugin';
import { DkgNodePlugin } from '../src/DkgNodePlugin';
import type { OpenClawPluginApi, OpenClawTool } from '../src/types';

const AGENT = '0xabcabcabcabcabcabcabcabcabcabcabcabcabcd';
const OTHER_AGENT = '0x2222222222222222222222222222222222222222';
const DESCRIPTION = 'http://schema.org/description';

function mkApi(tools: OpenClawTool[] = []): OpenClawPluginApi {
  return {
    registerTool: (t: any) => { tools.push(t); },
    registerHook: vi.fn(),
    on: vi.fn(),
    logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    config: {},
    registrationMode: 'full' as const,
  } as unknown as OpenClawPluginApi;
}

describe('Memory round trip', () => {
  let store: OxigraphStore;
  let mockQuery: ReturnType<typeof vi.fn>;
  let plugin: DkgNodePlugin;
  let tools: OpenClawTool[];

  beforeEach(() => {
    plugin = new DkgNodePlugin({
      daemonUrl: 'http://localhost:9200',
      memory: { enabled: true },
      channel: { enabled: false },
    } as any);
    tools = [];
    plugin.register(mkApi(tools));

    const client = (plugin as any).client;
    store = new OxigraphStore();
    const engine = new DKGQueryEngine(store);
    mockQuery = vi.fn(async (sparql: string, opts: any) => ({ result: await engine.query(sparql, opts) }));
    client.query = mockQuery;
    // Give the manager a peer ID so B28 preflight doesn't early-return.
    // T31 — Resolver returns `nodeAgentAddress` (eth) for WM scoping.
    (plugin as any).nodeAgentAddress = AGENT;
  });

  afterEach(async () => {
    await store.close();
  });

  const draftGraph = (agent: string, number: bigint) => contextGraphLayerUri('agent-context', MemoryLayer.WorkingMemory, agent, number);
  const remember = (graph: string, ...facts: string[]) => store.insert(facts.map((fact) => ({
    subject: `urn:memory:${fact}`, predicate: DESCRIPTION, object: JSON.stringify(`The sky on Tatooine has two suns: ${fact}.`), graph,
  })));
  const search = async (query: string) =>
    JSON.parse((await tools.find((t) => t.name === 'memory_search')!.execute('t1', { query })).content![0].text as string);

  describe('Phase 1 — canonical write contract', () => {
    it('dkg_knowledge_asset_write tool is registered with the expected shape', () => {
      const tool = tools.find((t) => t.name === 'dkg_knowledge_asset_write');
      expect(tool).toBeDefined();
      const params = tool!.parameters as any;
      expect(params.required).toContain('context_graph_id');
      expect(params.required).toContain('name');
      expect(params.required).toContain('quads');
    });

    it('calling dkg_knowledge_asset_write flows to client.knowledgeAssetWrite', async () => {
      const tool = tools.find((t) => t.name === 'dkg_knowledge_asset_write')!;
      const client = (plugin as any).client;
      client.knowledgeAssetWrite = vi.fn().mockResolvedValue({ written: 1 });
      await tool.execute('t1', {
        context_graph_id: 'test-cg-memory-roundtrip',
        name: 'memory',
        quads: [
          {
            subject: 'urn:memory:tatooine-fact',
            predicate: 'http://schema.org/description',
            object: 'The sky on Tatooine has two suns.',
          },
        ],
      });
      expect(client.knowledgeAssetWrite).toHaveBeenCalledWith(
        'test-cg-memory-roundtrip',
        'memory',
        expect.arrayContaining([
          expect.objectContaining({
            subject: 'urn:memory:tatooine-fact',
            predicate: 'http://schema.org/description',
          }),
        ]),
        expect.any(Object),
      );
    });
  });

  describe('Phase 2 — slot-backed recall fan-out', () => {
    it('memory_search tool issues SPARQL queries against agent-context graph with WM/SWM/VM views', async () => {
      const tool = tools.find((t) => t.name === 'memory_search')!;
      await tool.execute('t1', { query: 'tatooine suns' });

      const calls = mockQuery.mock.calls;
      // At least 3 queries for agent-context (WM + SWM + VM); if a
      // project CG is resolved, 3 more. No project in this test.
      expect(calls.length).toBeGreaterThanOrEqual(3);

      const agentContextViews = calls
        .filter((c) => c[1].contextGraphId === 'agent-context')
        .map((c) => c[1].view);
      expect(agentContextViews).toContain('working-memory');
      expect(agentContextViews).toContain('shared-working-memory');
      expect(agentContextViews).toContain('verifiable-memory');
    });

    it('memory_search finds what dkg_knowledge_asset_write stored, and only that', async () => {
      (plugin as any).client.knowledgeAssetWrite = vi.fn(async (contextGraphId: string, _name: string, quads: any[]) => {
        await store.insert(quads.map((quad) => ({ ...quad, graph: contextGraphLayerUri(contextGraphId, MemoryLayer.WorkingMemory, AGENT, 1n) })));
        return { written: quads.length };
      });
      const written = 'The sky on Tatooine has two suns.';
      await tools.find((t) => t.name === 'dkg_knowledge_asset_write')!.execute('t1', {
        context_graph_id: 'agent-context', name: 'memory',
        quads: [
          { subject: 'urn:memory:tatooine-fact', predicate: DESCRIPTION, object: written },
          { subject: 'urn:memory:hoth-fact', predicate: DESCRIPTION, object: 'Hoth is a planet of ice and snow.' },
        ],
      });
      await remember(draftGraph(OTHER_AGENT, 1n), 'elsewhere');

      const payload = await search('tatooine');
      expect(payload.count).toBe(1);
      expect(payload.hits[0]).toMatchObject({ snippet: written, layer: 'agent-context-wm' });
      expect((await search('dagobah')).count).toBe(0);
    });

    it('returns a memory once, from the layer with the most trust', async () => {
      await remember(draftGraph(AGENT, 1n), 'published', 'draft');
      await remember(contextGraphSharedMemoryUri('agent-context'), 'published', 'shared');
      await remember(contextGraphDataUri('agent-context'), 'published');

      const hits = (await search('tatooine')).hits.map((hit: any) => [hit.snippet.match(/: (\w+)\.$/)[1], hit.layer]);
      expect(hits).toEqual([['published', 'agent-context-vm'], ['shared', 'agent-context-swm'], ['draft', 'agent-context-wm']]);
    });

    it('searchNarrow (auto-recall) reads all layers and stops at maxResults', async () => {
      const manager = new DkgMemorySearchManager({
        client: (plugin as any).client,
        resolver: (plugin as any).memorySessionResolver,
      });
      // Seven matches, and no layer has more than the cap of its own.
      await remember(draftGraph(AGENT, 1n), 'one', 'two', 'three', 'four');
      await remember(contextGraphSharedMemoryUri('agent-context'), 'five', 'six', 'seven');

      const layers = (hits: Array<{ layer?: string }>) => hits.map((hit) => hit.layer);
      const [swm, wm] = ['agent-context-swm', 'agent-context-wm'];
      expect(layers(await manager.searchNarrow('tatooine', { maxResults: 5 }))).toEqual([swm, swm, swm, wm, wm]);
      expect(layers(await manager.searchNarrow('tatooine'))).toEqual([swm, swm, swm, wm, wm]);
      expect(await manager.searchNarrow('tatooine', { maxResults: 100 })).toHaveLength(7);
    });
  });

  describe('Queries of the recall', () => {
    it('memory_search agent-context query issues WM + SWM + VM views (unscoped across assertions)', async () => {
      const tool = tools.find((t) => t.name === 'memory_search')!;
      await tool.execute('t1', { query: 'anything at all' });
      const agentContextCalls = mockQuery.mock.calls.filter(
        (c) => c[1].contextGraphId === 'agent-context',
      );
      const views = agentContextCalls.map((c) => c[1].view).sort();
      expect(views).toEqual(['shared-working-memory', 'verifiable-memory', 'working-memory']);
    });

    it('memory_search sends agentAddress on WM reads (required by A-1 isolation at query boundary)', async () => {
      const tool = tools.find((t) => t.name === 'memory_search')!;
      await tool.execute('t1', { query: 'anything at all' });
      const wmCalls = mockQuery.mock.calls.filter((c) => c[1].view === 'working-memory');
      expect(wmCalls.length).toBeGreaterThanOrEqual(1);
      for (const call of wmCalls) {
        expect(call[1].agentAddress).toBeDefined();
      }
    });
  });
});
