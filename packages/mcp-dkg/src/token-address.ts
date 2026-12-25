/**
 * Where a token kept in a file (a node home's `auth.token`, or `node.token` /
 * `node.tokenFile` of a config.yaml) may be sent: to this computer, or to the
 * address that the same source names. Any other address needs a token chosen
 * for it. The hooks apply the same rule in `hooks/token-address.mjs`.
 */
import { isThisComputer } from '@origintrail-official/dkg-core';

export { isThisComputer };

function httpUrl(address: string | null): URL | null {
  if (!address) return null;
  try {
    const url = new URL(address);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch { return null; }
}

/** `namedApi` is the address the token's own source names, if it names one. */
export function mayReceiveFileToken(api: string, namedApi: string | null): boolean {
  if (isThisComputer(api)) return true;
  const target = httpUrl(api);
  const named = httpUrl(namedApi);
  return !!target && !!named && target.protocol === named.protocol
    && target.hostname === named.hostname && target.port === named.port;
}
