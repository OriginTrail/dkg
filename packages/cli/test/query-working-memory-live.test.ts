// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { isBindingTable } from '../src/query-bindings.js';
import type { QueryOptions } from '../src/query-options.js';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPersistTurnFixture, turn } from './_helpers/persist-turn-fixture.js';
import { getJson, postJson, startLiveDaemon, stopLiveDaemon, type DaemonClient, type LiveDaemon } from './helpers/live-daemon.js';
import { documentedChatQuery } from './_helpers/documented-chat-query.js';
const PERSIST_TURN = '/api/openclaw-channel/persist-turn';

const graph = 'read-drafts';
const view = 'working-memory';
const first = 'urn:note:first';
const second = 'urn:note:second';
const shared = 'urn:note:shared';
let daemon: LiveDaemon;
type Caller = { base: string; token: string; agentAddress: string };

async function post(who: DaemonClient, path: string, payload: unknown) {
  const { status, body } = await postJson(who, path, payload);
  expect(status, path + ' ' + (body?.error ?? '')).toBeGreaterThanOrEqual(200);
  expect(status, path + ' ' + (body?.error ?? '')).toBeLessThan(300);
  return body;
}

async function register(name: string): Promise<Caller> {
  const { agentAddress, authToken } = await post(daemon, '/api/agent/register', { name, framework: 'test' });
  expect(Boolean(authToken && agentAddress)).toBe(true);
  return { agentAddress, base: daemon.base, token: authToken };
}

async function write(who: DaemonClient, name: string, subject: string, finalize = false) {
  const result = await post(who, '/api/knowledge-assets', {
    contextGraphId: graph, name, finalize, quads: [{ subject, predicate: 'urn:note', object: JSON.stringify(name) }],
  });
  expect(result.status).toBe(finalize ? 'wm-sealed' : 'draft-open');
}

beforeAll(async () => {
  daemon = await startLiveDaemon({ env: { DKG_AUTH_TOKEN: undefined } });
}, 90_000);
afterAll(async () => {
  await stopLiveDaemon(daemon);
});

type Scope = Pick<QueryOptions, 'view' | 'subGraphName' | 'assertionName' | 'agentAddress' | 'useCallerWallet' | 'includeSharedMemory'> & { includeWorkspace?: boolean };

async function select(who: DaemonClient, contextGraphId: string, sparql: string, scope: Scope) {
  const body = await post(who, '/api/query', { sparql, contextGraphId, ...scope });
  const rows: unknown = body?.result?.bindings;
  if (!isBindingTable(rows)) throw new Error('Expected SELECT bindings');
  return rows;
}

function read(who: DaemonClient, subject: string, scope: Scope) {
  return select(who, graph, `SELECT ?p ?o WHERE { <${subject}> ?p ?o }`, scope);
}

const examples = resolve(import.meta.dirname, '../../../docs/use-dkg/working-memory');
const request = JSON.parse(readFileSync(join(examples, 'read-agent-working-memory.json'), 'utf8'));
function namedCli(node: LiveDaemon, token: string, contextGraph: string, name: string, query: string, sub?: string) {
  return promisify(execFile)(process.execPath, [
    resolve(import.meta.dirname, '../dist/cli.js'), 'query', contextGraph, '--working-memory', '--assertion-name', name,
    ...(sub ? ['--sub-graph-name', sub] : []), '-q', query,
  ], { env: { ...process.env, DKG_HOME: node.home, DKG_API_PORT: 'home', DKG_AUTH_TOKEN: token }, timeout: 30_000 });
}

it('passes option-like graph names as positional arguments in the agent guide', async () => {
  const script = resolve(import.meta.dirname, '../../../docs/use-dkg/working-memory/read-agent-working-memory.sh');
  const { stdout } = await promisify(execFile)('sh', ['-c', 'dkg() { printf "%s\\n" "$@"; }; . "$1"', 'sh', script], {
    env: { ...process.env, CONTEXT_GRAPH: '-notes', SPARQL: 'ASK {}', AGENT_TOKEN: 'test' },
  });
  expect(stdout.trim().split('\n')).toEqual(['query', '--working-memory', '-q', 'ASK {}', '--', '-notes']);
});

const called = 'guide-called-cli';
async function guideExample(example: 'operator' | 'agent', {
  token, sparql = request.sparql, inherited, owner, target = daemon, subgraph,
}: { token?: string; sparql?: string; inherited?: string; owner?: string; target?: LiveDaemon; subgraph?: string }) {
  const root = resolve(import.meta.dirname, '../../..');
  const script = join(root, 'docs/use-dkg/working-memory/read-' + example + '-working-memory.sh');
  expect(existsSync(join(target.home, 'auth.token'))).toBe(true);
  const env = { ...process.env, CONTEXT_GRAPH: graph, SPARQL: sparql, DKG_HOME: target.home, DKG_API_PORT: 'home',
    DKG_TEST_ENTRY: resolve(import.meta.dirname, '../dist/cli.js'), AGENT_TOKEN: example === 'agent' ? token : undefined,
    DKG_OPERATOR_TOKEN: example === 'operator' ? token : undefined, DKG_AUTH_TOKEN: inherited, DKG_CHAT_OWNER: owner, DKG_CHAT_SUBGRAPH: subgraph };
  const wrapper = `dkg() { echo ${called} >&2; node "$DKG_TEST_ENTRY" "$@"; }`;
  return promisify(execFile)('sh', ['-c', wrapper + '\n. "$1"', 'sh', script], { cwd: root, env, timeout: 30_000 });
}

const sdkName = 'legacy'.repeat(50);

async function seedPeerChat(home: string) {
  const legacy = createPersistTurnFixture(home, node => node.peerId);
  await legacy.start();
  try {
    const { agent } = legacy;
    const legacyPeer = agent.peerId;
    // Register after writer setup but before its first turn. The writer keeps its startup identity.
    const { authToken: walletToken, agentAddress } = await agent.registerAgent('wallet-owner', { framework: 'test' });
    const second = await agent.registerAgent('second-wallet', { framework: 'test' });
    await agent.createContextGraph({ id: 'agent-context', name: 'Chat', private: true,
      allowedAgents: [agentAddress, second.agentAddress], callerAgentAddress: agentAddress });
    const other = { agentAddress: second.agentAddress };
    await agent.assertion.create('agent-context', 'other-draft', other);
    await agent.assertion.write('agent-context', 'other-draft', [
      { subject: 'urn:other', predicate: 'urn:note', object: '"other wallet"', graph: '' },
    ], other);
    const payload = turn('openclaw:dkg-ui:' + randomUUID(), randomUUID(), { assistantReply: 'legacy reply' });
    expect((await legacy.persistTurn(payload)).status).toBe(200);
    await agent.assertion.create('agent-context', sdkName, { agentAddress });
    await agent.assertion.write('agent-context', sdkName, [
      { subject: 'urn:sdk', predicate: 'urn:note', object: '"long name"', graph: '' },
    ], { agentAddress });
    return { legacyPeer, walletToken, secondToken: second.authToken, secondAddress: second.agentAddress };
  } finally {
    await legacy.stop();
  }
}

it('keeps the startup chat owner across first registration until the daemon restarts', async () => {
  const { cp } = await import('node:fs/promises');
  const opts = { extraConfig: { chain: { type: 'mock' } }, env: { DKG_AUTH_TOKEN: undefined, DKG_SKIP_CHAIN_RESET_WIPE: '1' } };
  const initial = await startLiveDaemon(opts);
  let reopened: LiveDaemon | undefined;
  const writeTurn = (node: LiveDaemon, assistantReply: string) => post(node, PERSIST_TURN,
    turn('openclaw:dkg-ui:' + randomUUID(), randomUUID(), { assistantReply }));
  const replies = async (node: LiveDaemon, agentAddress: string) =>
    (await select(node, 'agent-context', documentedChatQuery, { view, assertionName: 'chat-turns', agentAddress }))
      .map(row => row.reply);
  try {
    const { peerId } = (await getJson(initial, '/api/status')).body;
    const { agentAddress } = await post(initial, '/api/agent/register', { name: 'registered', framework: 'test' });
    expect(peerId).toBeTruthy();
    expect(agentAddress).toBeTruthy();
    await writeTurn(initial, 'before');
    expect(await replies(initial, peerId)).toEqual(['"before"']);
    expect(await replies(initial, agentAddress)).toEqual([]);
    await initial.owner.stop();
    reopened = await startLiveDaemon({ ...opts, prepareHome: home => cp(initial.home, home, { recursive: true }) });
    expect((await getJson(reopened, '/api/status')).body.peerId).toBe(peerId);
    await writeTurn(reopened, 'after');
    expect(await replies(reopened, peerId)).toEqual(['"before"']);
    expect(await replies(reopened, agentAddress)).toEqual(['"after"']);
  } finally {
    await stopLiveDaemon(reopened);
    await stopLiveDaemon(initial);
  }
}, 120_000);

it('preserves legacy named reads while the CLI selects the authenticated wallet after migration', async () => {
  let legacyPeer = '';
  let walletToken = '';
  let secondToken = '', secondAddress = '';
  const migrated = await startLiveDaemon({
    extraConfig: { chain: { type: 'mock' } },
    env: { DKG_AUTH_TOKEN: undefined, DKG_SKIP_CHAIN_RESET_WIPE: '1' },
    async prepareHome(home) {
      ({ legacyPeer, walletToken, secondToken, secondAddress } = await seedPeerChat(home));
    },
  });

  try {
    expect((await getJson(migrated, '/api/status')).body.peerId).toBe(legacyPeer);
    // The daemon reopens the same store and now writes under the startup wallet.
    await post(migrated, PERSIST_TURN, turn('openclaw:dkg-ui:' + randomUUID(), randomUUID(), { assistantReply: 'wallet reply' }));
    const scope = { view, assertionName: 'chat-turns' } as const;
    const readChat = (agentAddress?: string) => select(migrated, 'agent-context', documentedChatQuery, { ...scope, agentAddress });
    expect((await readChat()).map(row => row.reply)).toEqual(['"wallet reply"']);
    expect((await readChat(legacyPeer)).map(row => row.reply)).toEqual(['"legacy reply"']);
    const wallet = { base: migrated.base, token: walletToken };
    expect(walletToken.length).toBeGreaterThan(0);
    expect(await select(wallet, 'agent-context', 'SELECT ?o WHERE { <urn:sdk> <urn:note> ?o }',
      { view, assertionName: sdkName, useCallerWallet: true })).toEqual([{ o: '"long name"' }]);
    const otherQuery = 'SELECT ?o WHERE { <urn:other> <urn:note> ?o }';
    const otherScope = { view, assertionName: 'other-draft', useCallerWallet: true } as const;
    expect(await select({ base: migrated.base, token: secondToken }, 'agent-context', otherQuery,
      otherScope)).toEqual([{ o: '"other wallet"' }]);
    expect(await select(wallet, 'agent-context', otherQuery, otherScope)).toEqual([]);
    expect(await select(wallet, 'agent-context', otherQuery, { ...otherScope, agentAddress: secondAddress })).toEqual([]);
    const replies = async (target: Scope) =>
      (await select(wallet, 'agent-context', documentedChatQuery, target)).map(row => row.reply);
    const history = await guideExample('operator', { token: migrated.token, owner: legacyPeer, target: migrated });
    expect(history.stdout).toContain('legacy reply');
    expect(history.stdout).not.toContain('wallet reply');
    expect(await replies(scope)).toEqual(['"legacy reply"']);
    expect(await replies({ ...scope, useCallerWallet: false })).toEqual(['"legacy reply"']);
    expect(await replies({ ...scope, useCallerWallet: true })).toEqual(['"wallet reply"']);
    expect(await replies({ ...scope, useCallerWallet: true, agentAddress: legacyPeer })).toEqual(['"legacy reply"']);
    const { stdout } = await namedCli(migrated, walletToken, 'agent-context', 'chat-turns', documentedChatQuery);
    expect(stdout).toContain('wallet reply');
    expect(stdout).not.toContain('legacy reply');
    await post(migrated, '/api/sub-graph/create', { contextGraphId: 'agent-context', subGraphName: 'code' });
    await post(wallet, '/api/knowledge-assets', {
      contextGraphId: 'agent-context', name: 'wallet-code', subGraphName: 'code', finalize: false,
      quads: [{ subject: 'urn:wallet:code', predicate: 'urn:note', object: '"wallet nested"' }],
    });
    const all = await promisify(execFile)(process.execPath, [
      resolve(import.meta.dirname, '../dist/cli.js'), 'query', 'agent-context', '--working-memory',
      '-q', 'SELECT ?value WHERE { <urn:wallet:code> <urn:note> ?value }',
    ], { env: { ...process.env, DKG_HOME: migrated.home, DKG_API_PORT: 'home', DKG_AUTH_TOKEN: walletToken }, timeout: 30_000 });
    expect(all.stdout).toContain('wallet nested');
  } finally {
    await stopLiveDaemon(migrated);
  }
}, 120_000);

it('reads a completed chat reply through HTTP and the built CLI file command', async () => {
  const sessionId = 'openclaw:dkg-ui:' + randomUUID();
  const turnId = randomUUID();
  const userMessage = 'Question-' + turnId;
  const assistantReply = 'Final-' + turnId;
  const payload = { sessionId, turnId, userMessage };
  await post(daemon, PERSIST_TURN, { ...payload, assistantReply: 'Working on it', persistenceState: 'pending' });
  // Keep a copy of the pending exchange in a second assertion, as a
  // migration does before the active assertion receives its completion.
  const active = { view, assertionName: 'chat-turns' } as const;
  const pending = await select(daemon, 'agent-context', 'SELECT ?subject ?predicate ?object WHERE { ?subject ?predicate ?object }', active);
  expect(pending.length).toBeGreaterThan(0);
  await post(daemon, '/api/knowledge-assets', {
    contextGraphId: 'agent-context', name: 'chat-backup', finalize: false, quads: pending,
  });
  await post(daemon, '/api/sub-graph/create', { contextGraphId: 'agent-context', subGraphName: 'code' });
  await post(daemon, '/api/knowledge-assets', {
    contextGraphId: 'agent-context', name: 'chat-turns', subGraphName: 'code', finalize: false,
    quads: pending.map(row => row.object === '"Working on it"' ? { ...row, object: '"Nested only"' } : row),
  });
  const saved = await post(daemon, PERSIST_TURN, { ...payload, assistantReply, persistenceState: 'stored' });
  expect(saved.transitioned).toBe(true);
  const backup = await select(daemon, 'agent-context', documentedChatQuery, { view, assertionName: 'chat-backup' });
  expect(backup.map(row => row.reply)).toContain('"Working on it"');
  const rows = (await select(daemon, 'agent-context', documentedChatQuery, active))
    .filter(row => row.user === JSON.stringify(userMessage));
  expect(rows.map(row => row.reply)).toEqual([JSON.stringify(assistantReply)]);
  const other = await register('operator-env-override');
  await expect(guideExample('operator', { inherited: other.token }))
    .rejects.toMatchObject({ code: 1, stderr: expect.not.stringContaining(called) });
  // Both the inherited token and home token can authenticate. A bad
  // supplied token must fail, even when both fallbacks are present.
  await expect(guideExample('operator', { token: 'invalid-operator', inherited: daemon.token }))
    .rejects.toMatchObject({ code: 1, stderr: expect.stringContaining(called) });
  const { stdout, stderr } = await guideExample('operator', { token: daemon.token, inherited: other.token });
  expect(stderr).toContain(called);
  expect(stdout).toContain(rows[0].turn);
  expect(stdout.split('\n').filter(line => line.includes(userMessage))).toEqual([expect.stringContaining(assistantReply)]);
  const nested = await guideExample('operator', { token: daemon.token, subgraph: 'code' });
  expect(nested.stdout.split('\n').filter(line => line.includes(userMessage))).toEqual([expect.stringContaining('Nested only')]);
  expect(nested.stdout).not.toContain(assistantReply);
}, 60_000);

describe('registered agent drafts', () => {
  let alice: Caller;
  let bob: Caller;

  beforeAll(async () => {
    alice = await register('alice');
    bob = await register('bob');
    await post(alice, '/api/context-graph/create', { id: graph, name: graph });
    await post(alice, '/api/context-graph/' + graph + '/add-participant', { agentAddress: bob.agentAddress });
    await write(alice, 'first', first);
    await write(bob, 'second', second);
  }, 90_000);

  it('keeps two admitted callers isolated and rejects an unknown bearer', async () => {
    expect(await read(daemon, second, { view, agentAddress: bob.agentAddress })).toEqual([{ p: 'urn:note', o: '"second"' }]);
    const unnamed = await read(alice, first, { view });
    expect(unnamed).toHaveLength(1);
    expect(await read(alice, first, { view, assertionName: '' })).toEqual(unnamed);
    expect(await read(bob, second, { view })).toHaveLength(1);
    expect(await read(bob, second, { view, agentAddress: bob.agentAddress })).toHaveLength(1);
    expect(await read(alice, first, { view, agentAddress: alice.agentAddress })).toHaveLength(1);
    expect(await read(bob, first, { view })).toHaveLength(0);
    expect(await read(bob, first, { view, assertionName: 'first' })).toHaveLength(0);
    expect(await read(bob, first, { view, agentAddress: alice.agentAddress })).toHaveLength(0);
    expect(await read(bob, first, { view, assertionName: 'first', useCallerWallet: true, agentAddress: alice.agentAddress })).toHaveLength(0);
    expect(await read(alice, second, { view, agentAddress: bob.agentAddress })).toHaveLength(0);
    expect((await postJson({ base: daemon.base, token: 'unregistered' }, '/api/query', {})).status).toBe(401);
  });

  it('selects the named draft in the specified subgraph independently of its root namesake', async () => {
    const subGraphName = 'code';
    await post(alice, '/api/sub-graph/create', { contextGraphId: graph, subGraphName });
    await post(alice, '/api/knowledge-assets', {
      contextGraphId: graph, subGraphName, name: 'first', finalize: false,
      quads: [{ subject: first, predicate: 'urn:note', object: '"nested"' }],
    });
    const scope = { view, assertionName: 'first' } as const;
    expect((await postJson(alice, '/api/query', { sparql: 'ASK { ?s ?p ?o }', contextGraphId: graph,
      view, assertionName: 7 })).status).toBe(400);
    expect((await postJson(alice, '/api/query', { sparql: 'ASK { ?s ?p ?o }', contextGraphId: graph,
      view, assertionName: 'unsafe/name' })).status).toBe(400);
    for (const agentAddress of [alice.agentAddress.toLowerCase(), '0x' + alice.agentAddress.slice(2).toUpperCase()]) {
      expect(await read(alice, first, { ...scope, agentAddress })).toEqual([{ p: 'urn:note', o: '"first"' }]);
      expect(await read(daemon, first, { ...scope, subGraphName, agentAddress })).toEqual([{ p: 'urn:note', o: '"nested"' }]);
    }
    expect(await read(alice, first, scope)).toEqual([{ p: 'urn:note', o: '"first"' }]);
    expect(await read(alice, first, { ...scope, subGraphName })).toEqual([{ p: 'urn:note', o: '"nested"' }]);
    const query = 'SELECT ?value WHERE { <urn:note:first> <urn:note> ?value }';
    const root = await namedCli(daemon, alice.token, graph, 'first', query);
    const nested = await namedCli(daemon, alice.token, graph, 'first', query, subGraphName);
    expect(root.stdout).toMatch(/^first\s*$/m);
    expect(nested.stdout).toMatch(/^nested\s*$/m);
  }, 60_000);

  it('keeps shared-memory aliases separate from drafts', async () => {
    await write(alice, 'shared', shared, true);
    await post(alice, '/api/knowledge-assets/shared/swm/share', { contextGraphId: graph });
    expect(await read(alice, shared, {})).toHaveLength(0);
    for (const scope of [{ includeWorkspace: true }, { includeSharedMemory: true }]) {
      expect(await read(alice, shared, scope)).toEqual([{ p: 'urn:note', o: '"shared"' }]);
      expect(await read(alice, first, scope)).toHaveLength(0);
    }
  });

  it('prints the second agent’s draft through the real CLI client', async () => {
    const response = await post(bob, '/api/query', { ...request, contextGraphId: graph });
    expect(response.result.bindings).toEqual([{ s: second, p: 'urn:note', o: '"second"' }]);
    const { stdout, stderr } = await guideExample('agent', { token: bob.token, sparql: 'SELECT ?draftValue WHERE { <urn:note:second> <urn:note> ?draftValue }' });
    expect(stderr).toContain(called);
    for (const blank of [undefined, '  \t ', '\u00a0\u2003\ufeff']) {
      const run = guideExample('agent', { token: blank });
      await expect(run).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Set AGENT_TOKEN') });
      await expect(run).rejects.toMatchObject({ stderr: expect.not.stringContaining(called) });
    }
    expect(stdout).toContain('draftValue');
    expect(stdout).toMatch(/^second\s*$/m);
    expect(stdout).toContain('1 row(s)');
  }, 45_000);
});
