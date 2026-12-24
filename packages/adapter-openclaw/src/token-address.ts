/**
 * A local node's token is only used for that node. The `auth.token` of a node
 * home is read for a daemon on this computer, or at the `apiHost` and port that
 * the home's `config.json` names. For a daemon at any other address, set
 * `dkgHome` next to `daemonUrl`, in the same place in the adapter's config.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dkgHomeDir, loadAuthTokenSync } from '@origintrail-official/dkg-core';

export function mayUseHomeToken(daemonUrl: string, dkgHome: string = dkgHomeDir()): boolean {
  try {
    const { protocol, hostname, port } = new URL(daemonUrl);
    if (hostname === 'localhost' || hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(hostname)) return true;
    const { apiHost, apiPort = 9200 } = JSON.parse(readFileSync(join(dkgHome, 'config.json'), 'utf-8'));
    if (!apiHost || apiHost === '0.0.0.0' || apiHost === '::') return false;
    const named = new URL(`http://${apiHost.includes(':') ? `[${apiHost}]` : apiHost}:${apiPort}`);
    return protocol === named.protocol && hostname === named.hostname && port === named.port;
  } catch {
    return false;
  }
}

/** The configured `dkgHome`, if it was set together with the `daemonUrl` in use (see openclaw-config.ts). */
export const homeSetWithAddress = (config: { dkgHome?: string; dkgHomeApart?: boolean }): string | undefined =>
  config.dkgHomeApart ? undefined : config.dkgHome;

/** The token of that home, which goes to the `daemonUrl` whatever its address. */
export const tokenOfConfiguredHome = (config: { dkgHome?: string; dkgHomeApart?: boolean }): string | undefined => {
  const home = homeSetWithAddress(config);
  return home ? loadAuthTokenSync(home) : undefined;
};
