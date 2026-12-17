// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { Command } from 'commander';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { registerKnowledgeCommands } from '../src/commands/knowledge.js';
import { postJson, startLiveDaemon, stopLiveDaemon, type LiveDaemon } from './helpers/live-daemon.js';
import { scopedSubject } from './_helpers/legacy-chat-turn.js';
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
  await post(who, '/api/knowledge-assets', { contextGraphId: graph, name });
  await post(who, '/api/knowledge-assets/' + name + '/wm/write', {
    contextGraphId: graph, quads: [{ subject, predicate: 'urn:note', object: JSON.stringify(name) }],
  });
}

beforeAll(async () => {
  daemon = await startLiveDaemon({ extraConfig: { chain: { type: 'mock' } }, env: { DKG_AUTH_TOKEN: undefined } });
  vi.stubEnv('DKG_HOME', daemon.home);
  ({ client: alice, agentAddress: aliceAddress } = await register('alice'));
  ({ client: bob, agentAddress: bobAddress } = await register('bob'));
  await post(alice, '/api/context-graph/create', { id: graph, name: graph });
  await post(alice, '/api/context-graph/' + graph + '/add-participant', { agentAddress: bobAddress });
  await write(alice, 'first', first);
  await write(bob, 'second', second);
}, 90_000);
afterAll(async () => {
  vi.unstubAllEnvs();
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
  await post(daemon, PERSIST_TURN, turn(session, id));
  const rows = await read(daemon, scopedSubject(session, id), { view }, 'agent-context');
  expect(rows.length).toBeGreaterThan(0);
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
  await post(alice, '/api/knowledge-assets', {
    name: 'shared', contextGraphId: graph, quads: [{ subject: shared, predicate: 'urn:note', object: '"shared"' }],
  });
  await post(alice, '/api/knowledge-assets/shared/swm/share', { contextGraphId: graph });
  expect(await read(alice, shared, {})).toHaveLength(0);
  for (const scope of [{ includeWorkspace: true }, { includeSharedMemory: true }]) {
    expect(await read(alice, shared, scope)).toEqual([{ p: 'urn:note', o: '"shared"' }]);
    expect(await read(alice, first, scope)).toHaveLength(0);
  }
});

it('prints the second agent’s draft through the real CLI client', async () => {
  const output = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    vi.stubEnv('DKG_API_PORT', String(daemon.apiPort));
    vi.stubEnv('DKG_AUTH_TOKEN', bob.token!);
    const program = new Command().exitOverride();
    registerKnowledgeCommands(program);
    const sparql = `SELECT ?o WHERE { <${second}> <urn:note> ?o }`;
    await program.parseAsync(['query', graph, '--working-memory', '-q', sparql], { from: 'user' });
    expect(output).toHaveBeenCalledWith('second');
  } finally { output.mockRestore(); }
});
