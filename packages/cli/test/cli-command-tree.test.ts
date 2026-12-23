// SPDX-License-Identifier: Apache-2.0
import { Command } from 'commander';
import { expect, it, vi } from 'vitest';

it('registers the public CLI once and keeps the standalone Gate 2 protocol out of help', async () => {
  const parse = vi.spyOn(Command.prototype, 'parse').mockImplementation(function (this: Command) { return this; });
  try {
    await import('../src/cli.js');
    expect(parse).toHaveBeenCalledTimes(1);
    const program = parse.mock.contexts[0] as Command;
    expect(program.name()).toBe('dkg');
    expect(program.version()).toBeTruthy();
    const commands = program.commands.map(command => command.name());
    expect(commands).toEqual(expect.arrayContaining(['init', 'agent', 'integration']));
    expect(commands).not.toContain('rfc64-gate2-adapter');
    expect(program.helpInformation()).not.toContain('rfc64-gate2-adapter');
  } finally {
    parse.mockRestore();
  }
}, 60_000);
