// Where a token kept in a file may be sent: to this computer, or to the address
// that the same source names. The hooks run without a build step, so this
// repeats src/token-address.ts and dkg-core's isThisComputer; the tests run both
// on the same addresses.
import { networkInterfaces } from 'node:os';

function httpUrl(address) {
  if (typeof address !== 'string' || !address) return null;
  try {
    const url = new URL(address);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch { return null; }
}

/** `host` as `URL.hostname` gives it. Names are not looked up; IPv6 link-local addresses don't count. */
function isThisComputer(host) {
  if (['localhost', '[::1]', '0.0.0.0', '[::]'].includes(host) || /^127\.\d+\.\d+\.\d+$/.test(host)) return true;
  try {
    return Object.values(networkInterfaces()).some((entries) => entries?.some((entry) => (
      entry.family === 'IPv6' ? !entry.scopeid && host === `[${entry.address}]` : host === entry.address
    )));
  } catch { return false; } // A system that doesn't list its interfaces.
}

export function mayReceiveFileToken(api, namedApi) {
  const target = httpUrl(api);
  if (!target) return false;
  if (isThisComputer(target.hostname)) return true;
  const named = httpUrl(namedApi);
  return !!named && target.protocol === named.protocol
    && target.hostname === named.hostname && target.port === named.port;
}
