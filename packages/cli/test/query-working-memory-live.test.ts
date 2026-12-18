// SPDX-License-Identifier: Apache-2.0
import { writeFile } from 'node:fs/promises';
import { contextGraphAssertionUri } from '@origintrail-official/dkg-core';
import { quadsToNQuads } from '@origintrail-official/dkg-storage';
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

let legacyPeer: string;
beforeAll(async () => {
  daemon = await startLiveDaemon({
    extraConfig: { chain: { type: 'mock' } }, // Reopen the same mock deployment without the first-boot network reset.
    env: { DKG_AUTH_TOKEN: undefined, DKG_SKIP_CHAIN_RESET_WIPE: '1' },
    async prepareHome(home) {
      const legacy = createPersistTurnFixture(home);
      let snapshot: string;
      await legacy.start();
      try {
        legacyPeer = legacy.agent.peerId;
        const payload = turn('openclaw:dkg-ui:' + randomUUID(), randomUUID(), { assistantReply: 'legacy reply' });
        expect((await legacy.persistTurn(payload)).status).toBe(200);
        const chat = await legacy.agent.assertion.query('agent-context', 'chat-turns', { agentAddress: legacyPeer });
        const graph = contextGraphAssertionUri('agent-context', legacyPeer, 'chat-turns');
        snapshot = quadsToNQuads(chat.map(quad => ({ ...quad, graph })));
        expect(snapshot).toContain('legacy reply');
        // On restart the first registered agent becomes the default wallet.
        await legacy.agent.registerAgent('wallet-owner', { framework: 'test' });
      } finally {
        await legacy.stop();
      }
      // Import the name-keyed chat and agent registry into a clean graph.
      const path = join(home, 'store.nq');
      const registry = readFileSync(path, 'utf8').split('\n').filter(line => line.endsWith(' <did:dkg:system/agents> .'));
      expect(registry.length).toBeGreaterThan(0);
      await writeFile(path, [...registry, snapshot, ''].join('\n'));
    },
  });
}, 90_000);
afterAll(async () => {
  await stopLiveDaemon(daemon);
});

type Scope = Pick<QueryOptions, 'view' | 'subGraphName' | 'assertionName' | 'agentAddress' | 'includeSharedMemory'> & { includeWorkspace?: boolean };

async function select(who: DaemonClient, contextGraphId: string, sparql: string, scope: Scope) {
  const body = await post(who, '/api/query', { sparql, contextGraphId, ...scope });
  const rows: unknown = body?.result?.bindings;
  if (!isBindingTable(rows)) throw new Error('Expected SELECT bindings');
  return rows;
}

function read(who: DaemonClient, subject: string, scope: Scope) {
  return select(who, graph, `SELECT ?p ?o WHERE { <${subject}> ?p ?o }`, scope);
}

const examples = resolve(import.meta.dirname, '../../../docs/use-dkg');
const request = JSON.parse(readFileSync(join(examples, 'read-agent-working-memory.json'), 'utf8'));
const called = 'guide-called-cli';
async function guideExample(example: 'operator' | 'agent', token?: string, sparql = request.sparql, inherited?: string) {
  const root = resolve(import.meta.dirname, '../../..');
  const script = join(root, 'docs/use-dkg/read-' + example + '-working-memory.sh');
  expect(existsSync(join(daemon.home, 'auth.token'))).toBe(true);
  const env = { ...process.env, CONTEXT_GRAPH: graph, SPARQL: sparql, DKG_HOME: daemon.home, DKG_API_PORT: String(daemon.apiPort),
    DKG_TEST_ENTRY: resolve(import.meta.dirname, '../dist/cli.js'), AGENT_TOKEN: example === 'agent' ? token : undefined,
    DKG_OPERATOR_TOKEN: example === 'operator' ? token : undefined, DKG_AUTH_TOKEN: inherited };
  const wrapper = `dkg() { echo ${called} >&2; node "$DKG_TEST_ENTRY" "$@"; }`;
  return promisify(execFile)('sh', ['-c', wrapper + '\n. "$1"', 'sh', script], { cwd: root, env, timeout: 30_000 });
}

it('reads peer-owned chat with an explicit operator request after the wallet takes over', async () => {
  expect((await getJson(daemon, '/api/status')).body.peerId).toBe(legacyPeer);
  // The first wallet-owned turn initializes the local agent-context graph.
  await post(daemon, PERSIST_TURN, turn('openclaw:dkg-ui:' + randomUUID(), randomUUID(), { assistantReply: 'wallet reply' }));
  const scope = { view, assertionName: 'chat-turns' } as const;
  const readChat = (agentAddress?: string) => select(daemon, 'agent-context', documentedChatQuery, { ...scope, agentAddress });
  expect((await readChat()).map(row => row.reply)).toEqual(['"wallet reply"']);
  expect((await readChat(legacyPeer)).map(row => row.reply)).toEqual(['"legacy reply"']);
});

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
  await expect(guideExample('operator', undefined, undefined, other.token))
    .rejects.toMatchObject({ code: 1, stderr: expect.not.stringContaining(called) });
  const { stdout, stderr } = await guideExample('operator', daemon.token!, undefined, other.token);
  expect(stderr).toContain(called);
  expect(stdout).toContain(rows[0].turn);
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

  it('selects the named draft in the specified subgraph independently of its root namesake', async () => {
    const subGraphName = 'code';
    await post(alice, '/api/sub-graph/create', { contextGraphId: graph, subGraphName });
    await post(alice, '/api/knowledge-assets', {
      contextGraphId: graph, subGraphName, name: 'first', finalize: false,
      quads: [{ subject: first, predicate: 'urn:note', object: '"nested"' }],
    });
    const scope = { view, assertionName: 'first' } as const;
    expect(await read(alice, first, scope)).toEqual([{ p: 'urn:note', o: '"first"' }]);
    expect(await read(alice, first, { ...scope, subGraphName })).toEqual([{ p: 'urn:note', o: '"nested"' }]);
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
    const response = await post(bob, '/api/query', { ...request, contextGraphId: graph });
    expect(response.result.bindings).toEqual([{ s: second, p: 'urn:note', o: '"second"' }]);
    const { stdout, stderr } = await guideExample('agent', bob.token, 'SELECT ?draftValue WHERE { <urn:note:second> <urn:note> ?draftValue }');
    expect(stderr).toContain(called);
    for (const blank of [undefined, '  \t ', '\u00a0\u2003\ufeff']) {
      const run = guideExample('agent', blank);
      await expect(run).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining('Set AGENT_TOKEN') });
      await expect(run).rejects.toMatchObject({ stderr: expect.not.stringContaining(called) });
    }
    expect(stdout).toContain('draftValue');
    expect(stdout).toMatch(/^second\s*$/m);
    expect(stdout).toContain('1 row(s)');
  }, 45_000);
});
