import { expect, it, vi } from 'vitest';
import { daemonRelayEnabled, relayStatsForNode } from '../src/daemon/relay-service.js';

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
