/**
 * A local node's token is only used for that node. The `auth.token` of a node
 * home is read for a daemon on this computer, or at the `apiHost` and port that
 * the home's `config.json` names. For a daemon at any other address, set
 * `dkgHome` next to `daemonUrl` in the adapter's config.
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

/** A `dkgHome` set in the adapter's config is chosen together with its `daemonUrl`. */
export const tokenOfConfiguredHome = ({ dkgHome }: { dkgHome?: string }): string | undefined =>
  dkgHome ? loadAuthTokenSync(dkgHome) : undefined;
