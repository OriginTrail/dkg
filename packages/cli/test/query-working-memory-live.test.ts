// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { isBindingTable } from '../src/query-bindings.js';
import type { QueryOptions } from '../src/query-options.js';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { postJson, startLiveDaemon, stopLiveDaemon, type DaemonClient, type LiveDaemon } from './helpers/live-daemon.js';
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
  daemon = await startLiveDaemon({ extraConfig: { chain: { type: 'mock' } }, env: { DKG_AUTH_TOKEN: undefined } });
}, 90_000);
afterAll(async () => {
  await stopLiveDaemon(daemon);
});

type Scope = Pick<QueryOptions, 'view' | 'assertionName' | 'agentAddress' | 'includeSharedMemory'> & { includeWorkspace?: boolean };

async function select(who: DaemonClient, contextGraphId: string, sparql: string, scope: Scope) {
  const body = await post(who, '/api/query', { sparql, contextGraphId, ...scope });
  const rows: unknown = body?.result?.bindings;
  if (!isBindingTable(rows)) throw new Error('Expected SELECT bindings');
  return rows;
}

function read(who: DaemonClient, subject: string, scope: Scope) {
  return select(who, graph, `SELECT ?p ?o WHERE { <${subject}> ?p ?o }`, scope);
}

const guide = readFileSync(resolve(import.meta.dirname, '../../../docs/use-dkg/publish-and-query.md'), 'utf8')
  .split('## Read your Working Memory through SPARQL')[1].split('\n## ')[0];

// Check the invocation readers copy before exercising each script.
const called = 'guide-called-cli';
async function guideExample(example: 'operator' | 'agent', token?: string) {
  const root = resolve(import.meta.dirname, '../../..');
  const script = join(root, 'docs/use-dkg/read-' + example + '-working-memory.sh');
  expect(existsSync(join(daemon.home, 'auth.token'))).toBe(true);
  const invocation = (example === 'operator' ? '' : 'AGENT_TOKEN="$AGENT_TOKEN" ') + 'sh docs/use-dkg/read-' + example + '-working-memory.sh';
  expect(guide).toContain('```sh\n' + invocation + '\n```');
  const env = { ...process.env, DKG_HOME: daemon.home, DKG_API_PORT: String(daemon.apiPort),
    DKG_TEST_ENTRY: resolve(import.meta.dirname, '../dist/cli.js'), AGENT_TOKEN: token, DKG_AUTH_TOKEN: example === 'operator' ? token : undefined };
  const wrapper = `dkg() { echo ${called} >&2; node "$DKG_TEST_ENTRY" "$@"; }`;
  return promisify(execFile)('sh', ['-c', wrapper + '\n. "$1"', 'sh', script], { cwd: root, env, timeout: 30_000 });
}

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
  const saved = await post(daemon, PERSIST_TURN, { ...payload, assistantReply, persistenceState: 'stored' });
  expect(saved.transitioned).toBe(true);
  const backup = await select(daemon, 'agent-context', documentedChatQuery, { view, assertionName: 'chat-backup' });
  expect(backup.map(row => row.reply)).toContain('"Working on it"');
  const rows = (await select(daemon, 'agent-context', documentedChatQuery, active))
    .filter(row => row.user === JSON.stringify(userMessage));
  expect(rows.map(row => row.reply)).toEqual([JSON.stringify(assistantReply)]);
  const other = await register('operator-env-override');
  const { stdout, stderr } = await guideExample('operator', other.token);
  expect(stderr).toContain(called);
  expect(stdout.split('\n').filter(line => line.includes(userMessage))).toEqual([expect.stringContaining(assistantReply)]);
}, 45_000);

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
    expect(await read(alice, first, { view })).toHaveLength(1);
    expect(await read(bob, second, { view })).toHaveLength(1);
    expect(await read(bob, second, { view, agentAddress: bob.agentAddress })).toHaveLength(1);
    expect(await read(alice, first, { view, agentAddress: alice.agentAddress })).toHaveLength(1);
    expect(await read(bob, first, { view })).toHaveLength(0);
    expect(await read(bob, first, { view, agentAddress: alice.agentAddress })).toHaveLength(0);
    expect(await read(alice, second, { view, agentAddress: bob.agentAddress })).toHaveLength(0);
    expect((await postJson({ base: daemon.base, token: 'unregistered' }, '/api/query', {})).status).toBe(401);
  });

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
    const payload = JSON.parse(guide.split('```json\n')[1].split('\n```')[0]);
    const response = await post(bob, '/api/query', payload);
    expect(response.result.bindings).toEqual([{ o: '"second"' }]);
    const { stdout, stderr } = await guideExample('agent', bob.token);
    expect(stderr).toContain(called);
    for (const blank of [undefined, '  \t ', '\u00a0\u2003\ufeff']) {
      const run = guideExample('agent', blank);
      await expect(run).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Set AGENT_TOKEN') });
      await expect(run).rejects.toMatchObject({ stderr: expect.not.stringContaining(called) });
    }
    expect(stdout.trim().split(/\r?\n/).map(line => line.trim())).toContain('second');
    expect(stdout).toContain('1 row(s)');
  }, 45_000);
});
