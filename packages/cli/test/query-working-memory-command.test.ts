import { Command } from 'commander';
import { registerKnowledgeCommands } from '../src/commands/knowledge.js';
import { ApiClient } from '../src/api-client.js';
import { expect, it, vi } from 'vitest';

it('rejects ambiguous scope before I/O and preserves separate working and shared reads', async () => {
  const client = new ApiClient(9200, 'caller');
  const query = vi.spyOn(client, 'query').mockResolvedValue({ result: { type: 'bindings', bindings: [] } });
  const connect = vi.spyOn(ApiClient, 'connect').mockResolvedValue(client);
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation(() => { throw new Error('invalid arguments'); });
  const run = (...args: string[]) => {
    const program = new Command().exitOverride();
    registerKnowledgeCommands(program);
    return program.parseAsync(['node', 'dkg', 'query', ...args]);
  };
  try {
    for (const args of [[], ['all']]) {
      await expect(run(...args, '--working-memory', '-q', 'ASK {}')).rejects.toThrow('invalid arguments');
      expect(error).toHaveBeenLastCalledWith(expect.stringContaining('requires one context graph'));
    }
    await expect(run('all', '--working-memory', '--file', 'absent.rq')).rejects.toThrow('invalid arguments');
    expect(error).toHaveBeenLastCalledWith(expect.stringContaining('requires one context graph'));
    for (const flags of [['--working-memory', '--include-shared-memory'], ['--include-shared-memory', '--working-memory']]) {
      await expect(run('agent-context', ...flags, '--file', 'absent.rq')).rejects.toMatchObject({
        code: 'commander.conflictingOption',
      });
    }
    expect(connect).not.toHaveBeenCalled();
    await run('agent-context', '--working-memory', '-q', 'ASK {}');
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenLastCalledWith('ASK {}', 'agent-context', { view: 'working-memory' });
    await run('agent-context', '-q', 'ASK {}');
    expect(query).toHaveBeenLastCalledWith('ASK {}', 'agent-context', { includeSharedMemory: false });
    await run('agent-context', '--include-shared-memory', '-q', 'ASK {}');
    expect(query).toHaveBeenLastCalledWith('ASK {}', 'agent-context', { includeSharedMemory: true });
  } finally { vi.restoreAllMocks(); }
});

it('renders optional columns first bound after the newest exchange', async () => {
  const client = new ApiClient(9200, 'caller');
  vi.spyOn(ApiClient, 'connect').mockResolvedValue(client);
  vi.spyOn(client, 'query').mockResolvedValue({ result: { type: 'bindings', bindings: [
    { user: '"new"' }, { user: '"old"', turn: 'urn:turn:42' },
  ] } });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command().exitOverride();
    registerKnowledgeCommands(program);
    await program.parseAsync(['node', 'dkg', 'query', 'agent-context', '--working-memory', '-q', 'SELECT * WHERE {}']);
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines).toContainEqual(expect.stringMatching(/^user\s+turn\s*$/));
    expect(lines).toContainEqual(expect.stringMatching(/^new\s+$/));
    expect(lines).toContainEqual(expect.stringMatching(/^old\s+urn:turn:42\s*$/));
  } finally { vi.restoreAllMocks(); }
});
