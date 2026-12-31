// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { ProtocolReadLimitError, readBoundedStream } from '../src/bounded-stream-read.js';

/** A peer that sends pieces of four bytes: how many were taken from it, and whether it was cut off. */
function peerSending(pieces: number) {
  const seen = { taken: 0, aborted: false };
  const stream = {
    abort() { seen.aborted = true; },
    async *[Symbol.asyncIterator]() {
      for (let n = 0; n < pieces; n += 1) { seen.taken += 1; yield new Uint8Array(4).fill(n); }
    },
  };
  return { seen, stream };
}

describe('reading from a peer up to a limit', () => {
  it('counts the pieces together and cuts the peer off as soon as they pass the limit', async () => {
    const { seen, stream } = peerSending(100);
    const failure = await readBoundedStream(stream, 10).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(ProtocolReadLimitError);
    expect(failure).toMatchObject({ maxBytes: 10 });
    expect(seen).toEqual({ taken: 3, aborted: true });
  });

  it('returns pieces that add up to exactly the limit, in order', async () => {
    const { seen, stream } = peerSending(3);
    expect([...await readBoundedStream(stream, 12)]).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2]);
    expect(seen).toEqual({ taken: 3, aborted: false });
  });
});
