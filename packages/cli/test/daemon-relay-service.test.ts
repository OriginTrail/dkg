import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { DKGAgentConfig } from '@origintrail-official/dkg-agent';
import { openDaemonCheckpointAgent } from '../src/daemon/public-checkpoint-agent.js';
import type { DaemonPublicCheckpointConfig } from '../src/daemon/public-checkpoint-config.js';
import { daemonRelayEnabled, relayStatsForNode } from '../src/daemon/relay-service.js';

const checkpoint = vi.hoisted(() => {
  const preparing = {
    start: vi.fn(async () => {}),
    stop: vi.fn(async () => {}),
    preparePublicCheckpointHandoff: vi.fn(async () => ({ native: {} })),
  };
  return { preparing, create: vi.fn(async (_config: object) => preparing), openFresh: vi.fn(async (_options: object) => ({})) };
});
vi.mock('@origintrail-official/dkg-agent', () => ({
  DKGAgent: { create: checkpoint.create },
  openFreshPublicCheckpointEdge: checkpoint.openFresh,
  openResumablePublicCheckpointEdge: vi.fn(),
  normalizePublicSnapshotSyncOptions: vi.fn(),
}));
vi.mock('@origintrail-official/dkg-storage', () => ({ OxigraphStore: class {} }));

it('keeps role defaults, accepts both overrides and rejects conflicting registry hints', () => {
  expect(daemonRelayEnabled('edge', {})).toBe(false);
  expect(daemonRelayEnabled('core', {})).toBe(true);
  expect(daemonRelayEnabled('edge', { enableRelayServer: true })).toBe(true);
  expect(daemonRelayEnabled('core', { enableRelayServer: false, relayCapable: false })).toBe(false);
  expect(() => daemonRelayEnabled('core', { enableRelayServer: false, relayCapable: true }))
    .toThrow(/relayCapable requires an enabled relay server/);
});

it('provides live relay stats only for a serving node, even after readiness changes', () => {
  const node = { getRelayStats: vi.fn<() => number | undefined>().mockReturnValueOnce(undefined).mockReturnValue(9) };
  expect(relayStatsForNode(false, node)).toBeUndefined();
  const stats = relayStatsForNode(true, node);
  expect(node.getRelayStats).not.toHaveBeenCalled();
  expect(stats?.()).toBeUndefined();
  expect(stats?.()).toBe(9);
});

it('treats null as unset and warns once before using the role default for other values', () => {
  const warn = vi.fn();
  expect(daemonRelayEnabled('core', { enableRelayServer: null as unknown as boolean }, warn)).toBe(true);
  expect(daemonRelayEnabled('edge', { enableRelayServer: null as unknown as boolean }, warn)).toBe(false);
  expect(warn).not.toHaveBeenCalled();
  // Only a real `false` conflicts with the registry hint; an invalid value keeps the Core serving.
  expect(daemonRelayEnabled('core', { enableRelayServer: 'false' as unknown as boolean, relayCapable: true }, warn)).toBe(true);
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0]?.[0]).toMatch(/^enableRelayServer must be true or false, got "false"; using the core default/);
  expect(daemonRelayEnabled(undefined, { enableRelayServer: 'true' as unknown as boolean }, warn)).toBe(false);
  expect(warn).toHaveBeenCalledTimes(2);
});

it('never serves relay from the temporary agent that prepares a checkpoint', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dkg-checkpoint-relay-'));
  try {
    const config = { dataDir: home, nodeRole: 'edge', enableRelayServer: true, chainConfig: {} } as unknown as DKGAgentConfig;
    const spec = { source: {}, runtime: {} } as unknown as DaemonPublicCheckpointConfig;
    await openDaemonCheckpointAgent(config, spec, 'fresh', new AbortController().signal);
    expect(checkpoint.create).toHaveBeenCalledWith(expect.objectContaining({ enableRelayServer: false }));
    expect(checkpoint.preparing.stop).toHaveBeenCalled();
    // The final checkpoint edge is the daemon's own agent and keeps the operator's setting.
    expect(checkpoint.openFresh).toHaveBeenCalledWith(
      expect.objectContaining({ config: expect.objectContaining({ enableRelayServer: true }) }),
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
