/**
 * A local node's token is only used for that node. The `auth.token` of a node
 * home is used for a daemon at a loopback address, or at the `apiHost` and port that
 * the home's `config.json` names. The plugin (`hermes-plugin/client.py`) applies
 * the same rule.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isLoopbackUrl } from './api-server-env.js';

export function mayUseHomeToken(daemonUrl: string, dkgHome: string): boolean {
  if (isLoopbackUrl(daemonUrl)) return true;
  try {
    const { protocol, hostname, port } = new URL(daemonUrl);
    const { apiHost, apiPort = 9200 } = JSON.parse(readFileSync(join(dkgHome, 'config.json'), 'utf-8'));
    if (!apiHost || apiHost === '0.0.0.0' || apiHost === '::') return false;
    const named = new URL(`http://${apiHost.includes(':') ? `[${apiHost}]` : apiHost}:${apiPort}`);
    return protocol === named.protocol && hostname === named.hostname && port === named.port;
  } catch {
    return false;
  }
}

/** What to set, for a daemon on another computer that no token was sent to. */
export function noTokenNote(daemonUrl: string | undefined, apiToken: string | undefined): string {
  return apiToken || !daemonUrl || isLoopbackUrl(daemonUrl)
    ? ''
    : ` (No token was sent to ${daemonUrl}. Set DKG_AUTH_TOKEN to that node's token.)`;
}
