// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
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

async function read(who: DaemonClient, subject: string, scope: Record<string, unknown>, contextGraphId = graph) {
  const sparql = `SELECT ?p ?o WHERE { <${subject}> ?p ?o }`;
  const body = await post(who, '/api/query', { sparql, contextGraphId, ...scope });
  return body.result.bindings;
}

it.each(['stored', 'pending', 'failed'])('runs the documented chat query with a %s turn', async state => {
  const sessionId = 'openclaw:dkg-ui:' + randomUUID();
  const turnId = randomUUID();
  const userMessage = 'Question-' + turnId;
  const payload = { sessionId, turnId, userMessage, assistantReply: 'Final-' + turnId, persistenceState: 'stored' };
  const check = async (expected: string) => {
    const { result } = await post(daemon, '/api/query', { contextGraphId: 'agent-context', view, sparql: documentedChatQuery });
    const rows = result.bindings.filter((row: { user: string }) => row.user === JSON.stringify(userMessage));
    expect(rows.map((row: { reply: string }) => row.reply)).toEqual([JSON.stringify(expected)]);
  };
  if (state !== 'stored') {
    await post(daemon, PERSIST_TURN, { ...payload, assistantReply: 'Working on it', persistenceState: 'pending' });
    if (state === 'failed') {
      const failed = await post(daemon, PERSIST_TURN, { ...payload, assistantReply: 'Timed out',
        persistenceState: 'failed', failureReason: 'provider timed out' });
      expect(failed.transitioned).toBe(true);
      await check('Working on it');
    }
  }
  const saved = await post(daemon, PERSIST_TURN, payload);
  if (state !== 'stored') expect(saved.transitioned).toBe(true);
  await check(payload.assistantReply);
  if (state === 'failed') {
    const { stdout } = await promisify(execFile)(process.execPath, [
      resolve(import.meta.dirname, '../dist/cli.js'), 'query', 'agent-context', '--working-memory', '-q', documentedChatQuery,
    ], {
      env: { ...process.env, DKG_HOME: daemon.home, DKG_API_PORT: String(daemon.apiPort), DKG_AUTH_TOKEN: daemon.token },
      timeout: 30_000,
    });
    expect(stdout.split('\n').filter(line => line.includes(userMessage))).toEqual([expect.stringContaining(payload.assistantReply)]);
  }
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
    const sparql = `SELECT ?o WHERE { <${second}> <urn:note> ?o }`;
    const { stdout } = await promisify(execFile)(process.execPath, [
      resolve(import.meta.dirname, '../dist/cli.js'), 'query', graph, '--working-memory', '-q', sparql,
    ], {
      env: { ...process.env, DKG_HOME: daemon.home, DKG_API_PORT: String(daemon.apiPort), DKG_AUTH_TOKEN: bob.token },
      timeout: 30_000,
    });
    expect(stdout.trim().split(/\r?\n/).map(line => line.trim())).toContain('second');
    expect(stdout).toContain('1 row(s)');
  }, 45_000);
});
