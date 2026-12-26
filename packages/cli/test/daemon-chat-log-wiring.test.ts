/**
 * The real `runDaemonInner` writes the text of an incoming chat message to stdout and `daemon.log`: one line
 * per message, so that a peer cannot write a line of its own there. What it saves is the text as it was sent,
 * also for a message that arrives while the node is still starting: its sender will not send it again.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { DashboardDB } from '@origintrail-official/dkg-node-ui';
import { resolveShutdownPolicy } from '../src/daemon/shutdown-policy.js';
import type { DkgConfig } from '../src/config.js';
import { createFakeDaemonAgent } from './_helpers/daemon-boot-doubles.js';
import {
  closeDashboardDbFromAgentCreateArg,
  daemonWiringMocks as mocks,
  installDaemonLifecycleWiringFixture,
  runDaemonInner,
} from './helpers/daemon-lifecycle-wiring.js';

vi.mock('../src/vector-store.js', async original => ({
  ...await original<typeof import('../src/vector-store.js')>(), VectorStore: class {},
}));

const fixture = installDaemonLifecycleWiringFixture();

const PEER_ID = '16Uiu2HAmExamplePeerExamplePeerExamplePeerAbcd';
const FORGED = 'hello\r\n[2026-01-01T00:00:00.000Z] API listening on http://0.0.0.0:1\n\u001b[2J';
const LOGGED = 'hello\uFFFD[2026-01-01T00:00:00.000Z] API listening on http://0.0.0.0:1\uFFFD\uFFFD[2J';

it('keeps a chat message on one line of the log and saves it as it was sent', async () => {
  const signals = process.listeners('SIGTERM');
  const agent = createFakeDaemonAgent();
  type OnChat = (text: string, peer: string, conversation: string, claimed?: string, verified?: string) => void;
  const save = vi.spyOn(DashboardDB.prototype, 'insertChatMessage');
  agent.start.mockImplementationOnce(async () => {
    (agent.onChat.mock.calls[0]![0] as OnChat)('sent while it was off', PEER_ID, 'c');
  });
  mocks.agentCreate.mockResolvedValue(agent);
  mocks.loadNetworkConfig.mockResolvedValue({
    networkName: 'chat log test', genesisId: 'gnosis-mainnet', genesisVersion: 1, relays: [], defaultNodeRole: 'edge',
  });
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  try {
    await runDaemonInner(true, {
      name: 'chat-log-test', networkConfig: 'mainnet-gnosis', nodeRole: 'edge', listenPort: 0, apiPort: 0,
      auth: { enabled: false }, promoteQueue: { enabled: false }, publisher: { enabled: false },
      telemetry: { enabled: false, metrics: { collectionEnabled: false } },
      autoUpdate: { enabled: false, source: 'monorepo' },
      chain: {
        type: 'evm', rpcUrl: 'http://127.0.0.1:1', chainId: 'evm:100',
        hubAddress: '0x1111111111111111111111111111111111111111',
      },
    } as DkgConfig, Date.now(), resolveShutdownPolicy(undefined));

    const onChat = agent.onChat.mock.calls[0]![0] as OnChat;
    onChat(FORGED, PEER_ID, 'c', undefined, 'team');
    // A message the database already holds has a log line of its own.
    save.mockReturnValueOnce(false);
    onChat(FORGED, PEER_ID, 'c', undefined, 'team');
    onChat('Žiga: שלום 👩‍🔬', PEER_ID, 'c');

    const chat = [
      'CHAT IN  [16Uiu2HA...Abcd]: sent while it was off',
      `CHAT IN  [16Uiu2HA...Abcd] cg=team: ${LOGGED}`,
      `CHAT IN  [16Uiu2HA...Abcd] cg=team (deduped): ${LOGGED}`,
      'CHAT IN  [16Uiu2HA...Abcd]: Žiga: שלום 👩‍🔬',
    ];
    const from = (log: string) => {
      const lines = log.split('\n').map((line) => line.replace(/^\[[^\]]+\] /, ''));
      return lines.filter((line) => line.startsWith('CHAT IN'));
    };
    expect(from(fixture.stdoutLines.join('')).slice(0, 4)).toEqual(chat);
    await expect.poll(async () => from(await readFile(join(fixture.tempHome!, 'daemon.log'), 'utf8')).slice(0, 4)).toEqual(chat);
    expect(save.mock.calls.map(([message]) => message.text)).toEqual(['sent while it was off', FORGED, FORGED, 'Žiga: שלום 👩‍🔬']);
  } finally {
    const stop = process.listeners('SIGTERM').filter((fn) => !signals.includes(fn)).at(-1) as
      (() => Promise<void>) | undefined;
    await stop?.();
    closeDashboardDbFromAgentCreateArg(mocks.agentCreate.mock.calls[0]?.[0]);
  }
}, 60_000);
