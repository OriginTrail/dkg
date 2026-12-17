import { resolveRelayServer } from '@origintrail-official/dkg-core';
import type { DkgConfig } from '../config.js';

/** A value that is not a boolean is reported through `warn` and keeps the role default. */
export function daemonRelayEnabled(
  nodeRole: DkgConfig['nodeRole'] | undefined,
  config: Pick<DkgConfig, 'enableRelayServer' | 'relayCapable'>,
  warn?: (message: string) => void,
): boolean {
  const enabled = resolveRelayServer({ nodeRole, enableRelayServer: config.enableRelayServer }, warn);
  if (config.enableRelayServer === false && config.relayCapable === true) {
    throw new Error('relayCapable requires an enabled relay server. Set relayCapable to false to withdraw the registry hint.');
  }
  return enabled;
}

/** The stats route distinguishes disabled from enabled but not yet ready. */
export function relayStatsForNode<T>(enabled: boolean, node: { getRelayStats(): T }) {
  return enabled ? () => node.getRelayStats() : undefined;
}
