// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { delimiter, join, resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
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

type Scope = Pick<QueryOptions, 'view' | 'agentAddress' | 'includeSharedMemory'> & { includeWorkspace?: boolean };

async function select(who: DaemonClient, contextGraphId: string, sparql: string, scope: Scope) {
  const body = await post(who, '/api/query', { sparql, contextGraphId, ...scope });
  const rows: unknown = body?.result?.bindings;
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object' || Array.isArray(row)
    || Object.values(row).some(term => typeof term !== 'string'))) {
    throw new Error('Expected SELECT bindings');
  }
  return rows as Record<string, string>[];
}

function read(who: DaemonClient, subject: string, scope: Scope) {
  return select(who, graph, `SELECT ?p ?o WHERE { <${subject}> ?p ?o }`, scope);
}

// Exercise the checked-in examples unchanged. The temporary executable
// records invocation without logging argv or bearer tokens.
async function guideExample(example: 'operator' | 'agent', token?: string) {
  const root = resolve(import.meta.dirname, '../../..');
  const guide = readFileSync(join(root, 'docs/use-dkg/publish-and-query.md'), 'utf8');
  const exampleId = '<!-- example working-memory-' + example + ' -->';
  const parts = guide.split(exampleId);
  const snippet = parts.length === 2 ? /^\s*```sh\n([\s\S]*?)\n```/.exec(parts[1]!)?.[1] : undefined;
  if (!snippet) throw new Error('Missing or duplicate Working Memory example ' + example);
  expect(existsSync(join(daemon.home, 'auth.token'))).toBe(true);
  const dir = await mkdtemp(join(tmpdir(), 'dkg-guide-'));
  const marker = join(dir, 'called');
  try {
    await writeFile(join(dir, 'dkg'), '#!/bin/sh\n: > "$DKG_TEST_CALLED"\nexec node "$DKG_TEST_ENTRY" "$@"\n', { mode: 0o700 });
    const env = { ...process.env, DKG_HOME: daemon.home, DKG_API_PORT: String(daemon.apiPort),
      DKG_TEST_ENTRY: resolve(import.meta.dirname, '../dist/cli.js'), DKG_TEST_CALLED: marker,
      PATH: dir + delimiter + process.env.PATH, AGENT_TOKEN: token,
      DKG_AUTH_TOKEN: example === 'operator' ? daemon.token ?? undefined : undefined };
    const run = promisify(execFile)('sh', ['-c', snippet], { cwd: root, env, timeout: 30_000 });
    if (example === 'agent' && !token?.trim()) {
      await expect(run).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Set AGENT_TOKEN') });
      expect(existsSync(marker)).toBe(false);
      return '';
    }
    const { stdout } = await run;
    expect(existsSync(marker)).toBe(true);
    return stdout;
  } finally { await rm(dir, { recursive: true, force: true }); }
}

it('reads a completed chat reply through HTTP and the built CLI file command', async () => {
  const sessionId = 'openclaw:dkg-ui:' + randomUUID();
  const turnId = randomUUID();
  const userMessage = 'Question-' + turnId;
  const assistantReply = 'Final-' + turnId;
  const payload = { sessionId, turnId, userMessage };
  await post(daemon, PERSIST_TURN, { ...payload, assistantReply: 'Working on it', persistenceState: 'pending' });
  const saved = await post(daemon, PERSIST_TURN, { ...payload, assistantReply, persistenceState: 'stored' });
  expect(saved.transitioned).toBe(true);
  const rows = (await select(daemon, 'agent-context', documentedChatQuery, { view }))
    .filter(row => row.user === JSON.stringify(userMessage));
  expect(rows.map(row => row.reply)).toEqual([JSON.stringify(assistantReply)]);
  const stdout = await guideExample('operator');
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
    const stdout = await guideExample('agent', bob.token);
    await guideExample('agent');
    await guideExample('agent', '  \t ');
    await guideExample('agent', '\u00a0\u2003\ufeff');
    expect(stdout.trim().split(/\r?\n/).map(line => line.trim())).toContain('second');
    expect(stdout).toContain('1 row(s)');
  }, 45_000);
});
