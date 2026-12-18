// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { postJson, startLiveDaemon, stopLiveDaemon, type LiveDaemon } from './helpers/live-daemon.js';
import { chatTurnFootprintQueries } from './_helpers/chat-turn-footprint.js';
import { turn, PERSIST_TURN } from './_helpers/persist-turn-fixture.js';

const graph = 'read-drafts';
const view = 'working-memory';
const first = 'urn:note:first';
const second = 'urn:note:second';
const shared = 'urn:note:shared';
let daemon: LiveDaemon;
let alice: LiveDaemon;
let bob: LiveDaemon;
let aliceAddress: string;
let bobAddress: string;

async function post(who: LiveDaemon, path: string, payload: unknown) {
  const { status, body } = await postJson(who, path, payload);
  expect(status, path + ' ' + (body?.error ?? '')).toBeGreaterThanOrEqual(200);
  expect(status, path + ' ' + (body?.error ?? '')).toBeLessThan(300);
  return body;
}

async function register(name: string) {
  const { agentAddress, authToken } = await post(daemon, '/api/agent/register', { name, framework: 'test' });
  expect(Boolean(authToken && agentAddress)).toBe(true);
  return { agentAddress, client: { ...daemon, token: authToken } };
}

async function write(who: LiveDaemon, name: string, subject: string) {
  await post(who, '/api/knowledge-assets', {
    contextGraphId: graph, name, quads: [{ subject, predicate: 'urn:note', object: JSON.stringify(name) }],
  });
}

beforeAll(async () => {
  daemon = await startLiveDaemon({ extraConfig: { chain: { type: 'mock' } }, env: { DKG_AUTH_TOKEN: undefined } });
  ({ client: alice, agentAddress: aliceAddress } = await register('alice'));
  ({ client: bob, agentAddress: bobAddress } = await register('bob'));
  await post(alice, '/api/context-graph/create', { id: graph, name: graph });
  await post(alice, '/api/context-graph/' + graph + '/add-participant', { agentAddress: bobAddress });
  await write(alice, 'first', first);
  await write(bob, 'second', second);
}, 90_000);
afterAll(async () => {
  await stopLiveDaemon(daemon);
});

async function read(who: LiveDaemon, subject: string, scope: Record<string, unknown>, contextGraphId = graph) {
  const sparql = `SELECT ?p ?o WHERE { <${subject}> ?p ?o }`;
  const body = await post(who, '/api/query', { sparql, contextGraphId, ...scope });
  return body.result.bindings;
}

it('reads a saved turn through the node operator default Working Memory view', async () => {
  const session = 'openclaw:dkg-ui:' + randomUUID();
  const id = randomUUID();
  const payload = turn(session, id);
  await post(daemon, PERSIST_TURN, payload);
  const query = async (sparql: string) =>
    (await post(daemon, '/api/query', { contextGraphId: 'agent-context', view, sparql })).result.bindings;
  const turns = await query(chatTurnFootprintQueries(session, id).turns);
  expect(turns).toHaveLength(1);
  const rows = await query(`SELECT ?user ?reply WHERE {
    <${turns[0].t}> <http://dkg.io/ontology/hasUserMessage> ?u ;
      <http://dkg.io/ontology/hasAssistantMessage> ?a .
    ?u <http://schema.org/text> ?user .
    ?a <http://schema.org/text> ?reply .
  }`);
  expect(rows).toEqual([{ user: JSON.stringify(payload.userMessage), reply: JSON.stringify(payload.assistantReply) }]);
});

it('keeps two admitted callers isolated and rejects an unknown bearer', async () => {
  expect(await read(alice, first, { view })).toHaveLength(1);
  expect(await read(bob, second, { view })).toHaveLength(1);
  expect(await read(bob, second, { view, agentAddress: bobAddress })).toHaveLength(1);
  expect(await read(alice, first, { view, agentAddress: aliceAddress })).toHaveLength(1);
  expect(await read(bob, first, { view })).toHaveLength(0);
  expect(await read(bob, first, { view, agentAddress: aliceAddress })).toHaveLength(0);
  expect(await read(alice, second, { view, agentAddress: bobAddress })).toHaveLength(0);
  expect((await postJson({ ...daemon, token: 'unregistered' }, '/api/query', {})).status).toBe(401);
});

it('keeps shared-memory aliases separate from drafts', async () => {
  await write(alice, 'shared', shared);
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
    env: { ...process.env, DKG_HOME: daemon.home, DKG_API_PORT: String(daemon.apiPort), DKG_AUTH_TOKEN: bob.token! },
    timeout: 30_000,
  });
  expect(stdout.trim().split(/\r?\n/).map(line => line.trim())).toContain('second');
  expect(stdout).toContain('1 row(s)');
}, 45_000);
