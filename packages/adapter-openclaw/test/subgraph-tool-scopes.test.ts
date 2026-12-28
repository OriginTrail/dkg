import { describe, it, expect, vi } from 'vitest';
import { DkgNodePlugin } from '../src/DkgNodePlugin.js';
import type { OpenClawPluginApi, OpenClawTool } from '../src/types.js';
function setup() {
  const plugin = new DkgNodePlugin({ daemonUrl: 'http://localhost:9200', memory: { enabled: true }, channel: { enabled: false } } as any);
  const tools: OpenClawTool[] = [];
  plugin.register({ registerTool: t => tools.push(t), registerHook: vi.fn(), on: vi.fn(), logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() }, config: {}, registrationMode: 'full' } as unknown as OpenClawPluginApi);
  const internal = plugin as any;
  internal.nodeAgentAddress = 'peer-self';
  internal.ensureNodeAgentAddress = vi.fn();
  internal.ensureNodePeerId = vi.fn();
  internal.memorySessionResolver.getDefaultAgentAddress = () => 'peer-self';
  internal.memorySessionResolver.getSession = () => ({ projectContextGraphId: 'team', agentAddress: 'peer-self' });
  internal.client.query = vi.fn().mockResolvedValue({ bindings: [] });
  return { internal, call: (name: string, args: Record<string, unknown>) => tools.find(t => t.name === name)!.execute('scope', args) as Promise<any> };
}
describe('subgraph query and recall forwarding', () => {
  it.each(['working-memory', 'shared-working-memory', 'verifiable-memory'])('forwards %s with exact selectors', async view => {
    const { call, internal } = setup();
    const exact = view === 'working-memory' ? { assertion_name: 'one' } : view === 'verifiable-memory' ? { verified_graph: 'urn:exact' } : {};
    const result = await call('dkg_query', { sparql: 'ASK {}', context_graph_id: 'team', sub_graph_name: 'code', view, ...exact });
    expect(result.details?.error).toBeFalsy();
    expect(internal.client.query).toHaveBeenCalledWith('ASK {}', expect.objectContaining({ contextGraphId: 'team', subGraphName: 'code', view,
      ...(view === 'working-memory' ? { assertionName: 'one', agentAddress: 'peer-self' } : view === 'verifiable-memory' ? { verifiedGraph: 'urn:exact' } : {}) }));
  });
  it.each(['', ' ', 'code/child', '_private', 'assertion'])('rejects invalid scope %j', async sub_graph_name => {
    const { call, internal } = setup();
    expect((await call('dkg_query', { sparql: 'ASK {}', context_graph_id: 'team', sub_graph_name })).details?.error).toBeTruthy();
    expect((await call('memory_search', { query: 'tea leaves', sub_graph_name })).details?.error).toBeTruthy();
    expect(internal.client.query).not.toHaveBeenCalled();
  });
  // The daemon reads every graph for 'all', and the client sends no graph for an empty normalized id.
  it.each([undefined, '', '  ', 'all', 'did:dkg:context-graph:', ' did:dkg:context-graph:  ', 'did:dkg:context-graph:all'])(
    'refuses subgraph queries without a concrete context graph: %j', async context_graph_id => {
      const { call, internal } = setup();
      for (const view of [undefined, 'shared-working-memory']) {
        const result = await call('dkg_query', { sparql: 'ASK {}', sub_graph_name: 'code', context_graph_id, view });
        expect(result.details?.error, String(view)).toBeTruthy();
      }
      expect(internal.client.query).not.toHaveBeenCalled();
    });
  it('keeps the subgraph scope for a full context graph URI', async () => {
    const { call, internal } = setup();
    expect((await call('dkg_query', { sparql: 'ASK {}', sub_graph_name: 'code', context_graph_id: 'did:dkg:context-graph:team' })).details?.error).toBeFalsy();
    expect(internal.client.query).toHaveBeenCalledWith('ASK {}', expect.objectContaining({ contextGraphId: 'did:dkg:context-graph:team', subGraphName: 'code' }));
  });
  it.each([undefined, '', '  ', 'all', 'did:dkg:context-graph:', 'did:dkg:context-graph:all', 'agent-context', 'did:dkg:context-graph:agent-context'])('rejects scoped recall without a distinct project: %j', async projectContextGraphId => {
    const { call, internal } = setup();
    internal.memorySessionResolver.getSession = () => ({ projectContextGraphId, agentAddress: 'peer-self' });
    const result = await call('memory_search', { query: 'tea leaves', sub_graph_name: 'code' });
    expect(result.details?.error).toBeTruthy();
    expect(result.details.error).toContain('project distinct from agent-context');
    expect(internal.client.query).not.toHaveBeenCalled();
  });
  it('keeps the agent-context requests unscoped during project recall', async () => {
    const { call, internal } = setup();
    expect((await call('memory_search', { query: 'tea leaves', sub_graph_name: 'code' })).details?.error).toBeFalsy();
    expect(internal.client.query).toHaveBeenCalledTimes(6);
    for (const [, options] of internal.client.query.mock.calls) expect(options.subGraphName).toBe(options.contextGraphId === 'team' ? 'code' : undefined);
  });
  it('surfaces total backend failure', async () => {
    const { call, internal } = setup();
    internal.client.query.mockRejectedValue(new Error('unavailable'));
    expect((await call('memory_search', { query: 'tea leaves', sub_graph_name: 'code' })).details?.error).toBeTruthy();
  });
  it('surfaces total backend failure for unscoped recall, while a partial failure still answers', async () => {
    const { call, internal } = setup();
    internal.client.query.mockRejectedValue(new Error('unavailable'));
    const failed = await call('memory_search', { query: 'tea leaves' });
    expect(internal.client.query).toHaveBeenCalledTimes(6);
    expect(failed.details?.error).toContain('All memory query layers failed');
    internal.client.query.mockReset().mockRejectedValue(new Error('unavailable')).mockResolvedValueOnce({ bindings: [] });
    const partial = await call('memory_search', { query: 'tea leaves' });
    expect(partial.details?.error).toBeFalsy();
    expect(partial.details?.count).toBe(0);
  });
  it('rejects assertion selectors outside WM', async () => {
    const { call, internal } = setup();
    expect((await call('dkg_query', { sparql: 'ASK {}', context_graph_id: 'team', view: 'verifiable-memory', assertion_name: 'one' })).details?.error).toBeTruthy();
    expect(internal.client.query).not.toHaveBeenCalled();
  });
});
