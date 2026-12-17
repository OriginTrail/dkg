import { resolveRelayServer } from '@origintrail-official/dkg-core';
import type { DkgConfig } from '../config.js';

export function daemonRelayEnabled(
  nodeRole: DkgConfig['nodeRole'],
  config: Pick<DkgConfig, 'enableRelayServer' | 'relayCapable'>,
): boolean {
  const enabled = resolveRelayServer({ nodeRole, enableRelayServer: config.enableRelayServer });
  if (config.enableRelayServer === false && config.relayCapable === true) {
    throw new Error('relayCapable requires an enabled relay server. Set relayCapable to false to withdraw the registry hint.');
  }
  return enabled;
}

/** The stats route distinguishes disabled from enabled but not yet ready. */
export function relayStatsForNode<T>(enabled: boolean, node: { getRelayStats(): T }) {
  return enabled ? () => node.getRelayStats() : undefined;
}
