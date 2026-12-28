/**
 * A started node takes up the wait for OpenClaw that its restart cut short: the
 * real `runDaemonInner`, up to its API listening, against a fake agent and a
 * small HTTP server in the place of the OpenClaw bridge.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { cancelPending, scheduleAttachJob } from '../src/daemon/local-agent-attach-jobs.js';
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

it('saves ready for an OpenClaw that was still connecting when the node stopped', async () => {
  const http = await vi.importActual<typeof import('node:http')>('node:http');
  // It does not answer until the node has started.
  let bridgeUp = false;
  const bridge = http.createServer((_req, res) => {
    res.statusCode = bridgeUp ? 200 : 503;
    res.end(JSON.stringify({ ok: bridgeUp }));
  });
  await new Promise<void>((resolve) => bridge.listen(0, '127.0.0.1', resolve));
  const bridgeUrl = `http://127.0.0.1:${(bridge.address() as AddressInfo).port}`;
  const signals = process.listeners('SIGTERM');
  mocks.agentCreate.mockResolvedValue(createFakeDaemonAgent());
  mocks.loadNetworkConfig.mockResolvedValue({
    networkName: 'OpenClaw resume test', genesisId: 'gnosis-mainnet', genesisVersion: 1,
    relays: [], defaultNodeRole: 'edge',
  });
  vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  // Auth stays on, so the node has the token the bridge probe sends.
  const config = {
    name: 'openclaw-resume-test', networkConfig: 'mainnet-gnosis', nodeRole: 'edge', listenPort: 0, apiPort: 0,
    promoteQueue: { enabled: false }, publisher: { enabled: false },
    telemetry: { enabled: false, metrics: { collectionEnabled: false } },
    autoUpdate: { enabled: false, source: 'monorepo' },
    chain: {
      type: 'evm', rpcUrl: 'http://127.0.0.1:1', chainId: 'evm:100',
      hubAddress: '0x1111111111111111111111111111111111111111',
    },
    localAgentIntegrations: {
      openclaw: {
        enabled: true,
        transport: { kind: 'openclaw-channel', bridgeUrl },
        runtime: { status: 'connecting', ready: false, lastError: null },
      },
    },
  } as DkgConfig;

  // The node's config file, and an OpenClaw that uses the adapter, as a finished setup leaves them.
  await writeFile(join(fixture.tempHome!, 'config.json'), JSON.stringify(config));
  const openclawHome = join(fixture.tempHome!, 'openclaw');
  await mkdir(openclawHome);
  await writeFile(join(openclawHome, 'openclaw.json'), JSON.stringify({ plugins: { slots: { memory: 'adapter-openclaw' } } }));
  const originalOpenclawHome = process.env.OPENCLAW_HOME;
  process.env.OPENCLAW_HOME = openclawHome;

  try {
    await runDaemonInner(true, config, Date.now(), resolveShutdownPolicy(undefined));
    bridgeUp = true;

    await expect.poll(async () => {
      const saved = await readFile(join(fixture.tempHome!, 'config.json'), 'utf8').catch(() => '{}');
      return JSON.parse(saved).localAgentIntegrations?.openclaw?.runtime?.status;
    }, { timeout: 15_000 }).toBe('ready');
    const log = fixture.stdoutLines.join('');
    expect(log.indexOf('OpenClaw was still connecting')).toBeGreaterThan(log.indexOf('API listening on'));
    expect(log).toContain('OpenClaw answered and is ready for chat.');
  } finally {
    // End the wait while the test still owns the node's home: asking for a job that gives way joins a pending one.
    const { job } = scheduleAttachJob('openclaw', async () => {}, undefined, { yields: true });
    cancelPending('openclaw');
    await job;
    if (originalOpenclawHome === undefined) delete process.env.OPENCLAW_HOME;
    else process.env.OPENCLAW_HOME = originalOpenclawHome;
    const stop = process.listeners('SIGTERM').filter((fn) => !signals.includes(fn)).at(-1) as
      (() => Promise<void>) | undefined;
    await stop?.();
    closeDashboardDbFromAgentCreateArg(mocks.agentCreate.mock.calls[0]?.[0]);
    await new Promise((resolve) => bridge.close(resolve));
  }
}, 60_000);
