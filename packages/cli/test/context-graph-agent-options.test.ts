import { afterEach, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { ApiClient } from '../src/api-client.js';
import { registerContextGraphCommand } from '../src/commands/context-graph.js';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function parse(...args: string[]) {
  const program = new Command().exitOverride();
  registerContextGraphCommand(program);
  return program.parseAsync(['node', 'dkg', 'context-graph', ...args]);
}

it('supports both agent flags and preserves repeat order and private policy', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  const createContextGraph = vi.fn().mockResolvedValue({ created: 'a/b', uri: 'urn:cg' });
  const addAgent = vi.fn();
  vi.spyOn(ApiClient, 'connect').mockResolvedValue({ createContextGraph, addAgent } as unknown as ApiClient);
  await parse('create', 'a/b', '--agent', 'first', '--allowed-agent', 'second');
  expect(createContextGraph.mock.calls[0][3]).toMatchObject({ accessPolicy: 1, allowedAgents: ['first', 'second'] });
  for (const flag of ['--agent', '--allowed-agent']) await parse('add-agent', 'a/b', flag, 'third');
  expect(addAgent.mock.calls).toEqual([['a/b', 'third'], ['a/b', 'third']]);
});

it('passes ordinary daemon errors through without rewriting matching text', async () => {
  const error = 'Cannot index text containing Missing public encryption key for DKG agent';
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error }, { status: 400 })));
  await expect(new ApiClient(9200, 'test').query('SELECT * WHERE {}', 'graph'))
    .rejects.toMatchObject({ message: error, httpStatus: 400, responseBody: { error } });
});
