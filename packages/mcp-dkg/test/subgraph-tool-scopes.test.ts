import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, it, expect, vi } from 'vitest';
import { DkgClient } from '../src/client.js';
import { registerReadTools } from '../src/tools.js';
import { registerAssertionTools } from '../src/tools/assertions.js';
import { registerMemorySearchTool } from '../src/tools/memory-search.js';
import { registerSetupTools } from '../src/tools/setup.js';
import { FakeServer, FakeClient, makeConfig } from './harness.js';

function setup(client = new FakeClient()) {
  const server = new FakeServer();
  registerReadTools(server.asMcpServer(), client.asDkgClient(), makeConfig());
  registerMemorySearchTool(server.asMcpServer(), client.asDkgClient(), makeConfig());
  return { server, client };
}
describe('subgraph query and recall boundaries', () => {
  it.each(['working-memory', 'shared-working-memory', 'verifiable-memory'])('forwards %s with a subgraph and exact selectors', async view => {
    const { server, client } = setup();
    const exact = view === 'working-memory' ? { assertionName: 'one' } : view === 'verifiable-memory' ? { verifiedGraph: 'urn:exact' } : {};
    const result = await server.call('dkg_query', { sparql: 'ASK {}', projectId: 'team', subGraphName: 'code', view, ...exact });
    expect(result.isError).toBeFalsy();
    expect(client.queryCalls.at(-1)).toMatchObject({ contextGraphId: 'team', subGraphName: 'code', view, ...exact });
    if (view === 'working-memory') expect(client.queryCalls.at(-1)?.agentAddress).toBe('peer-test');
  });
  it.each(['', ' ', 'code/child', '_private', 'assertion', 'bad\\name'])('rejects invalid scope %j without query IO', async subGraphName => {
    const { server, client } = setup();
    expect((await server.call('dkg_query', { sparql: 'ASK {}', projectId: 'team', subGraphName })).isError).toBe(true);
    expect((await server.call('dkg_memory_search', { query: 'tea leaves', projectId: 'team', subGraphName })).isError).toBe(true);
    expect(client.queryCalls).toHaveLength(0);
  });
  // The daemon reads every graph for 'all', and the client sends no graph for an empty normalized id.
  it.each(['', '  ', 'all', 'did:dkg:context-graph:', ' did:dkg:context-graph:  ', 'did:dkg:context-graph:all'])(
    'refuses a subgraph without a concrete project %j without query IO', async projectId => {
      const { server, client } = setup();
      for (const view of [undefined, 'shared-working-memory']) {
        expect((await server.call('dkg_query', { sparql: 'ASK {}', projectId, subGraphName: 'code', view })).isError, String(view)).toBe(true);
      }
      expect(client.queryCalls).toHaveLength(0);
    });
  it('keeps the subgraph scope for a full context graph URI', async () => {
    const { server, client } = setup();
    expect((await server.call('dkg_query', { sparql: 'ASK {}', projectId: 'did:dkg:context-graph:team', subGraphName: 'code' })).isError).toBeFalsy();
    expect(client.queryCalls.at(-1)).toMatchObject({ contextGraphId: 'did:dkg:context-graph:team', subGraphName: 'code' });
  });
  it('rejects assertion selectors outside WM', async () => {
    const { server, client } = setup();
    expect((await server.call('dkg_query', { sparql: 'ASK {}', view: 'verifiable-memory', assertionName: 'one' })).isError).toBe(true);
    expect(client.queryCalls).toHaveLength(0);
  });
  it.each(['did:dkg:agent:', ' did:dkg:agent:  '])('rejects empty normalized explicit WM owner %j without querying', async agentAddress => {
    const { server, client } = setup();
    const result = await server.call('dkg_query', { sparql: 'ASK {}', projectId: 'team', view: 'working-memory', agentAddress });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('agentAddress must be non-empty');
    expect(client.queryCalls).toHaveLength(0);
  });
  it('forwards normalized explicit WM owner and preserves daemon authorization errors', async () => {
    const { server, client } = setup(new FakeClient({ query: async () => { throw new Error('foreign WM forbidden'); } }));
    const result = await server.call('dkg_query', { sparql: 'ASK {}', projectId: 'team', view: 'working-memory', agentAddress: 'did:dkg:agent:peer-foreign', subGraphName: 'code' });
    expect(client.queryCalls.at(-1)?.agentAddress).toBe('peer-foreign');
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('foreign WM forbidden');
  });
  it('scopes only the three project recall requests', async () => {
    const { server, client } = setup();
    expect((await server.call('dkg_memory_search', { query: 'tea leaves', projectId: 'team', subGraphName: 'code' })).isError).toBeFalsy();
    expect(client.queryCalls).toHaveLength(6);
    for (const call of client.queryCalls) expect(call.subGraphName).toBe(call.contextGraphId === 'team' ? 'code' : undefined);
  });
  it.each([undefined, '', '  ', 'all', 'did:dkg:context-graph:', 'did:dkg:context-graph:all', 'agent-context', 'did:dkg:context-graph:agent-context'])(
    'requires a distinct project for scoped recall: %j', async projectId => {
      const { server, client } = setup();
      expect((await server.call('dkg_memory_search', { query: 'tea leaves', projectId, subGraphName: 'code' })).isError).toBe(true);
      expect(client.queryCalls).toHaveLength(0);
    });
  it('reports total backend failure rather than a successful empty search', async () => {
    const { server } = setup(new FakeClient({ query: async () => { throw new Error('unavailable'); } }));
    const result = await server.call('dkg_memory_search', { query: 'tea leaves', projectId: 'team', subGraphName: 'code' });
    expect(result.isError).toBe(true);
  });
  it.each([undefined, 'team'])('reports total backend failure for unscoped recall too (project %j)', async projectId => {
    const { server, client } = setup(new FakeClient({ query: async () => { throw new Error('unavailable'); } }));
    const result = await server.call('dkg_memory_search', { query: 'tea leaves', projectId });
    expect(client.queryCalls).toHaveLength(projectId ? 6 : 3);
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('All memory query layers failed');
  });
});

describe('a tool names the given subgraph in its request to the node', () => {
  const quad = { subject: 'urn:s', predicate: 'urn:p', object: '"value"' };
  const asset = '/api/knowledge-assets/notes';
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'mcp-subgraph-'));
    writeFileSync(join(dir, 'notes.md'), '# Notes');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** What a request says of its scope: in its address (GET), its form (a file) or its JSON body. */
  function scopeOf([url, init]: Parameters<typeof fetch>) {
    const { pathname, searchParams } = new URL(String(url));
    const body = init?.body;
    const { contextGraphId, subGraphName } = Object.fromEntries(
      body instanceof FormData ? body : body ? Object.entries(JSON.parse(String(body))) : searchParams,
    );
    return { request: `${init?.method} ${pathname}`, contextGraphId, subGraphName };
  }

  it.each<[tool: string, input: Record<string, unknown>, request: string]>([
    ['dkg_sub_graph_create', { contextGraphId: 'team' }, 'POST /api/sub-graph/create'],
    ['dkg_get_entity_sources', { uri: 'urn:entity' }, 'POST /api/query'],
    ['dkg_knowledge_asset_create', { name: 'notes' }, 'POST /api/knowledge-assets'],
    ['dkg_knowledge_asset_create', { name: 'notes', quads: [quad] }, 'POST /api/knowledge-assets'],
    ['dkg_knowledge_asset_write', { name: 'notes', quads: [quad] }, `POST ${asset}/wm/write`],
    ['dkg_knowledge_asset_finalize', { name: 'notes' }, `POST ${asset}/wm/finalize`],
    ['dkg_knowledge_asset_share', { name: 'notes' }, `POST ${asset}/swm/share`],
    ['dkg_knowledge_asset_publish', { name: 'notes' }, `POST ${asset}/vm/publish`],
    ['dkg_knowledge_asset_pull_from', { name: 'notes', layer: 'swm' }, `POST ${asset}/wm/pull-from`],
    ['dkg_knowledge_asset_discard', { name: 'notes' }, `POST ${asset}/wm/discard`],
    ['dkg_knowledge_asset_query', { name: 'notes' }, `GET ${asset}/wm/quads`],
    ['dkg_knowledge_asset_history', { name: 'notes' }, `GET ${asset}`],
    ['dkg_knowledge_asset_import_file', { name: 'notes', filePath: 'notes.md' }, `POST ${asset}/wm/import-file`],
    ['dkg_knowledge_asset_import_artifact_resolve', { assertionUri: 'urn:a' }, 'POST /api/knowledge-assets/import-artifact/resolve'],
    ['dkg_knowledge_asset_import_artifact_read_markdown', { assertionUri: 'urn:a' }, 'POST /api/knowledge-assets/import-artifact/read-markdown'],
    ['dkg_knowledge_asset_semantic_enrichment_write', { assertionUri: 'urn:a', semanticQuads: [quad] },
      'POST /api/knowledge-assets/semantic-enrichment/write'],
  ])('%s %j', async (tool, input, request) => {
    const config = makeConfig();
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({}));
    const client = new DkgClient({ config, fetcher });
    const server = new FakeServer();
    for (const register of [registerReadTools, registerSetupTools, registerAssertionTools]) {
      register(server.asMcpServer(), client, config);
    }
    const file = input.filePath ? { filePath: join(dir, String(input.filePath)) } : {};
    await server.call(tool, { projectId: 'team', ...input, ...file, subGraphName: 'code' });
    expect(fetcher.mock.calls.map(scopeOf)).toEqual([{ request, contextGraphId: 'team', subGraphName: 'code' }]);
  });
});
