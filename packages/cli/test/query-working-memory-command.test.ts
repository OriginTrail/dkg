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
    await expect(run('agent-context', '--assertion-name', 'chat-turns', '-q', 'ASK {}')).rejects.toThrow('invalid arguments');
    await expect(run('agent-context', '--working-memory', '--assertion-name', ' ', '-q', 'ASK {}')).rejects.toThrow('invalid arguments');
    await expect(run('agent-context', '--working-memory', '--sub-graph-name', 'code', '-q', 'ASK {}')).rejects.toThrow('invalid arguments');
    for (const [flag, args] of [
      ['--assertion-name', ['--assertion-name', 'bad/name']],
      ['--sub-graph-name', ['--assertion-name', 'ok', '--sub-graph-name', '_reserved']],
      ['--assertion-owner', ['--assertion-name', 'ok', '--assertion-owner', 'bad/name']],
    ] as const) {
      await expect(run('agent-context', '--working-memory', ...args, '-q', 'ASK {}')).rejects.toThrow('invalid arguments');
      expect(error.mock.calls.at(-1)?.join(' ')).toContain(flag);
    }
    expect(connect).not.toHaveBeenCalled();
    await run('agent-context', '--working-memory', '-q', 'ASK {}');
    expect(query).toHaveBeenCalledTimes(1);
    expect(query).toHaveBeenLastCalledWith('ASK {}', 'agent-context', { view: 'working-memory' });
    const longName = 'legacy'.repeat(50);
    await run('agent-context', '--working-memory', '--assertion-name', longName, '-q', 'ASK {}');
    expect(query).toHaveBeenLastCalledWith('ASK {}', 'agent-context', { view: 'working-memory', useCallerWallet: true, assertionName: longName });
    await run('agent-context', '--working-memory', '--assertion-name', 'chat-turns', '-q', 'ASK {}');
    expect(query).toHaveBeenLastCalledWith('ASK {}', 'agent-context', { view: 'working-memory', useCallerWallet: true, assertionName: 'chat-turns' });
    await run('agent-context', '--working-memory', '--assertion-name', 'draft', '--sub-graph-name', 'code', '-q', 'ASK {}');
    expect(query).toHaveBeenLastCalledWith('ASK {}', 'agent-context', { view: 'working-memory', useCallerWallet: true, assertionName: 'draft', subGraphName: 'code' });
    await run('agent-context', '-q', 'ASK {}');
    expect(query).toHaveBeenLastCalledWith('ASK {}', 'agent-context', { includeSharedMemory: false });
    await run('agent-context', '--include-shared-memory', '-q', 'ASK {}');
    expect(query).toHaveBeenLastCalledWith('ASK {}', 'agent-context', { includeSharedMemory: true });
  } finally { vi.restoreAllMocks(); }
});

it.each(['query', 'query-remote'])('%s renders late bindings without inheriting prototype values', async command => {
  const client = new ApiClient(9200, 'caller');
  vi.spyOn(ApiClient, 'connect').mockResolvedValue(client);
  const value = 'z'.repeat(65_536);
  const iri = 'urn:dkg:chat:turn:' + 'session-'.repeat(8) + 'turn-id';
  const bindings = [
    ...Array.from({ length: 63 }, () => ({ user: '"new"' })),
    { user: JSON.stringify('x'.repeat(80)), turn: iri },
    { user: '"old"', turn: 'urn:turn:42', constructor: JSON.stringify(value) },
  ];
  vi.spyOn(client, 'query').mockResolvedValue({ result: { type: 'bindings', bindings } });
  vi.spyOn(client, 'queryRemote').mockResolvedValue({
    status: 'OK', operationId: 'test', truncated: false, resultCount: bindings.length, bindings: JSON.stringify(bindings),
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command().exitOverride();
    registerKnowledgeCommands(program);
    const target = command === 'query' ? ['agent-context', '--working-memory'] : ['peer', '--context-graph', 'agent-context'];
    await program.parseAsync(['node', 'dkg', command, ...target, '-q', 'SELECT * WHERE {}']);
    const lines = log.mock.calls.map(([line]) => String(line));
    expect(lines).toContainEqual(expect.stringMatching(/^user\s+turn\s+constructor\s*$/));
    expect(lines).toContainEqual(expect.stringMatching(/^new\s+$/));
    expect(lines).toContainEqual(expect.stringMatching(/^old\s+urn:turn:42\s+z+$/));
    const first = lines.find(line => line.startsWith('x'.repeat(64)))!;
    expect(first.indexOf(iri)).toBe(lines.find(line => line.startsWith('user'))!.indexOf('turn'));
    expect(first).toContain('x'.repeat(80));
    expect(lines.join('\n')).toContain(value);
    expect(lines.join('\n').length).toBeLessThan(2 * value.length);
    log.mockClear();
    const wide = [{ reply: JSON.stringify(value) },
      Object.fromEntries(Array.from({ length: 64 }, (_, i) => ['extra' + i, 'urn:extra:' + i]))];
    vi.mocked(client.query).mockResolvedValue({ result: { type: 'bindings', bindings: wide } });
    vi.mocked(client.queryRemote).mockResolvedValue({
      status: 'OK', operationId: 'test', truncated: false, resultCount: 2, bindings: JSON.stringify(wide),
    });
    await program.parseAsync(['node', 'dkg', command, ...target, '-q', 'SELECT * WHERE {}']);
    const output = log.mock.calls.map(([line]) => String(line));
    expect(output.slice(0, 2).map(line => JSON.parse(line))).toEqual(wide);
    // Allow for the summary and newlines, never a full table of padding per chunk.
    expect(output.join('\n').length).toBeLessThan(JSON.stringify(wide).length + 100);
  } finally { vi.restoreAllMocks(); }
});

it.each(['[42]', '[null]', '[[]]', '[{"bad":42}]', '{}', 'plain text'])('preserves unrecognized remote data %s', async bindings => {
  const client = new ApiClient(9200, 'caller');
  vi.spyOn(ApiClient, 'connect').mockResolvedValue(client);
  vi.spyOn(client, 'queryRemote').mockResolvedValue({
    status: 'OK', operationId: 'test', truncated: false, resultCount: 1, bindings,
  });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    const program = new Command().exitOverride();
    registerKnowledgeCommands(program);
    await program.parseAsync(['node', 'dkg', 'query-remote', 'peer', '--context-graph', 'agent-context', '-q', 'SELECT * WHERE {}']);
    expect(log.mock.calls).toEqual([[bindings]]);
  } finally { vi.restoreAllMocks(); }
});
