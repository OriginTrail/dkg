export type BoundedResponseBodyLimitSource = 'content-length' | 'stream';

export class BoundedResponseBodyLimitError extends Error {
  readonly maxBytes: number;
  readonly actualBytes: number | bigint;
  readonly source: BoundedResponseBodyLimitSource;

  constructor(
    maxBytes: number,
    actualBytes: number | bigint,
    source: BoundedResponseBodyLimitSource,
  ) {
    super(`Response body exceeds ${maxBytes} bytes`);
    this.name = 'BoundedResponseBodyLimitError';
    this.maxBytes = maxBytes;
    this.actualBytes = actualBytes;
    this.source = source;
  }
}

/** Collect a response body under a strict encoded-byte ceiling. */
export async function readResponseBodyBytesBounded(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError('maxBytes must be a non-negative safe integer');
  }

  // Small views can pin arbitrarily large transport buffers. Own the bytes
  // before the next read, packing fragments into blocks so even a stream of
  // one-byte chunks retains only O(bytes / block size) full blocks.
  const blocks: Uint8Array[] = [];
  let block = new Uint8Array(0);
  let used = 0;
  let allocated = 0;
  const totalBytes = await consumeResponseBodyChunks(response, maxBytes, chunk => {
    let start = 0;
    while (start < chunk.byteLength) {
      if (used === block.length) {
        const size = blocks.length === 0 ? Math.min(65_536, Math.max(4096, chunk.byteLength)) : 65_536;
        block = new Uint8Array(Math.min(size, maxBytes - allocated));
        allocated += block.length;
        blocks.push(block);
        used = 0;
      }
      const count = Math.min(block.length - used, chunk.byteLength - start);
      block.set(chunk.subarray(start, start + count), used);
      used += count;
      start += count;
    }
  });
  if (blocks.length === 1 && used === block.length) return block;
  const body = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of blocks) {
    const length = Math.min(part.length, totalBytes - offset);
    body.set(part.subarray(0, length), offset);
    offset += length;
  }
  return body;
}

/**
 * Consume response bytes incrementally under an optional encoded-byte ceiling.
 * Header rejection, streamed overflow, and consumer failure all cancel the
 * body before the returned promise settles.
 */
export async function consumeResponseBodyChunks(
  response: Response,
  maxBytes: number | undefined,
  consume: (chunk: Uint8Array) => void | Promise<void>,
): Promise<number> {
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes < 0)) {
    throw new RangeError('maxBytes must be a non-negative safe integer');
  }

  const contentLength = response.headers.get('content-length');
  if (maxBytes !== undefined && contentLength !== null && /^\d+$/.test(contentLength)) {
    const declaredBytes = BigInt(contentLength);
    if (declaredBytes > BigInt(maxBytes)) {
      await response.body?.cancel().catch(() => undefined);
      throw new BoundedResponseBodyLimitError(maxBytes, declaredBytes, 'content-length');
    }
  }

  if (response.body === null) return 0;
  const reader = response.body.getReader();
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (maxBytes !== undefined && totalBytes > maxBytes) {
        throw new BoundedResponseBodyLimitError(maxBytes, totalBytes, 'stream');
      }
      await consume(value);
    }
  } catch (error) {
    await reader.cancel(error).catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  return totalBytes;
}

export {
  BrotliResponseRefusedError,
  fetchGlobalDispatcher,
  installGlobalBrotliRefusal,
  isBrotliRefusing,
  isComposableDispatcher,
  refuseBrotliResponses,
  withBrotliRefusal,
  type ComposableDispatcher,
  type DispatchFunction,
  type FetchGlobalDispatcher,
  type GlobalBrotliRefusal,
} from './fetch-brotli-refusal.js';
