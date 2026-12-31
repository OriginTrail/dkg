import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cancelPendingLocalAgentAttachJob,
  connectLocalAgentIntegrationFromUi,
  getLocalAgentIntegration,
  refreshLocalAgentIntegrationFromUi,
  updateLocalAgentIntegration,
} from '../src/daemon.js';
import { resumeOpenClawConnect } from '../src/daemon/openclaw-resume-connect.js';
import { inConfigSaveTurn } from '../src/config-saves.js';
import { loadConfig, saveConfig, type DkgConfig, type LocalAgentIntegrationConfig } from '../src/config.js';

const BRIDGE = 'http://127.0.0.1:9201';

let home: string;
let originalHome: string | undefined;

const configFile = () => join(home, 'config.json');
const onDisk = () => JSON.parse(readFileSync(configFile(), 'utf8')) as DkgConfig;

/** What a node holds that stopped while its Connect was waiting, in memory and in its config file. */
function makeConfig(openclaw: LocalAgentIntegrationConfig | null = {
  enabled: true,
  capabilities: { localChat: true },
  runtime: { status: 'connecting', ready: false, lastError: null },
}): DkgConfig {
  const config: DkgConfig = {
    name: 'test-node',
    apiPort: 9200,
    listenPort: 0,
    nodeRole: 'edge',
    ...(openclaw ? { localAgentIntegrations: { openclaw } } : {}),
  };
  writeFileSync(configFile(), JSON.stringify(config));
  return config;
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

function resume(config: DkgConfig, { adapterElected = true } = {}) {
  const lines: string[] = [];
  let job: Promise<void> | undefined;
  resumeOpenClawConnect(config, 'bridge-token', {
    verifyMemorySlot: () => adapterElected,
    log: (line) => lines.push(line),
    onAttachScheduled: (_id, scheduled) => { job = scheduled; },
  });
  return { lines, job };
}

const stored = (config: DkgConfig) => getLocalAgentIntegration(config, 'openclaw')!;

/** A Connect from the panel whose setup ends when `finishSetup` is called. */
function panelConnect(config: DkgConfig) {
  let finishSetup!: () => void;
  const setup = new Promise<void>((resolve) => { finishSetup = resolve; });
  const runSetup = vi.fn(() => setup);
  let job: Promise<void> | undefined;
  const connect = () => connectLocalAgentIntegrationFromUi(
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
      onAttachScheduled: (_id, scheduled) => { job = scheduled; },
    },
  );
  return { connect, runSetup, finishSetup, job: () => job };
}

describe('a node that restarts while it waits for OpenClaw', () => {
  beforeEach(() => {
    originalHome = process.env.DKG_HOME;
    home = mkdtempSync(join(tmpdir(), 'dkg-openclaw-resume-'));
    process.env.DKG_HOME = home;
    vi.useFakeTimers();
  });

  afterEach(async () => {
    cancelPendingLocalAgentAttachJob('openclaw');
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 0));
    vi.unstubAllGlobals();
    if (originalHome === undefined) delete process.env.DKG_HOME;
    else process.env.DKG_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('saves ready, with the transport, once the bridge answers', async () => {
    const config = makeConfig();
    const bridge = fakeBridge();
    const { lines, job } = resume(config);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(stored(config).status).toBe('connecting');

    bridge.up = true;
    await vi.advanceTimersByTimeAsync(2_000);
    await job;

    for (const current of [config, onDisk()]) {
      expect(stored(current).runtime).toMatchObject({ status: 'ready', ready: true, lastError: null });
      expect(stored(current).transport).toMatchObject({ bridgeUrl: BRIDGE, healthUrl: `${BRIDGE}/health` });
    }
    expect(lines).toEqual([
      'OpenClaw was still connecting when the node stopped. Waiting for it to answer.',
      'OpenClaw answered and is ready for chat.',
    ]);
    expect(bridge.fetch.mock.calls.every(([url]) => url === `${BRIDGE}/health`)).toBe(true);
  });

  it('saves why, and stays connecting, when the bridge never answers', async () => {
    const config = makeConfig();
    fakeBridge();
    const { lines, job } = resume(config);

    await vi.advanceTimersByTimeAsync(149_000);
    expect(stored(onDisk()).runtime.lastError).toBeNull();
    await vi.advanceTimersByTimeAsync(3_000);
    await job;

    for (const current of [config, onDisk()]) {
      expect(stored(current).runtime).toMatchObject({
        status: 'connecting',
        ready: false,
        lastError: 'connect ECONNREFUSED 127.0.0.1:9201',
      });
    }
    expect(lines.at(-1)).toBe('OpenClaw did not answer in time. The panel shows the reason.');
  });

  it.each([
    ['off, as after a first Connect that fails', undefined, false],
    ['on, with the address an earlier setup saved', { kind: 'openclaw-channel', bridgeUrl: BRIDGE }, true],
  ])('leaves an OpenClaw that the restart cut short %s, though its old bridge answers', async (_name, transport, enabled) => {
    const config = makeConfig({
      enabled: true,
      capabilities: { localChat: true },
      runtime: { status: 'connecting', ready: false, lastError: null },
      ...(transport ? { transport } : {}),
    });
    const bridge = fakeBridge();
    bridge.up = true;
    const { lines, job } = resume(config, { adapterElected: false });
    await job;

    for (const current of [config, onDisk()]) {
      expect(stored(current).enabled).toBe(enabled);
      expect(stored(current).transport?.bridgeUrl).toBe(transport?.bridgeUrl);
      expect(stored(current).runtime).toMatchObject({
        status: 'error',
        ready: false,
        lastError: 'The node restarted before OpenClaw was set up. Press Connect again.',
      });
    }
    expect(bridge.fetch).not.toHaveBeenCalled();
    expect(lines).toEqual([
      'OpenClaw was still connecting when the node stopped, and is not set up. Press Connect again.',
    ]);
  });

  it('saves nothing over a Disconnect made during the wait', async () => {
    const config = makeConfig();
    const bridge = fakeBridge();
    const { lines, job } = resume(config);
    await vi.advanceTimersByTimeAsync(5_000);

    // What the Disconnect route does, in this order.
    cancelPendingLocalAgentAttachJob('openclaw');
    updateLocalAgentIntegration(config, 'openclaw', { enabled: false, runtime: { status: 'disconnected' } });
    await saveConfig(config);
    const saved = readFileSync(configFile(), 'utf8');
    bridge.up = true;
    await vi.advanceTimersByTimeAsync(200_000);
    await job;

    expect(stored(config)).toMatchObject({ enabled: false, status: 'disconnected' });
    expect(readFileSync(configFile(), 'utf8')).toBe(saved);
    expect(lines.at(-1)).toBe('Stopped waiting for OpenClaw. Nothing was saved.');
  });

  it('keeps a setting that a command saved during the wait', async () => {
    const config = makeConfig();
    const bridge = fakeBridge();
    const { job } = resume(config);
    await vi.advanceTimersByTimeAsync(5_000);

    // `dkg publisher disable` runs in a process of its own: the node's copy of the config does not see it.
    const file = await loadConfig();
    await saveConfig({ ...file, publisher: { enabled: false } });
    bridge.up = true;
    await vi.advanceTimersByTimeAsync(2_000);
    await job;

    expect(onDisk().publisher).toEqual({ enabled: false });
    expect(stored(onDisk()).status).toBe('ready');
  });

  it('writes after a save of the node that is under way, and keeps what that one saved', async () => {
    vi.useRealTimers();
    const config = makeConfig();
    fakeBridge().up = true;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const underWay = inConfigSaveTurn(async () => {
      const file = onDisk();
      await held;
      writeFileSync(configFile(), JSON.stringify({ ...file, publisher: { enabled: false } }));
    });

    const { job } = resume(config);
    await new Promise((resolve) => setTimeout(resolve, 200));
    release();
    await Promise.all([underWay, job]);

    expect(onDisk().publisher).toEqual({ enabled: false });
    expect(stored(onDisk()).status).toBe('ready');
  });

  it.each([
    ['disabled', { openclaw: { enabled: false, runtime: { status: 'disconnected' as const } } }],
    ['removed', {}],
  ])('writes nothing when OpenClaw was %s in the file during the wait', async (_name, integrations) => {
    const config = makeConfig();
    const bridge = fakeBridge();
    const { lines, job } = resume(config);
    await vi.advanceTimersByTimeAsync(5_000);

    writeFileSync(configFile(), JSON.stringify({ name: 'test-node', localAgentIntegrations: integrations }));
    const saved = readFileSync(configFile(), 'utf8');
    bridge.up = true;
    await vi.advanceTimersByTimeAsync(2_000);
    await job;

    expect(readFileSync(configFile(), 'utf8')).toBe(saved);
    expect(lines.at(-1)).toBe('OpenClaw is no longer enabled in the config file, so nothing was saved there.');
  });

  it('reports a config file it cannot read, without quoting it, instead of rejecting', async () => {
    const config = makeConfig();
    const bridge = fakeBridge();
    const { lines, job } = resume(config);
    await vi.advanceTimersByTimeAsync(5_000);

    writeFileSync(configFile(), '{"apiKey": secret-value');
    bridge.up = true;
    await vi.advanceTimersByTimeAsync(2_000);

    await expect(job).resolves.toBeUndefined();
    expect(stored(config).status).toBe('ready');
    expect(lines.at(-1)).toBe('Could not save how the wait for OpenClaw ended: the config file cannot be read');
    expect(readFileSync(configFile(), 'utf8')).toBe('{"apiKey": secret-value');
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

    const panel = panelConnect(config);
    const { notice } = await panel.connect();
    panel.finishSetup();
    await vi.advanceTimersByTimeAsync(200_000);
    await panel.job();
    await resumed.job;

    expect(notice).toMatch(/^OpenClaw attach started/);
    expect(panel.runSetup).toHaveBeenCalledTimes(1);
    expect(stored(config).status).toBe('ready');
    expect(resumed.lines.at(-1)).toBe('Stopped waiting for OpenClaw. Nothing was saved.');
    expect(stored(onDisk()).status).toBe('connecting');
  });

  it('leaves a Connect that came first in charge, and a second Connect joins it', async () => {
    const config = makeConfig();
    const bridge = fakeBridge();
    const panel = panelConnect(config);
    await panel.connect();

    const resumed = resume(config);
    const { notice } = await panel.connect();
    panel.finishSetup();
    await vi.advanceTimersByTimeAsync(200_000);
    await panel.job();

    expect(notice).toMatch(/^OpenClaw attach is already in progress/);
    expect(panel.runSetup).toHaveBeenCalledTimes(1);
    expect(resumed.lines).toEqual([]);
    expect(bridge.fetch).not.toHaveBeenCalled();
    expect(stored(config).status).toBe('ready');
  });

  it('probes nothing in any other saved state', async () => {
    const runtime = (status: 'ready' | 'error' | 'degraded' | 'configured' | 'disconnected') =>
      ({ status, ready: status === 'ready', lastError: null });
    const connecting = { status: 'connecting' as const, ready: false, lastError: null };
    const others: Array<[string, () => DkgConfig]> = [
      ['ready', () => makeConfig({ enabled: true, runtime: runtime('ready') })],
      ['error', () => makeConfig({ enabled: true, runtime: runtime('error') })],
      ['degraded', () => makeConfig({ enabled: true, runtime: runtime('degraded') })],
      ['configured', () => makeConfig({ enabled: true, runtime: runtime('configured') })],
      ['disconnected', () => makeConfig({ enabled: false, runtime: runtime('disconnected') })],
      ['disabled while connecting', () => makeConfig({ enabled: false, runtime: connecting })],
      ['no OpenClaw', () => makeConfig(null)],
      ['another integration connecting', () => ({
        ...makeConfig(null),
        localAgentIntegrations: { hermes: { enabled: true, runtime: connecting } },
      })],
    ];
    const bridge = fakeBridge();
    bridge.up = true;

    for (const [name, make] of others) {
      const config = make();
      const before = structuredClone(config);
      const { lines, job } = resume(config);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(job, name).toBeUndefined();
      expect(lines, name).toEqual([]);
      expect(config, name).toEqual(before);
    }
    expect(bridge.fetch).not.toHaveBeenCalled();

    // The same call does probe for the one state it is for.
    await resume(makeConfig()).job;
    expect(bridge.fetch).toHaveBeenCalledTimes(1);
  });
});
