// `dkg peer info <peer-id>`, through the parser the CLI runs.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { ApiClient } from '../src/api-client.js';
import { registerNetworkCommands } from '../src/commands/network.js';

const out: string[] = [];
const text = { stdout: '', stderr: '' };

beforeEach(() => {
  out.length = 0;
  text.stdout = '';
  text.stderr = '';
  vi.spyOn(console, 'log').mockImplementation((line: string) => { out.push(line); });
});
afterEach(() => { vi.restoreAllMocks(); });

const peerInfo = vi.fn(async (peerId: string) => ({
  peerId, connected: true, connectionCount: 1, syncCapable: true,
  transports: [], directions: [], remoteAddrs: [], protocols: [], lastSeen: null, latencyMs: null,
}));

async function dkg(...args: string[]) {
  peerInfo.mockClear();
  vi.spyOn(ApiClient, 'connect').mockResolvedValue({ peerInfo } as unknown as ApiClient);
  const program = new Command().name('dkg').exitOverride().configureOutput({
    writeOut: (part) => { text.stdout += part; },
    writeErr: (part) => { text.stderr += part; },
  });
  registerNetworkCommands(program);
  await program.parseAsync(['node', 'dkg', ...args]);
}

it('asks the node for the peer that was named', async () => {
  await dkg('peer', 'info', 'the-peer-id');
  expect(peerInfo.mock.calls).toEqual([['the-peer-id']]);
  expect(out.slice(0, 2)).toEqual(['Peer:          the-peer-id', 'Connected:     yes']);
});

it('asks for nothing without a peer id', async () => {
  await expect(dkg('peer', 'info')).rejects.toMatchObject({ code: 'commander.missingArgument' });
  expect(text.stderr).toContain("missing required argument 'peer-id'");
  expect(peerInfo).not.toHaveBeenCalled();
});

it.each([
  ['dkg peer --help', ['peer', '--help'], 'stdout'],
  ['dkg peer', ['peer'], 'stderr'],
] as const)('%s lists the info subcommand', async (_name, args, stream) => {
  await expect(dkg(...args)).rejects.toBeInstanceOf(Error);
  expect(text[stream]).toContain('Usage: dkg peer [options] [command]');
  expect(text[stream]).toMatch(/^ +info <peer-id> +Inspect connection and sync capability/m);
  expect(peerInfo).not.toHaveBeenCalled();
});
