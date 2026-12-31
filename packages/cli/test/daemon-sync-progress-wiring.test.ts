/**
 * The real `runDaemonInner` writes the `sync_progress` line with the number that its agent gives at each tick and what
 * the node has counted since the last one, and asks the agent no more once it shuts down. A callback that is wired wrongly would make a stuck node look
 * like a quiet one: the line is left out when nothing recovers, and a read that throws is skipped.
 */
import { expect, it, vi } from 'vitest';
import { syncProgressUsage } from '@origintrail-official/dkg-core';
import { resolveShutdownPolicy } from '../src/daemon/shutdown-policy.js';
import { SYNC_PROGRESS_LOG_INTERVAL_MS } from '../src/daemon/sync-progress-log.js';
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

it('logs how many graphs the agent recovers at each tick, until the daemon shuts down', async () => {
  const signals = process.listeners('SIGTERM');
  const countRecoveringContextGraphs = vi.fn(() => 1);
  mocks.agentCreate.mockResolvedValue({ ...createFakeDaemonAgent(), countRecoveringContextGraphs });
  mocks.loadNetworkConfig.mockResolvedValue({
    networkName: 'sync progress test', genesisId: 'gnosis-mainnet', genesisVersion: 1, relays: [], defaultNodeRole: 'edge',
  });
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const stop = async () => {
    const shutdown = process.listeners('SIGTERM').filter((fn) => !signals.includes(fn)).at(-1) as (() => Promise<void>) | undefined;
    await shutdown?.();
  };
  // The daemon has been starting for an hour, as far as it knows.
  const startedAt = Date.now() - 3_600_000;
  // Only the timers that repeat: start and shutdown wait on the others.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  try {
    await runDaemonInner(true, {
      name: 'sync-progress-test', networkConfig: 'mainnet-gnosis', nodeRole: 'edge', listenPort: 0, apiPort: 0,
      auth: { enabled: false }, promoteQueue: { enabled: false }, publisher: { enabled: false },
      telemetry: { enabled: false, metrics: { collectionEnabled: false } },
      autoUpdate: { enabled: false, source: 'monorepo' },
      chain: {
        type: 'evm', rpcUrl: 'http://127.0.0.1:1', chainId: 'evm:100',
        hubAddress: '0x1111111111111111111111111111111111111111',
      },
    } as DkgConfig, startedAt, resolveShutdownPolicy(undefined));
    syncProgressUsage.reset();

    /** What each line so far says of the graphs that recover, the assets stored and the graphs these are of. */
    const logged = () => [...fixture.stdoutLines.join('').matchAll(/sync_progress .*graphs_recovering=(\d+) graphs_reached=0 assets_stored=(\d+) stored_graphs=(\d+) /g)]
      .map(([, ...counts]) => counts.join(' '));
    const tick = () => { vi.advanceTimersByTime(SYNC_PROGRESS_LOG_INTERVAL_MS); };
    expect(countRecoveringContextGraphs).not.toHaveBeenCalled();
    // The one that the sync counts with, wherever it runs in this process.
    syncProgressUsage.recordAssetStored('a-graph');
    tick();
    expect(logged()).toEqual(['1 1 1']);
    // One graph fails again and again and stores nothing: the line is the only sign of it.
    tick();
    expect(logged()).toEqual(['1 1 1', '1 0 0']);
    countRecoveringContextGraphs.mockReturnValue(0);
    tick();
    expect(logged()).toEqual(['1 1 1', '1 0 0', '0 0 0']);
    // The clock is real here: only the first line covers the start.
    const seconds = [...fixture.stdoutLines.join('').matchAll(/sync_progress interval_s=(\d+) /g)].map(([, count]) => Number(count));
    expect(seconds[0]).toBeGreaterThanOrEqual(3_600);
    expect(seconds[1]).toBeLessThan(3_600);

    countRecoveringContextGraphs.mockReturnValue(1).mockClear();
    await stop();
    tick();
    expect(countRecoveringContextGraphs).not.toHaveBeenCalled();
    expect(logged()).toHaveLength(3);
  } finally {
    await stop();
    closeDashboardDbFromAgentCreateArg(mocks.agentCreate.mock.calls[0]?.[0]);
  }
}, 60_000);
