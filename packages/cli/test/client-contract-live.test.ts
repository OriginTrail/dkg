/**
 * The agent clients against one real daemon (mock chain, no Hardhat): the MCP
 * server's client and tools, OpenClaw's DkgDaemonClient and Hermes' client.py
 * each run the same Knowledge Asset lifecycle and get the fields their tools
 * read and print. The clients' own tests use stand-in answers; this file is
 * what keeps those answers true.
 *
 * Hermes needs python3 with `requests`. Where CI or DKG_REQUIRE_PYTEST=1 asks
 * for it, a missing one fails; elsewhere the file says that Hermes was NOT RUN.
 */
import { execFile, spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DashboardDB } from '@origintrail-official/dkg-node-ui';
import { DkgDaemonClient } from '../../adapter-openclaw/src/dkg-client.js';
import { DkgClient } from '../../mcp-dkg/src/client.js';
import { registerAssertionTools } from '../../mcp-dkg/src/tools/assertions.js';
import { registerChatTools } from '../../mcp-dkg/src/tools/chat.js';
import { registerSetupTools } from '../../mcp-dkg/src/tools/setup.js';
import { FakeServer, makeConfig } from '../../mcp-dkg/test/harness.js';
import { getJson, postJson, startLiveDaemon, stopLiveDaemon, type LiveDaemon } from './helpers/live-daemon.js';

const RUN = `client-contract-${Date.now().toString(36)}`;
const ADA = '12D3KooWAdaContractPeer';
const BOB = '12D3KooWBobContractPeer';
const NOBODY = `nobody-${RUN}`;
const QUAD = { subject: 'urn:test:note', predicate: 'http://schema.org/name', object: '"A note"', graph: '' };
const ROOT = /^0x[0-9a-f]{64}$/i;

type Answer = Record<string, any>;
/** What the lifecycle below asks of a client; each answer is what the client hands its tool. */
interface AgentClient {
  create(name: string): Promise<Answer>;
  createWithQuads(name: string, share: boolean): Promise<Answer>;
  write(name: string): Promise<Answer>;
  finalize(name: string): Promise<Answer>;
  share(name: string): Promise<Answer>;
  history(name: string): Promise<Answer>;
  importFile(name: string): Promise<Answer>;
  subscribe(includeSharedMemory: boolean): Promise<Answer>;
  createSubGraph(name: string): Promise<Answer>;
}

let daemon: LiveDaemon;
/** The node's own token: the message tools run for its operator, the rest for an agent. */
let nodeToken: string;
let files: string;
let markdown: string;

beforeAll(async () => {
  files = await mkdtemp(join(tmpdir(), 'dkg-client-contract-'));
  markdown = join(files, 'note.md');
  await writeFile(markdown, '# A note\n\nWritten by [[Ada]] about #contracts.\n');
  daemon = await startLiveDaemon({
    extraConfig: { chain: { type: 'mock' } },
    // Messages with two peers, as if they had been exchanged before this start.
    prepareHome: async (home) => {
      const db = new DashboardDB({ dataDir: home });
      try {
        const ts = Date.now() - 60_000;
        db.insertChatMessage({ ts, direction: 'in', peer: ADA, peerName: 'ada', text: 'from ada' });
        db.insertChatMessage({ ts: ts + 1, direction: 'in', peer: BOB, peerName: 'bob', text: 'from bob' });
      } finally {
        db.close();
      }
    },
  });
  nodeToken = daemon.token!;
  const registered = await postJson(daemon, '/api/agent/register', { name: RUN, framework: 'test' });
  expect(registered.status, JSON.stringify(registered.body)).toBeLessThan(300);
  daemon.token = String(registered.body.authToken);
}, 120_000);

afterAll(async () => {
  await stopLiveDaemon(daemon);
  if (files) await rm(files, { recursive: true, force: true });
});

async function createContextGraph(id: string): Promise<void> {
  const created = await postJson(daemon, '/api/context-graph/create', { id, name: id });
  expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
}

/** The daemon's body in a refusal; an operation that isn't refused fails the test. */
async function refusal(operation: Promise<unknown>): Promise<Answer> {
  const answer = await operation.then(
    (value) => { throw new Error(`expected a refusal, got ${JSON.stringify(value)}`); },
    (error: { body?: Answer }) => { if (!error.body) throw error; return error.body; },
  );
  return answer as Answer;
}

function mcpClient(contextGraphId: string): AgentClient {
  // ensureSubGraph returns nothing, so keep what the daemon answered it.
  let answered: Answer = {};
  const client = new DkgClient({
    config: makeConfig({ api: daemon.base, token: daemon.token!, defaultProject: contextGraphId }),
    fetcher: async (input, init) => {
      const response = await fetch(input, init);
      answered = { status: response.status, ...await response.clone().json() as Answer };
      return response;
    },
  });
  const scope = (name: string) => ({ contextGraphId, name });
  return {
    create: (name) => client.createAssertion({ contextGraphId, assertionName: name }),
    createWithQuads: (name, alsoShareSwm) =>
      client.createKnowledgeAsset({ ...scope(name), quads: [QUAD], alsoShareSwm }),
    write: (name) => client.knowledgeAssetWrite({ ...scope(name), quads: [QUAD] }),
    finalize: (name) => client.knowledgeAssetFinalize(scope(name)),
    share: async (name) => ({ ...await client.knowledgeAssetShare(scope(name)) }),
    history: (name) => client.getAssertionHistory({ contextGraphId, assertionName: name }),
    importFile: async (name) => client.importAssertionFile({
      contextGraphId, assertionName: name, fileBuffer: await readFile(markdown),
      fileName: 'note.md', contentType: 'text/markdown',
    }),
    subscribe: (includeSharedMemory) => client.subscribe({ contextGraphId, includeSharedMemory }),
    createSubGraph: async (name) => {
      await client.ensureSubGraph(contextGraphId, name);
      expect(answered.status).toBe(200);
      return answered;
    },
  };
}

function openClawClient(contextGraphId: string): AgentClient {
  const client = new DkgDaemonClient({ baseUrl: daemon.base, apiToken: daemon.token! });
  return {
    create: (name) => client.createAssertion(contextGraphId, name),
    createWithQuads: (name, alsoShareSwm) =>
      client.createKnowledgeAsset(contextGraphId, name, { quads: [QUAD], alsoShareSwm }),
    write: (name) => client.knowledgeAssetWrite(contextGraphId, name, [QUAD]),
    finalize: (name) => client.knowledgeAssetFinalize(contextGraphId, name),
    share: (name) => client.knowledgeAssetShare(contextGraphId, name),
    history: (name) => client.getAssertionHistory(contextGraphId, name),
    importFile: async (name) => client.importAssertionFile(
      contextGraphId, name, await readFile(markdown), 'note.md', { contentType: 'text/markdown' },
    ),
    subscribe: (includeSharedMemory) => client.subscribe(contextGraphId, { includeSharedMemory }),
    createSubGraph: (name) => client.createSubGraph(contextGraphId, name),
  };
}

const HERMES_CLIENT = fileURLToPath(new URL('../../adapter-hermes/hermes-plugin/client.py', import.meta.url));
// Calls one method of the plugin's DKGClient and prints its result as JSON.
const HERMES_CALL = `
import importlib.util, json, sys
path, base_url, home, import_root, method, call = sys.argv[1:]
spec = importlib.util.spec_from_file_location("dkg_hermes_client", path)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
call = json.loads(call)
client = module.DKGClient(base_url=base_url, dkg_home=home, import_roots=[import_root])
print(json.dumps(getattr(client, method)(*call["args"], **call["options"])))
`;

function hermesClient(contextGraphId: string): AgentClient {
  const call = async (method: string, args: unknown[], options: Record<string, unknown> = {}): Promise<Answer> => {
    const { DKG_API_TOKEN: _unused, ...env } = process.env;
    const { stdout } = await promisify(execFile)('python3', [
      '-c', HERMES_CALL, HERMES_CLIENT, daemon.base, daemon.home, files, method, JSON.stringify({ args, options }),
    ], { env: { ...env, DKG_AUTH_TOKEN: daemon.token!, PYTHONDONTWRITEBYTECODE: '1' } });
    const answer = JSON.parse(stdout) as Answer;
    // This client returns a refusal where the others throw it.
    if (answer.success === false) {
      throw Object.assign(new Error(`${method}: ${answer.error}`), { body: answer });
    }
    return answer;
  };
  return {
    create: (name) => call('create_assertion', [contextGraphId, name]),
    createWithQuads: (name, share) =>
      call('create_assertion', [contextGraphId, name], { quads: [QUAD], also_share_swm: share }),
    write: (name) => call('write_assertion', [name, contextGraphId, [QUAD]]),
    finalize: (name) => call('finalize_assertion', [name, contextGraphId]),
    share: (name) => call('promote_assertion', [name, contextGraphId]),
    history: (name) => call('assertion_history', [name, contextGraphId]),
    importFile: (name) => call('import_assertion_file', [name, contextGraphId, markdown], { content_type: 'text/markdown' }),
    subscribe: (includeSharedMemory) =>
      call('subscribe', [contextGraphId], { include_shared_memory: includeSharedMemory }),
    createSubGraph: (name) => call('create_sub_graph', [contextGraphId, name]),
  };
}

const clients: Array<[string, (contextGraphId: string) => AgentClient]> = [
  ['mcp', mcpClient],
  ['openclaw', openClawClient],
];
const python = spawnSync('python3', ['-c', 'import requests'], { encoding: 'utf8' });
if (python.status === 0) {
  clients.push(['hermes', hermesClient]);
} else {
  const reason = `python3 with the requests package is missing: ${python.error?.message ?? python.stderr.trim()}`;
  if (process.env.CI || process.env.DKG_REQUIRE_PYTEST === '1') {
    it('hermes against the daemon', () => {
      throw new Error(`${reason}. Install packages/adapter-hermes/pytests/requirements.txt.`);
    });
  } else {
    console.warn(`[client-contract-live] NOT RUN: Hermes against the daemon, ${reason}`);
  }
}

describe.each(clients)('%s against the daemon', (label, connect) => {
  const contextGraphId = `${RUN}-${label}`;
  let client: AgentClient;

  beforeAll(async () => {
    await createContextGraph(contextGraphId);
    client = connect(contextGraphId);
  }, 60_000);

  it('takes an asset from an empty draft to Shared Working Memory', async () => {
    const created = await client.create('steps');
    expect(created).toMatchObject({
      assertionUri: expect.stringContaining('did:dkg:context-graph:'), alreadyExists: false,
    });
    expect(await client.create('steps')).toMatchObject({ assertionUri: created.assertionUri, alreadyExists: true });

    expect(await client.write('steps')).toMatchObject({ written: 1 });
    expect(await client.history('steps')).toMatchObject({ status: 'draft-open' });

    expect(await client.finalize('steps')).toMatchObject({
      merkleRoot: expect.stringMatching(ROOT), eip712Digest: expect.stringMatching(ROOT),
      authorAddress: expect.stringMatching(/^0x[0-9a-f]{40}$/i),
    });
    expect(await client.history('steps')).toMatchObject({ status: 'wm-sealed' });
    expect(await refusal(client.write('steps'))).toMatchObject({
      code: 'KA_ASSERTION_ALREADY_FINALIZED', error: expect.stringContaining('wm/pull-from'),
    });

    const shared = await client.share('steps');
    expect(shared).toMatchObject({ swmShared: true, sealed: true, publishReady: true });
    expect(shared.promotedCount).toBeGreaterThan(0);
    expect(await client.history('steps')).toMatchObject({ status: 'swm-shared' });
  }, 60_000);

  it('creates and seals in one call, and shares only when asked to', async () => {
    expect(await client.createWithQuads('sealed', false)).toMatchObject({
      status: 'wm-sealed', alreadyExists: false, written: 1, sealed: true, publishReady: false,
      merkleRoot: expect.stringMatching(ROOT),
    });
    expect(await refusal(client.createWithQuads('sealed', false))).toMatchObject({
      code: 'KA_ASSERTION_ALREADY_FINALIZED',
      retryAction: 'resume_existing_knowledge_asset', retryKnowledgeAssetName: 'sealed',
    });
    expect(await client.createWithQuads('shared', true)).toMatchObject({
      status: 'swm-shared', swmShared: true, sealed: true, publishReady: true,
    });
  }, 60_000);

  it('creates the asset by writing to a new name', async () => {
    expect(await refusal(client.history('written-first'))).toMatchObject({ error: expect.any(String) });
    expect(await client.write('written-first')).toMatchObject({ written: 1 });
    expect(await client.history('written-first')).toMatchObject({ status: 'draft-open' });
    expect(await client.create('written-first')).toMatchObject({ alreadyExists: true });
  }, 60_000);

  it('imports a Markdown file', async () => {
    const imported = await client.importFile('imported');
    expect(imported).toMatchObject({
      assertionUri: expect.stringContaining('did:dkg:context-graph:'),
      fileHash: expect.stringMatching(/^keccak256:[0-9a-f]{64}$/),
      detectedContentType: 'text/markdown',
      extraction: { status: 'completed' },
    });
    expect(imported.extraction.tripleCount).toBeGreaterThan(0);
  }, 60_000);

  it('makes a sub-graph twice without a refusal', async () => {
    const answer = { created: 'notes', contextGraphId };
    expect(await client.createSubGraph('notes')).toMatchObject(answer);
    expect(await client.createSubGraph('notes')).toMatchObject(answer);
    const list = await getJson(daemon, `/api/sub-graph/list?contextGraphId=${contextGraphId}`);
    expect(list.body.subGraphs.filter((row: { name: string }) => row.name === 'notes'), JSON.stringify(list.body))
      .toHaveLength(1);
  }, 60_000);

  it('subscribes and reads back whether shared memory is included', async () => {
    expect(await client.subscribe(false)).toMatchObject({
      subscribed: contextGraphId,
      syncMode: 'always-on',
      catchup: {
        jobId: expect.any(String), status: expect.stringMatching(/^(queued|running|done)$/),
        includeSharedMemory: false, includeWorkspace: false,
      },
    });
  }, 60_000);
});

describe('messages', () => {
  const read: Array<[string, (peer?: string) => Promise<{ messages: Answer[] }>, (to: string) => Promise<unknown>]> = [
    ['mcp', (peer) => mcp().getMessages({ peer }) as Promise<{ messages: Answer[] }>,
      (to) => mcp().sendChat({ to, text: 'hello' })],
    ['openclaw', (peer) => openClaw().getMessages({ peer }), (to) => openClaw().sendChat(to, 'hello')],
  ];
  const mcp = () => new DkgClient({ config: makeConfig({ api: daemon.base, token: nodeToken }) });
  const openClaw = () => new DkgDaemonClient({ baseUrl: daemon.base, apiToken: nodeToken });

  it.each(read)('%s reads all messages, those of one peer, and none for an unknown name', async (_label, messages, chat) => {
    const all = (await messages()).messages;
    expect(all.map((row) => row.text).sort()).toEqual(['from ada', 'from bob']);
    expect((await messages(ADA)).messages).toEqual([{
      id: expect.any(Number), ts: expect.any(Number), direction: 'in', peer: ADA, peerName: 'ada', text: 'from ada',
    }]);
    expect((await messages(NOBODY)).messages).toEqual([]);
    expect(await refusal(chat(NOBODY))).toEqual({ error: `Agent "${NOBODY}" not found` });
  }, 60_000);
});

describe('the MCP tools print what the daemon answered', () => {
  const contextGraphId = `${RUN}-tools`;
  const server = new FakeServer();
  const say = async (tool: string, input: Record<string, unknown>) => {
    const result = await server.call(tool, input);
    return { isError: result.isError === true, text: result.content[0].text };
  };
  const quads = [{ subject: QUAD.subject, predicate: QUAD.predicate, object: QUAD.object }];
  const done = (text: string) => ({ isError: false, text: expect.stringContaining(text) });

  beforeAll(async () => {
    await createContextGraph(contextGraphId);
    const config = makeConfig({ api: daemon.base, token: daemon.token!, defaultProject: contextGraphId });
    const client = new DkgClient({ config });
    registerAssertionTools(server.asMcpServer(), client, config);
    registerSetupTools(server.asMcpServer(), client, config);
    const nodeConfig = makeConfig({ api: daemon.base, token: nodeToken, defaultProject: contextGraphId });
    registerChatTools(server.asMcpServer(), new DkgClient({ config: nodeConfig }), nodeConfig, {
      cursorStorage: { load: () => ({ ts: 0, id: 0 }), save: () => {} },
    });
  }, 60_000);

  it('for the steps of the write flow', async () => {
    const name = 'steps';
    const created = await say('dkg_knowledge_asset_create', { name });
    expect(created).toEqual(done(`Created assertion '${name}'`));
    expect(created.text).toContain('URI: did:dkg:context-graph:');
    expect(await say('dkg_knowledge_asset_create', { name })).toEqual(done('already exists'));
    expect(await say('dkg_knowledge_asset_write', { name, quads })).toEqual(done('Wrote 1 quad(s)'));
    const sealed = await say('dkg_knowledge_asset_finalize', { name });
    expect(sealed.isError, sealed.text).toBe(false);
    expect(sealed.text).toMatch(/"merkleRoot": "0x[0-9a-f]{64}"/i);
    expect(await say('dkg_knowledge_asset_write', { name, quads }))
      .toEqual({ isError: true, text: expect.stringContaining('already finalized') });
    expect(await say('dkg_knowledge_asset_share', { name })).toEqual(done('publish-ready'));
    expect(await say('dkg_knowledge_asset_history', { name })).toEqual(done('"status": "swm-shared"'));
  }, 60_000);

  it('for a create in one call', async () => {
    const sealed = await say('dkg_knowledge_asset_create', { name: 'sealed', quads });
    expect(sealed).toEqual(done('not yet shared'));
    // These two were null while the daemon left them out of the answer.
    expect(sealed.text).toContain('"sealed": true');
    expect(sealed.text).toContain('"publishReady": false');
    const shared = await say('dkg_knowledge_asset_create', { name: 'shared', quads, alsoShareSwm: true });
    expect(shared).toEqual(done('"status": "swm-shared"'));
    expect(shared.text).toContain('"publishReady": true');
  }, 60_000);

  it('for an import, a sub-graph, a subscription and the inbox', async () => {
    const imported = await say('dkg_knowledge_asset_import_file', { name: 'imported', filePath: markdown });
    expect(imported.isError, imported.text).toBe(false);
    expect(imported.text).toMatch(/Extraction status: completed · [1-9]\d* triple\(s\)/);

    const subGraph = { contextGraphId, subGraphName: 'notes' };
    expect(await say('dkg_sub_graph_create', subGraph)).toEqual(done("Sub-graph 'notes' ready"));
    expect(await say('dkg_sub_graph_create', subGraph)).toEqual(done("Sub-graph 'notes' ready"));

    const subscribed = await say('dkg_subscribe', { contextGraphId, includeSharedMemory: false });
    expect(subscribed.isError, subscribed.text).toBe(false);
    expect(subscribed.text).toMatch(/Catchup job: \S+ \(status: (queued|running|done), includeSharedMemory: false\)/);

    const inbox = await say('dkg_check_inbox', {});
    expect(inbox).toEqual(done('from ada'));
    expect(inbox.text).toContain('from bob');
    expect(await say('dkg_check_inbox', { peer: NOBODY })).toEqual(done(`No unread peer messages from ${NOBODY}`));
    expect(await say('dkg_send_message', { to: NOBODY, text: 'hello' }))
      .toEqual({ isError: true, text: expect.stringContaining(`Agent "${NOBODY}" not found`) });
  }, 60_000);
});
