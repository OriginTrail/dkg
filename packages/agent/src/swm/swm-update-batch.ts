// SPDX-License-Identifier: Apache-2.0

import {
  DKG_GOSSIP_MAX_MESSAGE_BYTES,
  DKG_GOSSIP_MAX_RPC_BYTES,
  isProtocolUnsupportedError,
  PROTOCOL_SWM_UPDATE,
  PROTOCOL_SWM_UPDATE_BATCH,
} from '@origintrail-official/dkg-core';
import type { Messenger, ReliableSendResult, SendReliableOpts } from '../p2p/messenger.js';
import { FANOUT_RESPONSE_REJECTED, FANOUT_RESPONSE_RETRYABLE } from './substrate-fanout.js';

const MAX_SHARES = 16;
const COALESCE_MS = 5;
const LENGTH_BYTES = 4;
const APPLIED = 0;
const REJECTED = 1;
const RETRYABLE = 2;

// Request: count (u8), followed by count repetitions of length (u32 BE)
// and the original signed SWM envelope. Reply: exactly count status bytes,
// in request order. Reliable Messenger correlates the reply to the request.
// The smallest valid batch contains two nonempty entries.
function decodeBatch(data: Uint8Array): Uint8Array[] {
  const count = data[0];
  if (data.byteLength > DKG_GOSSIP_MAX_MESSAGE_BYTES || !(count >= 2 && count <= MAX_SHARES)) {
    throw new Error('Invalid SWM batch size or count');
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const shares: Uint8Array[] = [];
  let offset = 1;
  for (let index = 0; index < count; index += 1) {
    if (offset + LENGTH_BYTES > data.byteLength) throw new Error('Truncated SWM batch length');
    const length = view.getUint32(offset);
    offset += LENGTH_BYTES;
    if (length === 0 || offset + length > data.byteLength) throw new Error('Invalid SWM batch entry length');
    shares.push(data.subarray(offset, offset + length));
    offset += length;
  }
  if (offset !== data.byteLength) throw new Error('Unexpected data at the end of SWM batch');
  return shares;
}

export function registerSwmUpdateProtocols(
  messenger: Pick<Messenger, 'register' | 'setResponseDeliveredClassifier'>,
  apply: (envelope: Uint8Array, peerId: string) => Promise<Uint8Array>,
): void {
  messenger.register(PROTOCOL_SWM_UPDATE, apply);
  messenger.register(
    PROTOCOL_SWM_UPDATE_BATCH,
    (data, peerId) => handleSwmUpdateBatch(data, envelope => apply(envelope, peerId)),
    { maxWireBytes: DKG_GOSSIP_MAX_RPC_BYTES },
  );
  messenger.setResponseDeliveredClassifier(PROTOCOL_SWM_UPDATE_BATCH, response =>
    response.byteLength >= 2 && response.byteLength <= MAX_SHARES && response.every(status => status === APPLIED));
}

export async function handleSwmUpdateBatch(
  data: Uint8Array,
  apply: (envelope: Uint8Array) => Promise<Uint8Array>,
): Promise<Uint8Array> {
  const shares = decodeBatch(data);
  const results = await Promise.all(shares.map(async (envelope) => {
    const reply = await apply(envelope).catch(() => FANOUT_RESPONSE_RETRYABLE);
    if (reply.byteLength === 0) return APPLIED;
    if (reply.byteLength === 1 && reply[0] === REJECTED) return REJECTED;
    return RETRYABLE;
  }));
  return Uint8Array.from(results);
}

interface BatchRoute {
  contextGraphId: string;
  subGraphName: string | null;
  kind: 'curator' | 'fanout';
}

interface PendingShare {
  envelope: Uint8Array;
  options: SendReliableOpts;
  resolve: (result: ReliableSendResult) => void;
  reject: (error: unknown) => void;
}

interface PendingBatch {
  peerId: string;
  route: BatchRoute;
  shares: PendingShare[];
  bytes: number;
  timer: ReturnType<typeof setTimeout>;
}

/** Coalesces ready direct sends from the async share worker. Each send keeps its own verdict. */
export class SwmUpdateBatcher {
  private readonly pending = new Map<string, PendingBatch>();

  constructor(
    private readonly messenger: Pick<Messenger, 'sendReliable' | 'sendRequestOwned'>,
    private readonly supportsBatch: (peerId: string) => Promise<boolean>,
  ) {}

  send(peerId: string, route: BatchRoute, envelope: Uint8Array, options: SendReliableOpts): Promise<ReliableSendResult> {
    const size = LENGTH_BYTES + envelope.byteLength;
    if (envelope.byteLength === 0 || size + LENGTH_BYTES + 2 > DKG_GOSSIP_MAX_MESSAGE_BYTES) {
      return this.messenger.sendReliable(peerId, PROTOCOL_SWM_UPDATE, envelope, options);
    }

    const key = JSON.stringify([peerId, route.contextGraphId, route.subGraphName, route.kind, options.timeoutMs]);
    return new Promise((resolve, reject) => {
      let batch = this.pending.get(key);
      if (batch && batch.bytes + size > DKG_GOSSIP_MAX_MESSAGE_BYTES) {
        this.flush(key, batch);
        batch = undefined;
      }
      if (!batch) {
        const pending: PendingBatch = {
          peerId, route, bytes: 1, shares: [],
          timer: setTimeout(() => this.flush(key, pending), COALESCE_MS),
        };
        this.pending.set(key, pending);
        batch = pending;
      }
      batch.shares.push({ envelope, options, resolve, reject });
      batch.bytes += size;
      if (batch.shares.length === MAX_SHARES) this.flush(key, batch);
    });
  }

  private flush(key: string, batch: PendingBatch): void {
    this.pending.delete(key);
    clearTimeout(batch.timer);
    void this.deliver(batch).catch(error => {
      for (const share of batch.shares) share.reject(error);
    });
  }

  private async deliver({ peerId, route, shares, bytes }: PendingBatch): Promise<void> {
    const sendIndividually = () => {
      for (const share of shares) {
        this.messenger.sendReliable(peerId, PROTOCOL_SWM_UPDATE, share.envelope, share.options)
          .then(share.resolve, share.reject);
      }
    };
    if (shares.length === 1 || !await this.supportsBatch(peerId)) {
      sendIndividually();
      return;
    }

    const request = new Uint8Array(bytes);
    const view = new DataView(request.buffer);
    request[0] = shares.length;
    let offset = 1;
    for (const { envelope } of shares) {
      view.setUint32(offset, envelope.byteLength);
      offset += LENGTH_BYTES;
      request.set(envelope, offset);
      offset += envelope.byteLength;
    }

    let result;
    try {
      result = await this.messenger.sendRequestOwned(peerId, PROTOCOL_SWM_UPDATE_BATCH, request, {
        timeoutMs: shares[0].options.timeoutMs,
        maxReadBytes: shares.length,
        recoverPeerAfterFailure: false,
      });
    } catch (error) {
      // Preserve the fan-out's individual durable outbox on a transport failure.
      // A curator wait with an indeterminate result must go through job recovery.
      if (route.kind === 'fanout' || isProtocolUnsupportedError(error)) {
        sendIndividually();
        return;
      }
    }

    const response = result?.delivered ? result.response : undefined;
    const valid = response?.byteLength === shares.length && response.every(status => status <= RETRYABLE);
    for (const [index, share] of shares.entries()) {
      const status = valid ? response[index] : RETRYABLE;
      share.resolve({
        delivered: true,
        response: status === APPLIED ? new Uint8Array() : status === REJECTED ? FANOUT_RESPONSE_REJECTED : FANOUT_RESPONSE_RETRYABLE,
        attempts: result?.attempts ?? 1,
        messageId: result?.messageId ?? share.options.messageId ?? '',
      });
    }
  }
}
