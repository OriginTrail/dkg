// Where a token kept in a file may be sent: to this computer, or to the address
// that the same source names. The hooks run without a build step, so this
// repeats src/token-address.ts; the tests run both on the same addresses.

function httpUrl(address) {
  if (typeof address !== 'string' || !address) return null;
  try {
    const url = new URL(address);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch { return null; }
}

export function mayReceiveFileToken(api, namedApi) {
  const target = httpUrl(api);
  if (!target) return false;
  const host = target.hostname;
  if (host === 'localhost' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host)) return true;
  const named = httpUrl(namedApi);
  return !!named && target.protocol === named.protocol
    && target.hostname === named.hostname && target.port === named.port;
}
