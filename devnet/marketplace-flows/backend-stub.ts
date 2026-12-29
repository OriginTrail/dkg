// SPDX-License-Identifier: Apache-2.0
/**
 * A stand-in for a seller's model backend: an OpenAI-compatible server on
 * loopback that answers chat completions (`/v1/chat/completions`) and
 * responses (`/v1/responses`, OpenAI's Responses API) with a short fixed text
 * and fixed token counts, and records each call it takes and its answer. A
 * response to a call with tools calls the first of them, with fixed
 * arguments; a response to a call whose input ends with a tool's result
 * answers with that result. A model given a key answers only calls that carry
 * it, so a call that reaches such a model shows the seller sent the key it
 * keeps for the service.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** What a call the backend took carried. */
export interface BackendCall {
  path: string;
  model: string | null;
  authorized: boolean;
  /** The output limit the call sent: `max_tokens`, or `max_output_tokens` on the Responses API. */
  maxTokens: number | null;
  answered: number;
  /** The request as the seller sent it. */
  body: Record<string, unknown>;
  /** What the backend answered, when it answered. */
  reply?: Record<string, unknown>;
}

export interface BackendStub {
  /** The API's base, as an OpenAI client takes it: `http://127.0.0.1:<port>/v1`. */
  baseUrl: string;
  calls: BackendCall[];
  /** The calls answered for `model`, on either API. */
  answeredFor(model: string): BackendCall[];
  /** Refuse the next call for `model` with `status`, as a backend refuses one too long for it. */
  refuseNext(model: string, status: number): void;
  close(): Promise<void>;
}

/** The tokens every answer counts: its input, and its output, cut to the call's output limit. */
export const PROMPT_TOKENS = 7;
export const COMPLETION_TOKENS = 5;
/** The arguments of the tool call a response makes. */
export const TOOL_ARGUMENTS = JSON.stringify({ word: 'devnet' });

export function answerText(model: string): string {
  return `devnet answer from ${model}`;
}

/** A response's text once its input ends with a tool's result, `output`. */
export function toolAnswerText(model: string, output: string): string {
  return `devnet answer from ${model}, with the tool's result: ${output}`;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function bodyOf(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The Responses API's answer to call `n`: the call's first tool called, when it has tools and its input does not end
 * with a tool's result; else text, which carries that result when there is one.
 */
function responseOf(model: string, body: Record<string, unknown>, n: number, completion: number): Record<string, unknown> {
  const input = Array.isArray(body.input) ? body.input : [];
  const last: unknown = input[input.length - 1];
  const tools = Array.isArray(body.tools) ? body.tools.filter(isRecord) : [];
  const message = (text: string) => ({
    type: 'message', id: `msg_stub_${n}`, role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  });
  let output: unknown[];
  if (isRecord(last) && last.type === 'function_call_output') {
    output = [message(toolAnswerText(model, String(last.output)))];
  } else if (tools.length > 0) {
    output = [{ type: 'function_call', id: `fc_stub_${n}`, call_id: `call_stub_${n}`, name: String(tools[0]!.name), arguments: TOOL_ARGUMENTS, status: 'completed' }];
  } else {
    output = [message(answerText(model))];
  }
  return {
    id: `resp_stub_${n}`,
    object: 'response',
    created_at: Math.floor(Date.now() / 1_000),
    status: 'completed',
    model,
    output,
    usage: { input_tokens: PROMPT_TOKENS, output_tokens: completion, total_tokens: PROMPT_TOKENS + completion },
  };
}

/**
 * Serve `models` on a free loopback port. `keys` names the models that need a
 * bearer key, and the key each needs.
 */
export async function startBackendStub(models: readonly string[], keys: Readonly<Record<string, string>> = {}): Promise<BackendStub> {
  const calls: BackendCall[] = [];
  const refusals = new Map<string, number>();
  const server = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? '/').split('?')[0]!;
      if (req.method === 'GET' && path === '/v1/models') {
        return send(res, 200, { object: 'list', data: models.map((id) => ({ id, object: 'model', owned_by: 'devnet' })) });
      }
      const responses = path === '/v1/responses';
      if (req.method !== 'POST' || (path !== '/v1/chat/completions' && !responses)) return send(res, 404, { error: { message: 'not found' } });
      const body = await bodyOf(req);
      const model = typeof body.model === 'string' ? body.model : null;
      const limit = responses ? body.max_output_tokens : body.max_tokens;
      const maxTokens = typeof limit === 'number' ? limit : null;
      const key = model === null ? undefined : keys[model];
      const authorized = key === undefined || req.headers.authorization === `Bearer ${key}`;
      const call: BackendCall = { path, model, authorized, maxTokens, answered: 0, body };
      calls.push(call);
      if (model === null || !models.includes(model)) return send(res, 404, { error: { message: `no model ${String(model)}` } });
      if (!authorized) return send(res, 401, { error: { message: 'a valid key is needed for this model' } });
      const refusal = refusals.get(model);
      if (refusal !== undefined) {
        refusals.delete(model);
        return send(res, refusal, { error: { message: 'refused by the stub' } });
      }
      if (responses && !Array.isArray(body.input)) return send(res, 400, { error: { message: 'input must be a list of items' } });
      const completion = Math.min(COMPLETION_TOKENS, maxTokens ?? COMPLETION_TOKENS);
      call.answered = completion;
      call.reply = responses ? responseOf(model, body, calls.length, completion) : {
        id: `stub-${calls.length}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1_000),
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: answerText(model) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: PROMPT_TOKENS, completion_tokens: completion, total_tokens: PROMPT_TOKENS + completion },
      };
      return send(res, 200, call.reply);
    })().catch((err: unknown) => send(res, 500, { error: { message: err instanceof Error ? err.message : String(err) } }));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    calls,
    refuseNext: (model, status) => { refusals.set(model, status); },
    answeredFor: (model) => calls.filter((c) => c.model === model && c.answered > 0),
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
