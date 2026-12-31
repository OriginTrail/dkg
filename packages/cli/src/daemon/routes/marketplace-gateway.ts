// SPDX-License-Identifier: Apache-2.0
//
// The marketplace gateway (OT-RFC-27): `GET /api/marketplace/v1/models` and
// `POST /api/marketplace/v1/chat/completions`, OpenAI-compatible, and the call
// services: `GET /api/marketplace/v1/calls` and `POST /api/marketplace/v1/calls/run`.
// They pass the daemon's token guard and check their caller here, before the body is read:
// an access key of this node. Anyone else gets 401, loopback included; a node
// or agent token is not a key. Keys are made under /api/marketplace/keys,
// with the node-admin token, the UI's playground's included.
//
// A chat call that waits for its turn holds one of the daemon's in-flight
// request slots: the gateway bounds how many wait (429 or 503 beyond that),
// and a call whose client goes away leaves its queue and is never sent.

import type { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { type Gateway, type GatewayCaller, type GatewayChatAnswer, PEER_LIMITS, callServicesView, runCall } from '@origintrail-official/dkg-marketplace';
import { isPayloadTooLargeError, jsonResponse, readBody, serializeJsonResponse, sendSerializedJsonResponse } from '../http-utils.js';
import { MARKETPLACE_GATEWAY_ROUTES, isMarketplaceGatewayRoute } from './marketplace-gateway-paths.js';
import type { RequestContext } from './context.js';
import { readChatBody } from './marketplace-chat-body.js';

/** The body of a call to a call service: no more than a seller takes in one message. */
const CALL_BODY_BYTES = PEER_LIMITS.serveRequestBytes;

const refuse = (code: string, message: string) => ({ error: { code, message, type: 'marketplace' } });

/**
 * A signal aborted when the client goes away before the answer is written, and the listeners to remove after. A
 * request or response that takes no listeners (a stand-in for one) is never seen going away.
 */
export function clientSignal(req: IncomingMessage, res: ServerResponse): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const left = () => {
    if (!res.writableEnded) controller.abort();
  };
  const pairs: Array<[EventEmitter, string]> = [[req, 'aborted'], [res, 'close']];
  const watched = pairs.filter(([emitter]) => typeof (emitter as Partial<EventEmitter>).once === 'function');
  for (const [emitter, event] of watched) emitter.once(event, left);
  if (req.aborted || res.destroyed) left();
  return {
    signal: controller.signal,
    dispose() {
      for (const [emitter, event] of watched) emitter.removeListener(event, left);
    },
  };
}

/** Answer the gateway's routes; any other request is left to the other routes. */
export async function handleMarketplaceGatewayRoutes(ctx: RequestContext): Promise<void> {
  const { req, res, path } = ctx;
  if (!isMarketplaceGatewayRoute(req.method, path)) return;
  const gateway = ctx.marketplaceGateway;
  if (!gateway) return jsonResponse(res, 503, refuse('MarketplaceOff', 'The marketplace is off on this node'));
  const checked = await gateway.callerOf(ctx.actor.authentication.presentedToken);
  if ('answer' in checked) return jsonResponse(res, checked.answer.status, checked.answer.body);
  if (path === MARKETPLACE_GATEWAY_ROUTES.models.path || path === MARKETPLACE_GATEWAY_ROUTES.calls.path) {
    const answer = path === MARKETPLACE_GATEWAY_ROUTES.models.path ? await gateway.models() : await callServicesView(gateway);
    return jsonResponse(res, answer.status, answer.body);
  }
  if (path === MARKETPLACE_GATEWAY_ROUTES.runCall.path) return runCallRoute(ctx, gateway, checked.caller);
  const read = await readChatBody(req, gateway.largeRoom);
  if (!read.ok) {
    return jsonResponse(res, read.status, { ...refuse(read.code, read.message), ...read.more }, undefined, read.status === 503 ? { 'Retry-After': '15' } : undefined);
  }
  const client = clientSignal(req, res);
  try {
    const answer = await gateway.chatCompletion(checked.caller, read.body, { signal: client.signal });
    if (client.signal.aborted || res.destroyed) return;
    return sendChatAnswer(res, answer);
  } finally {
    client.dispose();
    read.release();
  }
}

/** A call to a call service: its inputs are never larger than `serve` takes. */
async function runCallRoute(ctx: RequestContext, gateway: Gateway, caller: GatewayCaller): Promise<void> {
  const { req, res } = ctx;
  let body: unknown;
  try {
    body = JSON.parse(await readBody(req, CALL_BODY_BYTES));
  } catch (error) {
    if (isPayloadTooLargeError(error)) {
      return jsonResponse(res, 413, refuse('request_too_large', `the body is larger than ${CALL_BODY_BYTES / 1024} KiB: send shorter inputs to a call service`));
    }
    return jsonResponse(res, 400, refuse('bad_request', 'the body must be JSON'));
  }
  const client = clientSignal(req, res);
  try {
    const answer = await runCall(gateway, caller, body, { signal: client.signal });
    if (client.signal.aborted || res.destroyed) return;
    return jsonResponse(res, answer.status, answer.body, undefined, answer.headers);
  } finally {
    client.dispose();
  }
}

/** Wait for the paid answer before committing headers. Refusals, including 429,
 * retain their JSON envelope and status. Only the final HTTP encoding changes. */
export function sendChatAnswer(res: ServerResponse, answer: GatewayChatAnswer): void {
  if (answer.kind !== 'completion' || !answer.stream) {
    return jsonResponse(res, answer.status, answer.body, undefined, answer.headers);
  }
  const { id, created, model, choices, usage, marketplace } = answer.body;
  const { index, message, finish_reason } = choices[0]!;
  const delta = {
    ...message,
    tool_calls: message.tool_calls?.map((call, index) => ({ ...call, index })),
  };
  const chunk = (fields: object) => 'data: ' + serializeJsonResponse(200, {
    id, object: 'chat.completion.chunk', created, model, ...fields,
  }) + '\n\n';
  const frames = chunk({ choices: [{ index, delta, finish_reason: null }] })
    + chunk({ choices: [{ index, delta: {}, finish_reason }] })
    + chunk({ choices: [], usage, marketplace })
    + 'data: [DONE]\n\n';
  sendSerializedJsonResponse(res, 200, frames, undefined, {
    ...answer.headers, 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
  });
}
