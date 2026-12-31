/**
 * What a node says about auto-update is what its updater does: the real
 * `runDaemonInner` on a fake agent, asked through its own HTTP server and read
 * from the options of its log exporter. No update check and no log line leaves
 * the test: the checks and the exporter are replaced.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resolveShutdownPolicy } from '../src/daemon/shutdown-policy.js';
import { daemonState } from '../src/daemon/state.js';
import type { DkgConfig } from '../src/config.js';
import { createFakeDaemonAgent } from './_helpers/daemon-boot-doubles.js';
import {
  closeDashboardDbFromAgentCreateArg,
  daemonWiringMocks as mocks,
  installDaemonLifecycleWiringFixture,
  runDaemonInner,
} from './helpers/daemon-lifecycle-wiring.js';

interface ExporterOptions { autoUpdate: boolean; versionStatus: () => string }
const exporters = vi.hoisted(() => ({ created: [] as unknown[] }));
vi.mock('@origintrail-official/dkg-node-ui', async original => ({
  ...await original<typeof import('@origintrail-official/dkg-node-ui')>(),
  initTelemetry: async () => {},
  shutdownTelemetry: async () => {},
  LogPushWorker: class {
    constructor(options: unknown) { exporters.created.push(options); }
    start() {}
    stop() {}
    push() {}
  },
}));
vi.mock('../src/daemon/auto-update.js', async original => ({
  ...await original<typeof import('../src/daemon/auto-update.js')>(),
  checkForNpmVersionUpdate: async () => ({ status: 'error' }),
  checkForNewCommitWithStatus: async () => ({ status: 'error' }),
}));
vi.mock('../src/vector-store.js', async original => ({
  ...await original<typeof import('../src/vector-store.js')>(), VectorStore: class {},
}));

const fixture = installDaemonLifecycleWiringFixture();
let signals: NodeJS.SignalsListener[] = [];

beforeEach(async () => {
  exporters.created.length = 0;
  daemonState.standaloneCache = null;
  Object.assign(daemonState.lastUpdateCheck, { checkedAt: 0, upToDate: true, channelTargetMissing: false });
  signals = process.listeners('SIGTERM') as NodeJS.SignalsListener[];
  const http = await vi.importActual<typeof import('node:http')>('node:http');
  mocks.createServer.mockImplementation(http.createServer);
  const agent = createFakeDaemonAgent({ libp2p: { getConnections: () => [] } });
  Object.assign(agent.node, { getRelayStats: () => null });
  Object.assign(agent.eventBus, { off: vi.fn() });
  Object.assign(agent, {
    publisher: { getIdentityId: () => 0n },
    getSyncContextGraphIds: () => [],
    resolveAgentAddress: () => '0x00000000000000000000000000000000000000a1',
  });
  mocks.agentCreate.mockResolvedValue(agent);
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
});

afterEach(async () => {
  const stop = process.listeners('SIGTERM').filter(fn => !signals.includes(fn as NodeJS.SignalsListener)).at(-1) as
    (() => Promise<void>) | undefined;
  await stop?.();
  closeDashboardDbFromAgentCreateArg(mocks.agentCreate.mock.calls[0]?.[0]);
  daemonState.standaloneCache = null;
  daemonState.autoUpdateEnabled = false;
});

/** Boot a node with this auto-update config and collect what it says about it. */
async function reported(autoUpdate: DkgConfig['autoUpdate'], networkAutoUpdate: unknown) {
  // Only the testnet has a syslog endpoint, so only there does the log exporter start.
  mocks.loadNetworkConfig.mockResolvedValue({
    networkName: 'Updater report testnet', genesisId: 'gnosis-mainnet', genesisVersion: 1, relays: [], defaultNodeRole: 'edge',
    ...(networkAutoUpdate ? { autoUpdate: networkAutoUpdate } : {}),
  });
  await runDaemonInner(true, {
    name: 'auto-update-status-test', networkConfig: 'mainnet-gnosis', nodeRole: 'edge', listenPort: 0, apiPort: 0,
    auth: { enabled: false }, promoteQueue: { enabled: false }, publisher: { enabled: false },
    telemetry: { enabled: true, metrics: { collectionEnabled: false } },
    chain: { type: 'evm', rpcUrl: 'http://127.0.0.1:1', chainId: 'evm:100', hubAddress: '0x1111111111111111111111111111111111111111' },
    ...(autoUpdate ? { autoUpdate } : {}),
  } as DkgConfig, Date.now(), resolveShutdownPolicy(undefined));

  const port = Number(await readFile(join(fixture.tempHome!, 'api.port'), 'utf8'));
  const get = async (path: string) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`);
    expect(response.status).toBe(200);
    return await response.json() as Record<string, unknown>;
  };
  const status = (await get('/api/status')).autoUpdate;
  const info = (await get('/api/info')).autoUpdate;
  expect(exporters.created).toHaveLength(1);
  const exporter = exporters.created[0] as ExporterOptions;
  return {
    log: fixture.stdoutLines.find(line => line.includes('Auto-update')) ?? '',
    status,
    info,
    telemetry: exporter.autoUpdate,
    versionStatus: exporter.versionStatus(),
  };
}

const NETWORK_ON = { enabled: true, repo: 'OriginTrail/dkg', branch: 'main', checkIntervalMinutes: 5 };

it.each([
  { name: 'npm, no local `enabled`: the network default turns it on',
    local: { source: 'npm' as const }, network: NETWORK_ON,
    log: 'Auto-update (npm): enabled', applies: true },
  { name: 'git, no local `enabled`: the network default turns it on',
    local: { source: 'git' as const }, network: NETWORK_ON,
    log: 'Auto-update (git): enabled', applies: true },
  { name: 'monorepo checkout with `enabled: true`: the updater is skipped',
    local: { source: 'monorepo' as const, enabled: true }, network: NETWORK_ON,
    log: 'Auto-update: skipped', applies: false },
  { name: 'npm, no `enabled` anywhere: versions are checked, nothing is installed',
    local: { source: 'npm' as const }, network: undefined,
    log: 'Auto-update (npm): disabled — version check only', applies: false },
])('reports what the updater does: $name', async ({ local, network, log, applies }) => {
  const said = await reported(local, network);
  expect(said.log).toContain(log);
  expect(said).toMatchObject({
    status: applies,
    info: applies,
    telemetry: applies,
    versionStatus: applies ? 'unknown' : 'disabled',
  });
}, 30_000);
