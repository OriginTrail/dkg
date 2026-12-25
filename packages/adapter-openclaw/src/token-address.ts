/**
 * A local node's token is only used for that node. The `auth.token` of a node
 * home is read for a daemon on this computer (dkg-core's `isThisComputer`), or at
 * the `apiHost` and port that the home's `config.json` names. For a daemon at any
 * other address, set `dkgHome` next to `daemonUrl`, in the same place in the
 * adapter's config, to a folder that holds only that node's `auth.token`.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dkgHomeDir, isThisComputer, loadAuthTokenSync } from '@origintrail-official/dkg-core';

export function mayUseHomeToken(daemonUrl: string, dkgHome: string = dkgHomeDir()): boolean {
  if (isThisComputer(daemonUrl)) return true;
  try {
    const { protocol, hostname, port } = new URL(daemonUrl);
    const { apiHost, apiPort = 9200 } = JSON.parse(readFileSync(join(dkgHome, 'config.json'), 'utf-8'));
    if (!apiHost) return false;
    const named = new URL(`http://${apiHost.includes(':') ? `[${apiHost}]` : apiHost}:${apiPort}`);
    return protocol === named.protocol && hostname === named.hostname && port === named.port;
  } catch {
    return false;
  }
}

/** The configured `dkgHome`, if it was set together with the `daemonUrl` in use (see openclaw-config.ts). */
export const homeSetWithAddress = (config: { dkgHome?: string; dkgHomeApart?: boolean }): string | undefined =>
  config.dkgHomeApart ? undefined : config.dkgHome;

/**
 * The token of that home, which goes to the `daemonUrl` whatever its address. Not
 * for a node's own home (it has a config file), whose token stays with that node:
 * a user may have changed the address alone. `mayUseHomeToken` decides about it.
 */
export const tokenOfConfiguredHome = (config: { dkgHome?: string; dkgHomeApart?: boolean }): string | undefined => {
  const home = homeSetWithAddress(config);
  if (!home || existsSync(join(home, 'config.json')) || existsSync(join(home, 'config.yaml'))) return undefined;
  return loadAuthTokenSync(home);
};

/** What to set when a node home has a token that is not for `daemonUrl`; undefined when nothing is held back. */
export function heldBackTokenNote(daemonUrl: string, dkgHome?: string): string | undefined {
  if (mayUseHomeToken(daemonUrl, dkgHome) || !loadAuthTokenSync(dkgHome)) return undefined;
  return `No token was sent to ${daemonUrl}: the token of a local node home is only used for that node. `
    + 'Set daemonUrl to this address and, next to it, dkgHome to a folder that holds only that node\'s auth.token, both in '
    + 'plugins.entries.adapter-openclaw.config. Do not set the address in DKG_DAEMON_URL: dkgHome is not used with it.';
}

const saidFor = new Set<string>();

/** Logs a client's note, once for each address. */
export function logHeldBackToken(client: { baseUrl: string; heldBackNote?: string }, logger: { warn?: (message: string) => void }): void {
  if (!client.heldBackNote || saidFor.has(client.baseUrl)) return;
  saidFor.add(client.baseUrl);
  logger.warn?.(`[dkg] ${client.heldBackNote}`);
}
