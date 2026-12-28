import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DkgNodePlugin } from '../src/DkgNodePlugin.js';

const DEFAULT = '0xDDdDddDdDdddDDddDDddDDDDdDdDDdDDdDDDDDDd';
const AGENT = '0x00000000000000000000000000000000000000Ab';
const OTHER = '0x0000000000000000000000000000000000000003';
const SESSION = `agent:main:dkg-ui:${AGENT.toLowerCase()}:owner`;

describe('a chat keeps to the memory of its agent', () => {
  let plugin: any;
  let query: ReturnType<typeof vi.spyOn>;
  let hooks: Map<string, (event: unknown, ctx: unknown) => any>;

  beforeEach(() => {
    hooks = new Map();
    plugin = new DkgNodePlugin({ daemonUrl: 'http://127.0.0.1:1', memory: { enabled: true }, channel: { enabled: true, port: 0 } } as any);
    plugin.register({
      config: {}, registrationMode: 'full', registerTool() {}, registerHook() {}, registerMemoryCapability() {},
      on: (name: string, handler: any) => { hooks.set(name, handler); },
      logger: { info() {}, warn() {}, debug() {} },
    });
    plugin.nodeAgentAddress = DEFAULT;
    query = vi.spyOn(plugin.client, 'query').mockResolvedValue({ result: { bindings: [] } });
  });
  afterEach(async () => { await plugin.stop(); vi.restoreAllMocks(); });

  const inChat = <T>(run: () => T, sessionKey = SESSION): T =>
    plugin.channelPlugin.dispatchContext.run({ agentAddress: AGENT, sessionKey, correlationId: 't' }, run);
  const ask = (args: Record<string, unknown> = {}) => plugin.handleQuery({
    sparql: 'SELECT * WHERE { ?s ?p ?o }', context_graph_id: 'agent-context', view: 'working-memory', ...args,
  });
  const askedFor = () => query.mock.calls.map((call: any[]) => call[1].agentAddress?.toLowerCase());

  it('reads working memory of the agent of the chat, and of the default agent elsewhere', async () => {
    await inChat(() => ask());
    await inChat(() => ask({ agent_address: `did:dkg:agent:${AGENT.toLowerCase()}` }));
    await ask();
    expect(askedFor()).toEqual([AGENT, AGENT, DEFAULT].map(a => a.toLowerCase()));
  });

  it.each(['working-memory', undefined])('passes no other agent on from such a chat (view %s)', async view => {
    for (const address of [OTHER, DEFAULT, '12D3KooWSomePeer']) {
      const reply = await inChat(() => ask({ agent_address: address, view }));
      expect(JSON.stringify(reply)).toMatch(/must be this chat's own agent/);
    }
    expect(query).not.toHaveBeenCalled();
    await ask({ agent_address: OTHER });
    expect(askedFor()).toEqual([OTHER]);
  });

  it.each(['memory_search', 'dkg_query', 'dkg_query_catalog_run'])('stops %s when its turn and its session do not belong together', toolName => {
    const before = hooks.get('before_tool_call')!;
    const call = (sessionKey: string) => before({ toolName, params: {} }, { sessionKey });
    expect(call(SESSION)).toMatchObject({ block: true, blockReason: expect.stringContaining(toolName) });
    expect(inChat(() => call(SESSION.replace(AGENT.toLowerCase(), OTHER)))).toMatchObject({ block: true });
    expect(inChat(() => call('agent:main:main'))).toMatchObject({ block: true });
  });

  it('lets tools run in their own turn, in other channels, and when they read no memory', () => {
    const before = hooks.get('before_tool_call')!;
    expect(inChat(() => before({ toolName: 'memory_search' }, { sessionKey: SESSION }))).toBeUndefined();
    // OpenClaw may write the session key in lower case.
    expect(inChat(() => before({ toolName: 'memory_search' }, { sessionKey: SESSION }), SESSION.replace('main', 'Main'))).toBeUndefined();
    expect(before({ toolName: 'memory_search' }, { sessionKey: 'agent:main:telegram:direct:1' })).toBeUndefined();
    expect(before({ toolName: 'dkg_status' }, { sessionKey: SESSION })).toBeUndefined();
  });
});
