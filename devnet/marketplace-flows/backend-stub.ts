// SPDX-License-Identifier: Apache-2.0
/**
 * A stand-in for a seller's model backend: an OpenAI-compatible server on
 * loopback that answers every chat completion with a short fixed text and
 * fixed token counts, and records each call it takes. A model given a key
 * answers only calls that carry it, so a call that reaches such a model shows
 * the seller sent the key it keeps for the service.
 */
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/** What a call the backend took carried. */
export interface BackendCall {
  path: string;
  model: string | null;
  authorized: boolean;
  maxTokens: number | null;
  answered: number;
}

export interface BackendStub {
  /** The API's base, as an OpenAI client takes it: `http://127.0.0.1:<port>/v1`. */
  baseUrl: string;
  calls: BackendCall[];
  /** The chat completions answered for `model`. */
  answeredFor(model: string): BackendCall[];
  close(): Promise<void>;
}

/** The tokens every answer counts: its input, and its output, cut to the call's `max_tokens`. */
export const PROMPT_TOKENS = 7;
export const COMPLETION_TOKENS = 5;

export function answerText(model: string): string {
  return `devnet answer from ${model}`;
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

/**
 * Serve `models` on a free loopback port. `keys` names the models that need a
 * bearer key, and the key each needs.
 */
export async function startBackendStub(models: readonly string[], keys: Readonly<Record<string, string>> = {}): Promise<BackendStub> {
  const calls: BackendCall[] = [];
  const server = createServer((req, res) => {
    void (async () => {
      const path = (req.url ?? '/').split('?')[0]!;
      if (req.method === 'GET' && path === '/v1/models') {
        return send(res, 200, { object: 'list', data: models.map((id) => ({ id, object: 'model', owned_by: 'devnet' })) });
      }
      if (req.method !== 'POST' || path !== '/v1/chat/completions') return send(res, 404, { error: { message: 'not found' } });
      const body = await bodyOf(req);
      const model = typeof body.model === 'string' ? body.model : null;
      const maxTokens = typeof body.max_tokens === 'number' ? body.max_tokens : null;
      const key = model === null ? undefined : keys[model];
      const authorized = key === undefined || req.headers.authorization === `Bearer ${key}`;
      const call: BackendCall = { path, model, authorized, maxTokens, answered: 0 };
      calls.push(call);
      if (model === null || !models.includes(model)) return send(res, 404, { error: { message: `no model ${String(model)}` } });
      if (!authorized) return send(res, 401, { error: { message: 'a valid key is needed for this model' } });
      const completion = Math.min(COMPLETION_TOKENS, maxTokens ?? COMPLETION_TOKENS);
      call.answered = completion;
      return send(res, 200, {
        id: `stub-${calls.length}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1_000),
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: answerText(model) }, finish_reason: 'stop' }],
        usage: { prompt_tokens: PROMPT_TOKENS, completion_tokens: completion, total_tokens: PROMPT_TOKENS + completion },
      });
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
    answeredFor: (model) => calls.filter((c) => c.model === model && c.answered > 0),
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}
