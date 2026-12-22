// SPDX-License-Identifier: Apache-2.0
/** devnet_capture emits curl exit, HTTP status and the byte-for-byte response text. */
export function decodeCaptureFrame(frame) {
  const first = frame.indexOf('\n'), second = frame.indexOf('\n', first + 1);
  const transport = frame.slice(0, first), http = frame.slice(first + 1, second);
  return {
    exit: first >= 0 && /^[0-9]+$/.test(transport) ? Number(transport) : null,
    status: second >= 0 && /^[0-9]{3}$/.test(http) ? Number(http) : null,
    text: frame.slice(second + 1),
  };
}

// With redirects or interim answers a dump holds several blocks; the last one is the answer's.
export function captureRetryAfter(headers) {
  return headers.split(/\r?\n/).reduce((found, line) => {
    const header = /^retry-after:(.*)$/i.exec(line);
    return header ? header[1].trim() : line.startsWith('HTTP/') ? undefined : found;
  }, undefined);
}
