import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cancelPendingLocalAgentAttachJob,
  connectLocalAgentIntegrationFromUi,
  getLocalAgentIntegration,
  refreshLocalAgentIntegrationFromUi,
  updateLocalAgentIntegration,
} from '../src/daemon.js';
import { resumeOpenClawConnect } from '../src/daemon/openclaw-resume-connect.js';
import type { DkgConfig, LocalAgentIntegrationConfig } from '../src/config.js';

const BRIDGE = 'http://127.0.0.1:9201';

/** What a node holds that stopped while its Connect was waiting. */
function makeConfig(openclaw: LocalAgentIntegrationConfig | null = {
  enabled: true,
  capabilities: { localChat: true },
  runtime: { status: 'connecting', ready: false, lastError: null },
}): DkgConfig {
  return {
    name: 'test-node',
    apiPort: 9200,
    listenPort: 0,
    nodeRole: 'edge',
    ...(openclaw ? { localAgentIntegrations: { openclaw } } : {}),
  };
}

/** Stands in for the OpenClaw bridge: nothing answers until `up` is set. */
function fakeBridge() {
  const bridge = {
    up: false,
    fetch: vi.fn(async (_url: string) => {
      if (!bridge.up) throw new Error('connect ECONNREFUSED 127.0.0.1:9201');
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }),
  };
  vi.stubGlobal('fetch', bridge.fetch);
  return bridge;
}

function resume(config: DkgConfig) {
  const lines: string[] = [];
  const saved: unknown[] = [];
  let job: Promise<void> | undefined;
  resumeOpenClawConnect(config, 'bridge-token', {
    saveConfig: async (current) => {
      saved.push(structuredClone(current.localAgentIntegrations?.openclaw?.runtime));
    },
    log: (line) => lines.push(line),
    onAttachScheduled: (_id, scheduled) => { job = scheduled; },
  });
  return { lines, saved, job };
}

const stored = (config: DkgConfig) => getLocalAgentIntegration(config, 'openclaw')!;

describe('a node that restarts while it waits for OpenClaw', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    cancelPendingLocalAgentAttachJob('openclaw');
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('saves ready, with the transport, once the bridge answers', async () => {
    const config = makeConfig();
    const bridge = fakeBridge();
    const { lines, saved, job } = resume(config);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(stored(config).status).toBe('connecting');
    expect(saved).toEqual([]);

    bridge.up = true;
    await vi.advanceTimersByTimeAsync(2_000);
    await job;

    expect(stored(config).status).toBe('ready');
    expect(stored(config).runtime).toMatchObject({ ready: true, lastError: null });
    expect(stored(config).transport).toMatchObject({ bridgeUrl: BRIDGE, healthUrl: `${BRIDGE}/health` });
    expect(saved).toEqual([expect.objectContaining({ status: 'ready' })]);
    expect(lines).toEqual([
      'OpenClaw was still connecting when the node stopped. Waiting for it to answer.',
      'OpenClaw answered and is ready for chat.',
    ]);
    expect(bridge.fetch.mock.calls.every(([url]) => url === `${BRIDGE}/health`)).toBe(true);
  });

  it('saves why, and stays connecting, when the bridge never answers', async () => {
    const config = makeConfig();
    fakeBridge();
    const { lines, saved, job } = resume(config);

    await vi.advanceTimersByTimeAsync(149_000);
    expect(saved).toEqual([]);
    await vi.advanceTimersByTimeAsync(3_000);
    await job;

    expect(stored(config).status).toBe('connecting');
    expect(stored(config).runtime).toMatchObject({
      ready: false,
      lastError: 'connect ECONNREFUSED 127.0.0.1:9201',
    });
    expect(saved).toHaveLength(1);
    expect(lines.at(-1)).toBe('OpenClaw did not answer in time. The panel shows the reason.');
  });

  it('saves nothing over a Disconnect made during the wait', async () => {
    const config = makeConfig();
    const bridge = fakeBridge();
    const { saved, job } = resume(config);
    await vi.advanceTimersByTimeAsync(5_000);

    // What the Disconnect route does, in this order.
    cancelPendingLocalAgentAttachJob('openclaw');
    updateLocalAgentIntegration(config, 'openclaw', { enabled: false, runtime: { status: 'disconnected' } });
    bridge.up = true;
    await vi.advanceTimersByTimeAsync(200_000);
    await job;

    expect(job).toBeDefined();
    expect(stored(config).status).toBe('disconnected');
    expect(stored(config).enabled).toBe(false);
    expect(saved).toEqual([]);
  });

  it('leaves the status to the end of the wait when Refresh is chosen meanwhile', async () => {
    const config = makeConfig();
    fakeBridge();
    const { job } = resume(config);
    await vi.advanceTimersByTimeAsync(5_000);

    await refreshLocalAgentIntegrationFromUi(config, 'openclaw', 'bridge-token');

    expect(job).toBeDefined();
    expect(stored(config).runtime).toMatchObject({ status: 'connecting', lastError: null });
  });

  it('gives way to a new Connect, which runs the setup again', async () => {
    const config = makeConfig();
    fakeBridge();
    const resumed = resume(config);
    await vi.advanceTimersByTimeAsync(5_000);

    const runSetup = vi.fn(async () => {});
    let connectJob: Promise<void> | undefined;
    const { notice } = await connectLocalAgentIntegrationFromUi(
      config,
      { id: 'openclaw', metadata: { source: 'node-ui' } },
      'bridge-token',
      {
        runSetup,
        verifyMemorySlot: () => true,
        probeHealth: async () => ({ ok: false, error: 'bridge offline' }),
        restartGateway: async () => {},
        waitForReady: async () => ({ ok: true, target: 'bridge' }),
        saveConfig: async () => {},
        onAttachScheduled: (_id, scheduled) => { connectJob = scheduled; },
      },
    );
    await vi.advanceTimersByTimeAsync(200_000);
    await connectJob;
    await resumed.job;

    expect(notice).toMatch(/^OpenClaw attach started/);
    expect(runSetup).toHaveBeenCalledTimes(1);
    expect(stored(config).status).toBe('ready');
    expect(resumed.saved).toEqual([]);
  });

  it('probes nothing in any other saved state', async () => {
    const runtime = (status: 'ready' | 'error' | 'degraded' | 'configured' | 'disconnected') =>
      ({ status, ready: status === 'ready', lastError: null });
    const others: Array<[string, DkgConfig]> = [
      ['ready', makeConfig({ enabled: true, runtime: runtime('ready') })],
      ['error', makeConfig({ enabled: true, runtime: runtime('error') })],
      ['degraded', makeConfig({ enabled: true, runtime: runtime('degraded') })],
      ['configured', makeConfig({ enabled: true, runtime: runtime('configured') })],
      ['disconnected', makeConfig({ enabled: false, runtime: runtime('disconnected') })],
      ['disabled while connecting', makeConfig({
        enabled: false,
        runtime: { status: 'connecting', ready: false, lastError: null },
      })],
      ['no OpenClaw', makeConfig(null)],
      ['another integration connecting', {
        ...makeConfig(),
        localAgentIntegrations: {
          hermes: { enabled: true, runtime: { status: 'connecting', ready: false, lastError: null } },
        },
      }],
    ];
    const bridge = fakeBridge();
    bridge.up = true;

    for (const [name, config] of others) {
      const before = structuredClone(config);
      const { lines, saved, job } = resume(config);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(job, name).toBeUndefined();
      expect(lines, name).toEqual([]);
      expect(saved, name).toEqual([]);
      expect(config, name).toEqual(before);
    }
    expect(bridge.fetch).not.toHaveBeenCalled();

    // The same call does probe for the one state it is for.
    await resume(makeConfig()).job;
    expect(bridge.fetch).toHaveBeenCalledTimes(1);
  });

  it('reports a save that fails instead of rejecting', async () => {
    const config = makeConfig();
    fakeBridge().up = true;
    const lines: string[] = [];
    let job: Promise<void> | undefined;
    resumeOpenClawConnect(config, 'bridge-token', {
      saveConfig: async () => { throw new Error('disk full'); },
      log: (line) => lines.push(line),
      onAttachScheduled: (_id, scheduled) => { job = scheduled; },
    });

    await expect(job).resolves.toBeUndefined();
    expect(lines.at(-1)).toBe('Could not save how the wait for OpenClaw ended: disk full');
  });
});
