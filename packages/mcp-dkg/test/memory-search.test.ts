import { readFileSync } from 'node:fs';
import { sparqlString } from '@origintrail-official/dkg-core';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { DkgClient, DkgHttpError } from '../src/client.js';
import { registerMemorySearchTool } from '../src/tools/memory-search.js';
import { FakeServer, FakeClient, makeConfig } from './harness.js';

describe('dkg_memory_search — multi-layer fan-out + trust-tier dedup', () => {
  let server: FakeServer;
  let client: FakeClient;

  beforeEach(() => {
    server = new FakeServer();
    client = new FakeClient();
    registerMemorySearchTool(server.asMcpServer(), client.asDkgClient(), makeConfig());
  });

  it('registers the dkg_memory_search tool', () => {
    expect(server.tools.has('dkg_memory_search')).toBe(true);
  });

  it('fan-out covers 3 layers without projectId (agent-context only)', async () => {
    // Same matching text written to both WM and SWM of agent-context. The
    // SWM hit's trust tier is higher and must win the dedup.
    const text = 'tree-sitter parses python files incrementally for ide tooling';
    client.memoryFixtures.set('agent-context::working-memory', [
      { uri: { value: 'urn:doc:1' }, text: { value: text } },
    ]);
    client.memoryFixtures.set('agent-context::shared-working-memory', [
      { uri: { value: 'urn:doc:1' }, text: { value: text } },
    ]);
    // VM has no hit — confirms that a layer with zero rows still gets
    // queried (and reported in the breakdown).

    const result = await server.call('dkg_memory_search', { query: 'tree-sitter parses' });
    expect(result.isError).toBeFalsy();

    const text0 = result.content[0].text;
    // Layer breakdown must mention all three agent-context layers.
    expect(text0).toMatch(/agent-context-wm:1/);
    expect(text0).toMatch(/agent-context-swm:1/);
    expect(text0).toMatch(/agent-context-vm:0/);
    // Query was fanned out 3 times.
    expect(client.queryCalls).toHaveLength(3);
    // Exactly one hit after dedup (SWM ranks above WM for the same uri).
    expect(text0).toMatch(/1 hit\(s\)/);
    expect(text0).toMatch(/SWM/);
  });

  it('fan-out covers 6 layers when projectId is supplied', async () => {
    client.memoryFixtures.set('proj-x::verifiable-memory', [
      { uri: { value: 'urn:doc:vm' }, text: { value: 'highly verified content about tree-sitter parsers' } },
    ]);
    const result = await server.call('dkg_memory_search', { query: 'tree-sitter parsers', projectId: 'proj-x' });
    expect(result.isError).toBeFalsy();
    expect(client.queryCalls).toHaveLength(6);
    expect(result.content[0].text).toMatch(/project-vm:1/);
    expect(result.content[0].text).toMatch(/proj-x · VM/);
  });

  it('VM hit collapses an SWM hit on the same entity URI (trust tier ordering: VM > SWM > WM)', async () => {
    const text = 'agreed-on architectural decision about staking adapter v2';
    client.memoryFixtures.set('agent-context::working-memory', [
      { uri: { value: 'urn:dec:1' }, text: { value: text } },
    ]);
    client.memoryFixtures.set('agent-context::shared-working-memory', [
      { uri: { value: 'urn:dec:1' }, text: { value: text } },
    ]);
    client.memoryFixtures.set('agent-context::verifiable-memory', [
      { uri: { value: 'urn:dec:1' }, text: { value: text } },
    ]);

    const result = await server.call('dkg_memory_search', { query: 'staking adapter' });
    expect(result.isError).toBeFalsy();
    const text0 = result.content[0].text;
    // Three raw hits across layers, but only ONE survives dedup.
    expect(text0).toMatch(/agent-context-wm:1, agent-context-swm:1, agent-context-vm:1/);
    expect(text0).toMatch(/1 hit\(s\)/);
    // The single survivor is the VM tier with weight 1.30 — the
    // canonical signal that the trust ranker stayed coherent.
    expect(text0).toMatch(/VM · weight=1\.30/);
    // No SWM/WM tier marker should leak into the surviving hit line.
    const hitBlock = text0.split('### 1.')[1] ?? '';
    expect(hitBlock).not.toMatch(/SWM · weight=1\.15/);
    expect(hitBlock).not.toMatch(/WM · weight=1\.00/);
  });

  it('rejects a query shorter than 2 characters at the schema layer', async () => {
    await expect(server.call('dkg_memory_search', { query: 'a' })).rejects.toThrow();
  });

  it('returns a backend-not-ready error when the daemon cannot resolve agent identity', async () => {
    const localServer = new FakeServer();
    const localClient = new FakeClient({
      getAgentIdentity: async () => ({}),
    });
    registerMemorySearchTool(localServer.asMcpServer(), localClient.asDkgClient(), makeConfig());

    const result = await localServer.call('dkg_memory_search', { query: 'anything goes here' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toMatch(/backend not ready/);
  });

  it('prefers the daemon-resolved agentAddress for wallet-keyed WM routing', async () => {
    client.agentIdentity = {
      peerId: 'peer-raw-abc',
      agentAddress: '0x1111111111111111111111111111111111111111',
    };
    client.memoryFixtures.set('agent-context::working-memory', [
      { uri: { value: 'urn:x' }, text: { value: 'this snippet is plenty long to clear the 20-char floor for matching' } },
    ]);
    await server.call('dkg_memory_search', { query: 'snippet plenty' });
    // Every fan-out call must carry the primary agent address used by rc.17+
    // assertion writes. Passing peerId here routes older query engines to the
    // empty legacy namespace and silently zeroes project sub-graph hits.
    for (const call of client.queryCalls) {
      expect(call.agentAddress).toBe('0x1111111111111111111111111111111111111111');
      expect(String(call.agentAddress)).not.toMatch(/^did:/);
    }
  });

  it('falls back to peerId when the daemon has no default agentAddress', async () => {
    client.agentIdentity = { peerId: 'peer-legacy-only' };
    await server.call('dkg_memory_search', { query: 'legacy namespace' });
    for (const call of client.queryCalls) {
      expect(call.agentAddress).toBe('peer-legacy-only');
    }
  });

  it('finds project sub-graph memory stored under the resolved wallet namespace', async () => {
    const wallet = '0x2222222222222222222222222222222222222222';
    client = new FakeClient({
      query: async (args) => {
        if (
          args.contextGraphId === 'project-with-subgraphs'
          && args.view === 'working-memory'
          && args.agentAddress === wallet
        ) {
          return {
            bindings: [{
              uri: { value: 'urn:model:17' },
              text: { value: 'Deterministic benchmark family 17 for expanded DKG query coverage' },
            }],
          };
        }
        return { bindings: [] };
      },
    });
    client.agentIdentity = { peerId: 'peer-legacy', agentAddress: wallet };
    server = new FakeServer();
    registerMemorySearchTool(server.asMcpServer(), client.asDkgClient(), makeConfig());

    const result = await server.call('dkg_memory_search', {
      query: 'deterministic benchmark family 17',
      projectId: 'project-with-subgraphs',
    });

    expect(result.isError).toBeFalsy();
    expect(result.content[0].text).toMatch(/urn:model:17/);
    expect(result.content[0].text).toMatch(/project-wm:1/);
  });

  it('respects the SKILL.md §6.3 6-element combined-string layer contract', async () => {
    client.memoryFixtures.set('agent-context::working-memory', [
      { uri: { value: 'urn:wm-only' }, text: { value: 'only working-memory hit, no other layers see this snippet' } },
    ]);
    const result = await server.call('dkg_memory_search', { query: 'working-memory snippet' });
    expect(result.isError).toBeFalsy();
    // Render-time projection: contextGraphId · TIER (CG separated from
    // tier in the rendered text, but the underlying Hit.layer field is
    // still the 6-element combined string per SKILL §6.3).
    expect(result.content[0].text).toMatch(/agent-context · WM/);
  });
});

describe('dkg_memory_search names the layers it could not read', () => {
  const notReady = () => new DkgHttpError(503, { code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true }, 'not ready');
  const hit = { uri: { value: 'urn:doc:1' }, text: { value: 'winter plans for the whole team, written down' } };

  async function search(failures: Record<string, Error>, rows: unknown[] = [hit]) {
    const server = new FakeServer();
    const client = new FakeClient({
      query: async (args) => {
        const failure = failures[`${args.contextGraphId}::${args.view}`];
        if (failure) throw failure;
        return { bindings: rows };
      },
    });
    registerMemorySearchTool(server.asMcpServer(), client.asDkgClient(), makeConfig());
    const result = await server.call('dkg_memory_search', { query: 'winter plans', projectId: 'team' });
    expect(result.isError).toBeFalsy();
    return result.content[0].text;
  }

  it.each([['with hits', [hit]], ['without hits', []]])('%s', async (_case, rows) => {
    const text = await search({
      'agent-context::shared-working-memory': notReady(), 'team::shared-working-memory': notReady(),
    }, rows);
    expect(text).toContain('searchedLayers: agent-context-wm, agent-context-vm, project-wm, project-vm\n');
    expect(text).toContain('across 4 layers');
    expect(text).toContain('notSearched: agent-context-swm, project-swm. These could not be read, so hits may be missing. '
      + 'They are not ready yet: ask again in a moment.');
    expect(text).not.toContain('swm:0');
  });

  it('gives no advice to ask again when a layer failed for another reason', async () => {
    const text = await search({
      'agent-context::shared-working-memory': notReady(), 'team::verifiable-memory': new Error('store failed'),
    });
    expect(text).toContain('notSearched: agent-context-swm, project-vm. These could not be read, so hits may be missing.');
    expect(text).not.toContain('ask again');
  });

  // The real client, so that it is its own repeating of reads that is seen.
  it.each([
    ['names shared memory left out at once when the other layers answer', ['shared-working-memory'], 1],
    ['still asks the other layers again when no layer is ready', ['working-memory', 'shared-working-memory', 'verifiable-memory'], 3],
  ])('%s', async (_case, refusedViews, otherAsks) => {
    const asked: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
      if (!init?.body) return Response.json({ agentAddress: '0xabc' });
      const { view } = JSON.parse(String(init.body)) as { view: string };
      asked.push(view);
      return refusedViews.includes(view)
        ? Response.json({ error: 'not ready', retryable: true, code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE' },
          { status: 503, headers: { 'Retry-After': '0' } })
        : Response.json({ result: { bindings: [] } });
    });
    const server = new FakeServer();
    const config = makeConfig();
    registerMemorySearchTool(server.asMcpServer(), new DkgClient({ config, fetcher }), config);
    await server.call('dkg_memory_search', { query: 'winter plans', projectId: 'team' });

    const asks = (view: string) => asked.filter((other) => other === view).length;
    expect(asks('shared-working-memory')).toBe(2);
    expect(asks('working-memory')).toBe(2 * otherAsks);
    expect(asks('verifiable-memory')).toBe(2 * otherAsks);
  });

  it('says nothing when every layer answered', async () => {
    const text = await search({});
    expect(text).toContain('across 6 layers');
    expect(text).not.toContain('notSearched');
  });
});

// The same table as the OpenClaw adapter's and the Hermes plugin's tests.
const examples: Array<[string, string[]]> = JSON.parse(
  readFileSync(new URL('../../core/test/fixtures/memory-search-words.json', import.meta.url), 'utf8'),
);

describe('dkg_memory_search — the words it looks for', () => {
  const searchWith = (rows: Array<Record<string, unknown>>) => {
    const server = new FakeServer();
    const client = new FakeClient({
      query: async ({ sparql }) => ({ bindings: rows.slice(0, Number(/LIMIT (\d+)/.exec(sparql)![1])) }),
    });
    registerMemorySearchTool(server.asMcpServer(), client.asDkgClient(), makeConfig());
    return { server, client };
  };

  it.each(examples)('looks for the words of %j', async (question, words) => {
    const { server, client } = searchWith([]);
    await server.call('dkg_memory_search', { query: question });
    if (words.length === 0) {
      expect(client.queryCalls).toHaveLength(0);
      return;
    }
    const { sparql } = client.queryCalls[0];
    for (const word of words) expect(sparql).toContain(`CONTAINS(LCASE(STR(?text)), ${sparqlString(word)})`);
    expect(sparql.match(/CONTAINS\(/g)).toHaveLength(words.length);
  });

  it('ranks a stored fact first although thirty rows sharing less of the question come before it', async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ uri: `urn:other:${i}`, text: `Where the paint order ${i} went is not recorded.` }));
    rows.push({ uri: 'urn:fact', text: 'The harbourlantern is kept where the north quay ends.' });
    const { server } = searchWith(rows);
    const result = await server.call('dkg_memory_search', { query: 'Where is the harbourlantern?', limit: 5 });
    expect(result.content[0].text).toContain('5 hit(s)');
    const first = result.content[0].text.split('### 1.')[1].split('### 2.')[0];
    expect(first).toContain('north quay');
    expect(first).toContain('score=1.00');
  });
});

describe('dkg_memory_search — the order, and words no row had', () => {
  const QUESTION = 'What do you know about harbourlantern?';
  const FACT = 'The harbourlantern is kept where the north quay ends.';
  const earlier = (count: number) => Array.from({ length: count }, (_, i) => [
    `What do you know about topic${i}?`,
    `Nothing is stored on topic${i} yet.`,
  ]).flat();

  /** Drafts answer like a store: the rows with any of the words, up to the limit, in the order given. */
  const searchIn = (texts: string[], fails: (sparql: string) => boolean = () => false) => {
    const server = new FakeServer();
    const client = new FakeClient({
      query: async ({ sparql, view }) => {
        if (fails(sparql)) throw new Error('no answer');
        const words = [...sparql.matchAll(/CONTAINS\(LCASE\(STR\(\?text\)\), "([^"]*)"\)/g)].map((match) => match[1]);
        const rows = view !== 'working-memory' ? [] : texts.filter((text) => words.some((word) => text.toLowerCase().includes(word)));
        return { bindings: rows.slice(0, Number(/LIMIT (\d+)/.exec(sparql)![1])).map((text) => ({ uri: `urn:${text}`, text })) };
      },
    });
    registerMemorySearchTool(server.asMcpServer(), client.asDkgClient(), makeConfig());
    const search = async () => (await server.call('dkg_memory_search', { query: QUESTION, limit: 10 })).content[0].text;
    return { search, client };
  };
  const first = (text: string) => text.split('### 1.')[1].split('### 2.')[0];

  it('puts a stored fact before thirty earlier questions that share five of its words', async () => {
    const { search, client } = searchIn([...earlier(30), FACT]);
    expect(first(await search())).toContain('north quay');
    expect(client.queryCalls).toHaveLength(3);
  });

  it('finds the fact by its name among 20,000 rows of everyday words', async () => {
    const { search, client } = searchIn([...earlier(10_000), FACT]);
    expect(first(await search())).toContain('north quay');
    expect(client.queryCalls).toHaveLength(4);
    expect(client.queryCalls[3].sparql).toContain('LIMIT 50');
    expect(client.queryCalls[3].sparql.match(/CONTAINS\(/g)).toHaveLength(1);
  });

  it('asks nothing a second time when no layer was full', async () => {
    const { search, client } = searchIn(earlier(30));
    await search();
    expect(client.queryCalls).toHaveLength(3);
  });

  it('keeps the rows of the first round when the second one fails', async () => {
    const { search, client } = searchIn([...earlier(250), FACT], (sparql) => sparql.includes('LIMIT 50'));
    expect(await search()).toContain('10 hit(s)');
    expect(client.queryCalls).toHaveLength(4);
  });
});
