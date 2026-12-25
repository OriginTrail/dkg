import { networkInterfaces } from 'node:os';

/**
 * Whether an http(s) URL reaches this computer whatever the network does, so
 * that a local node's token may go there: `localhost`, `127.0.0.0/8`, `[::1]`,
 * `0.0.0.0`, `[::]`, or an IP address that one of this computer's interfaces
 * has. Any port counts. Host names are not looked up, because a name server
 * could point them elsewhere. IPv6 link-local addresses don't count: they are
 * unique on one link only.
 *
 * The same rule without this package: `packages/mcp-dkg/hooks/token-address.mjs`
 * and `packages/adapter-hermes/hermes-plugin/client.py`.
 */
export function isThisComputer(address: string, interfaces: typeof networkInterfaces = networkInterfaces): boolean {
  try {
    const { protocol, hostname } = new URL(address);
    if (protocol !== 'http:' && protocol !== 'https:') return false;
    if (['localhost', '[::1]', '0.0.0.0', '[::]'].includes(hostname) || /^127\.\d+\.\d+\.\d+$/.test(hostname)) return true;
    return Object.values(interfaces()).some((entries) => entries?.some((entry) => (
      entry.family === 'IPv6' ? !entry.scopeid && hostname === `[${entry.address}]` : hostname === entry.address
    )));
  } catch {
    return false; // Not a URL, or a system that doesn't list its interfaces.
  }
}
