import { describe, it, expect } from 'vitest';
import { registerReadTools } from '../src/tools.js';
import { registerMemorySearchTool } from '../src/tools/memory-search.js';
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
