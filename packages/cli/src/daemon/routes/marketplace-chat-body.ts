// SPDX-License-Identifier: Apache-2.0
//
// The body of a chat completion, for the gateway's route and the agents'. A body past what a seller's `serve` takes is
// a large call's: the node takes room for it before it reads past that size, and holds it until the call is answered,
// so that large calls at once never hold more memory than the node set aside for them.

import type { IncomingMessage } from 'node:http';
import { LARGE_CALLS, PEER_LIMITS, largestBodyFor, type LargeRoom } from '@origintrail-official/dkg-marketplace';
import { isPayloadTooLargeError, readBody } from '../http-utils.js';

/** The largest body of a chat completion: no seller takes more. What the sellers of a model take, the gateway checks. */
export const CHAT_BODY_BYTES = LARGE_CALLS.maxBytes;
/** Up to this size a body needs no room. */
const SMALL_CALL_BYTES = PEER_LIMITS.serveRequestBytes;

export type ChatBody =
  | { ok: true; body: unknown; release: () => void }
  | { ok: false; status: 400 | 413 | 503; code: 'bad_request' | 'request_too_large' | 'large_calls_busy'; message: string; more?: Record<string, unknown> };

const tooLarge: ChatBody = {
  ok: false, status: 413, code: 'request_too_large', message: `the body is larger than ${CHAT_BODY_BYTES} bytes: send a shorter conversation`,
  // As the gateway's own answer to a call past what its sellers take.
  more: { max_request_bytes: largestBodyFor(LARGE_CALLS) },
};
const busy: ChatBody = {
  ok: false, status: 503, code: 'large_calls_busy', message: 'the node has no room for one more large call now; try again shortly',
};

/** Read a chat completion's body; `release` gives its room back once the call is answered. `empty` stands for no body. */
export async function readChatBody(req: IncomingMessage, room: LargeRoom, empty = ''): Promise<ChatBody> {
  const header = req.headers?.['content-length'];
  const stated = header === undefined ? undefined : Number(header);
  if (stated !== undefined && stated > CHAT_BODY_BYTES) {
    req.resume?.();
    return tooLarge;
  }
  // A body that states no size may be large: it is read past the small size only with room.
  const mayBeLarge = stated === undefined || !(stated <= SMALL_CALL_BYTES);
  const giveBack = mayBeLarge ? room.take() : undefined;
  if (stated !== undefined && mayBeLarge && !giveBack) {
    req.resume?.();
    return busy;
  }
  const release = giveBack ?? (() => undefined);
  try {
    const text = await readBody(req, giveBack ? CHAT_BODY_BYTES : SMALL_CALL_BYTES);
    if (giveBack && Buffer.byteLength(text) <= SMALL_CALL_BYTES) giveBack();
    return { ok: true, body: JSON.parse(text || empty), release };
  } catch (err) {
    release();
    if (isPayloadTooLargeError(err)) return giveBack ? tooLarge : busy;
    return { ok: false, status: 400, code: 'bad_request', message: 'the body must be JSON' };
  }
}
