// SPDX-License-Identifier: Apache-2.0
import { fileURLToPath } from 'node:url';
import { Command } from 'commander';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// The entry of the `dkg` command also starts the nodes of the recovery
// harnesses under devnet/ (`rfc64-gate2-adapter <role>`). Commander must not see
// that command line: it would print the help and end the node with exit code 1.
const ADAPTER = fileURLToPath(new URL(
  '../../../devnet/rfc64-gate2-multi-asset-completeness/adapter-process.ts', import.meta.url,
));
const argv = process.argv;

beforeEach(() => {
  vi.resetModules();
  vi.spyOn(Command.prototype, 'parse').mockReturnThis();
});
afterEach(() => {
  process.argv = argv;
  vi.doUnmock(ADAPTER);
  vi.restoreAllMocks();
});

it('leaves the process to the harness adapter', async () => {
  const loadedWith = vi.fn();
  vi.doMock(ADAPTER, () => { loadedWith(process.argv.slice(2)); return {}; });
  process.argv = [argv[0]!, 'cli.js', 'rfc64-gate2-adapter', 'author'];

  await import('../src/cli.js');

  expect(loadedWith).toHaveBeenCalledExactlyOnceWith(['author']);
  expect(Command.prototype.parse).not.toHaveBeenCalled();
}, 60_000);

it('hands every other command line to Commander, which does not list the adapter', async () => {
  process.argv = [argv[0]!, 'cli.js', 'status'];

  await import('../src/cli.js');

  expect(Command.prototype.parse).toHaveBeenCalledTimes(1);
  const program = vi.mocked(Command.prototype.parse).mock.contexts[0] as Command;
  expect(program.commands.map(command => command.name())).toEqual(expect.arrayContaining(['init', 'start', 'status']));
  expect(program.helpInformation()).not.toContain('rfc64-gate2-adapter');
}, 60_000);
