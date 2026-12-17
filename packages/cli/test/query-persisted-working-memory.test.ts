import { randomUUID } from 'node:crypto';
import { Command } from 'commander';
import { registerKnowledgeCommands } from '../src/commands/knowledge.js';
import { ApiClient } from '../src/api-client.js';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { AGENT_CONTEXT_GRAPH } from '@origintrail-official/dkg-node-ui';
import { scopedSubject } from './_helpers/legacy-chat-turn.js';
import { createPersistTurnFixture, turn } from './_helpers/persist-turn-fixture.js';

const fixture = createPersistTurnFixture();
beforeAll(fixture.start, 60_000);
afterAll(fixture.stop, 60_000);

it('queries an actual persisted turn over HTTP by caller, including an omitted target', async () => {
  const session = 'openclaw:dkg-ui:' + randomUUID();
  const id = randomUUID();
  const stored = await fixture.persistTurn(turn(session, id));
  expect(stored.status).toBe(200);
  const subject = scopedSubject(session, id);
  const sparql = `SELECT ?p ?o WHERE { <${subject}> ?p ?o }`;
  async function read(options: Record<string, unknown>) {
    const res = await fetch(fixture.baseUrl + '/api/query', {
      method: 'POST', signal: AbortSignal.timeout(10_000), headers: { 'Content-Type': 'application/json', Authorization: 'Bearer caller' },
      body: JSON.stringify({ contextGraphId: AGENT_CONTEXT_GRAPH, sparql, ...options }),
    });
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    return body.result.bindings;
  }
  const view = 'working-memory';
  const mine = await read({ view });
  expect(mine.length).toBeGreaterThan(0);
  expect(await read({ view, agentAddress: fixture.agentAddress })).toHaveLength(mine.length);
  expect(await read({ view, agentAddress: '0x' + '22'.repeat(20) })).toHaveLength(0);
  expect(await read({ includeWorkspace: true })).toHaveLength(0);
}, 60_000);

it('asks only for working-memory from the CLI and refuses ambiguous scope', async () => {
  const client = new ApiClient(9200, 'caller');
  const query = vi.spyOn(client, 'query').mockResolvedValue({ result: { type: 'bindings', bindings: [] } });
  vi.spyOn(ApiClient, 'connect').mockResolvedValue(client);
  vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('invalid arguments'); });
  const run = (...args: string[]) => {
    const program = new Command().exitOverride();
    registerKnowledgeCommands(program);
    return program.parseAsync(['node', 'dkg', 'query', ...args, '--working-memory', '-q', 'ASK {}']);
  };
  try {
    await run('agent-context');
    expect(query).toHaveBeenCalledWith('ASK {}', 'agent-context', { view: 'working-memory' });
    await expect(run('all')).rejects.toThrow('invalid arguments');
    await expect(run('agent-context', '--include-shared-memory')).rejects.toThrow('invalid arguments');
    expect(query).toHaveBeenCalledTimes(1);
  } finally { vi.restoreAllMocks(); }
});
