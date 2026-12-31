// SPDX-License-Identifier: Apache-2.0
/**
 * How the OpenAI-compatible backend is sent a call's output limit and
 * temperature: by its host (OpenAI's own API gets `max_completion_tokens` and
 * no temperature, which its reasoning models need; any other backend
 * `max_tokens` and 0, as in 10.1.0) or by the service's settings; the
 * reasoning effort a call with tools carries, when the settings name one; and
 * what a refusal says: the backend's own words, on one line, cut short, never a key,
 * and the status it answered, which a backend that did not answer has none of.
 * `fetch` is stubbed, so no request leaves the process.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UpstreamError, backendMessageOf, connectorOf, requestShapeOf, resolveSellerConfig } from '../src/index.js';

const OK = { choices: [{ message: { role: 'assistant', content: 'synthetic answer' } }], usage: { prompt_tokens: 3, completion_tokens: 2 } };
const CALL = { messages: [{ role: 'user' as const, content: 'q' }], maxTokens: 7 };
// Test values only; neither is a credential anywhere.
const TEST_KEY = ['test', 'backend', 'value', '1234'].join('-');
const OTHER_BEARER = ['unrelated', 'token', '5678'].join('-');

/** `fetch` answering `body` as JSON with `status`, or `raw` text as it is; each request's URL and body are kept. */
function stubFetch(status: number, body: unknown, raw?: { text: string; type: string }): Array<{ url: string; body: Record<string, unknown> }> {
  const seen: Array<{ url: string; body: Record<string, unknown> }> = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL, init?: RequestInit) => {
    seen.push({ url: String(url), body: JSON.parse(String(init?.body)) });
    return raw
      ? new Response(raw.text, { status, headers: { 'content-type': raw.type } })
      : new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }));
  return seen;
}

/** What a backend's refusal with an HTTP status fails with: an `UpstreamError`, its message and its status each checked. */
const upstream = (message: string, status: number) => ({ name: 'UpstreamError', message, status });

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.TEST_BACKEND_KEY;
});

describe("a backend's output limit and temperature", () => {
  it("are max_completion_tokens and none for OpenAI's own API, as its reasoning models need", async () => {
    const seen = stubFetch(200, OK);
    await connectorOf({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.6-sol' }).complete(CALL);
    expect(seen[0]!.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(seen[0]!.body).toEqual({ model: 'gpt-5.6-sol', messages: CALL.messages, max_completion_tokens: 7, stream: false });
  });

  it('are max_tokens and 0 for any other backend, as in 10.1.0: a local Ollama, say', async () => {
    const seen = stubFetch(200, OK);
    await connectorOf({ kind: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama3' }).complete(CALL);
    expect(seen[0]!.body).toEqual({ model: 'llama3', messages: CALL.messages, max_tokens: 7, temperature: 0, stream: false });
    expect(Object.keys(seen[0]!.body)).toEqual(['model', 'messages', 'max_tokens', 'temperature', 'stream']);
  });

  it("are the service's own when its settings name them, over its host's", async () => {
    const seen = stubFetch(200, OK);
    await connectorOf({ kind: 'openai', baseUrl: 'http://127.0.0.1:8080/v1', model: 'm', maxTokensField: 'max_completion_tokens', temperature: null }).complete(CALL);
    expect(seen[0]!.body).toEqual({ model: 'm', messages: CALL.messages, max_completion_tokens: 7, stream: false });
    await connectorOf({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4.1-mini', maxTokensField: 'max_tokens', temperature: 0.7 }).complete(CALL);
    expect(seen[1]!.body).toEqual({ model: 'gpt-4.1-mini', messages: CALL.messages, max_tokens: 7, temperature: 0.7, stream: false });
    // The host is OpenAI's own only when it is exactly that host, in any case.
    expect(requestShapeOf({ baseUrl: 'https://API.OpenAI.com/v1' })).toEqual({ maxTokensField: 'max_completion_tokens', temperature: null });
    expect(requestShapeOf({ baseUrl: 'https://api.openai.com.example.org/v1' })).toEqual({ maxTokensField: 'max_tokens', temperature: 0 });
    expect(requestShapeOf({ baseUrl: 'https://api.openai.com/v1', temperature: 0 })).toEqual({ maxTokensField: 'max_completion_tokens', temperature: 0 });
  });

  it('are checked in the seller settings', () => {
    const service = { model: 'urn:test:model:a', pricePerUnit: '1000', backend: { kind: 'openai' as const, baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.6-sol' } };
    const resolved = resolveSellerConfig({ seller: { enabled: true, services: [{ ...service, backend: { ...service.backend, maxTokensField: 'max_completion_tokens', temperature: null } }] } });
    expect(resolved!.services[0]!.backend).toMatchObject({ maxTokensField: 'max_completion_tokens', temperature: null });
    for (const [backend, message] of [
      [{ maxTokensField: 'max_output_tokens' }, /maxTokensField must be max_tokens or max_completion_tokens/],
      [{ temperature: 3 }, /temperature must be a number from 0 to 2, or null/],
      [{ temperature: '0' }, /temperature must be a number from 0 to 2, or null/],
    ] as const) {
      expect(() => resolveSellerConfig({ seller: { enabled: true, services: [{ ...service, backend: { ...service.backend, ...backend } as never }] } })).toThrow(message);
    }
  });
});

describe("a backend's reasoning effort with tools", () => {
  const TOOLS = [{ type: 'function' as const, function: { name: 'get_weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } } }];
  const SOL = { kind: 'openai' as const, baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.6-sol' };

  it('is sent as the settings name it with a call that carries tools, and with no other', async () => {
    const seen = stubFetch(200, OK);
    const backend = connectorOf({ ...SOL, reasoningEffortWithTools: 'none' });
    await backend.complete({ ...CALL, tools: TOOLS, tool_choice: 'auto' });
    expect(seen[0]!.body).toEqual({
      model: 'gpt-5.6-sol', messages: CALL.messages, max_completion_tokens: 7, stream: false, tools: TOOLS, tool_choice: 'auto', reasoning_effort: 'none',
    });
    await backend.complete(CALL);
    expect(seen[1]!.body).toEqual({ model: 'gpt-5.6-sol', messages: CALL.messages, max_completion_tokens: 7, stream: false });
  });

  it('is not sent when the settings name none, so the model keeps its own', async () => {
    const seen = stubFetch(200, OK);
    await connectorOf(SOL).complete({ ...CALL, tools: TOOLS });
    expect(seen[0]!.body).toEqual({ model: 'gpt-5.6-sol', messages: CALL.messages, max_completion_tokens: 7, stream: false, tools: TOOLS });
  });

  it('is checked in the seller settings', () => {
    const service = { model: 'urn:test:model:a', pricePerUnit: '1000', backend: SOL };
    const resolved = resolveSellerConfig({ seller: { enabled: true, services: [{ ...service, backend: { ...SOL, reasoningEffortWithTools: 'none' } }] } });
    expect(resolved!.services[0]!.backend).toMatchObject({ reasoningEffortWithTools: 'none' });
    for (const effort of ['', 'None', 'very high', 'x'.repeat(17), 3, null]) {
      expect(() => resolveSellerConfig({ seller: { enabled: true, services: [{ ...service, backend: { ...SOL, reasoningEffortWithTools: effort } as never }] } }))
        .toThrow(/reasoningEffortWithTools must be a reasoning effort, such as none or low/);
    }
  });
});

describe("a backend's refusal", () => {
  it("says its status and the backend's own words", async () => {
    stubFetch(400, { error: { message: "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", type: 'invalid_request_error' } });
    await expect(connectorOf({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5.6-sol', maxTokensField: 'max_tokens' }).complete(CALL))
      .rejects.toMatchObject(upstream("the backend answered 400: Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.", 400));
  });

  it('carries the status the backend answered, and none when it did not answer, timed out, or answered with nothing to serve', async () => {
    const backend = connectorOf({ kind: 'openai', baseUrl: 'http://127.0.0.1:1/v1', model: 'm', timeoutMs: 20 });
    for (const status of [404, 408, 413, 422, 429, 503]) {
      stubFetch(status, { error: { message: 'synthetic refusal' } });
      await expect(backend.complete(CALL)).rejects.toMatchObject(upstream(`the backend answered ${status}: synthetic refusal`, status));
    }
    const statusOf = (err: unknown) => (err instanceof UpstreamError ? err.status : 'not an UpstreamError');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    const down = await backend.complete(CALL).catch((e: unknown) => e);
    expect(down).toMatchObject({ message: 'the backend did not answer: fetch failed' });
    expect(statusOf(down)).toBeUndefined();
    // A backend that never answers is stopped at the time limit.
    vi.stubGlobal('fetch', vi.fn((_url: string | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason)))));
    const late = await backend.complete(CALL).catch((e: unknown) => e);
    expect(late).toMatchObject({ message: expect.stringMatching(/^the backend did not answer: .*timeout/i) });
    expect(statusOf(late)).toBeUndefined();
    stubFetch(200, { choices: OK.choices });
    const empty = await backend.complete(CALL).catch((e: unknown) => e);
    expect(empty).toMatchObject({ message: 'the backend answered without token counts' });
    expect(statusOf(empty)).toBeUndefined();
  });

  it('never says the key, nor anything shaped as one, and says only its status when the backend says nothing that reads', async () => {
    process.env.TEST_BACKEND_KEY = TEST_KEY;
    stubFetch(401, { error: { message: `Incorrect API key provided: sk-proj-abcd1234****wxyz. Sent: ${TEST_KEY}. Forwarded: Authorization: Bearer ${OTHER_BEARER}` } });
    const err = await connectorOf({ kind: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'm', apiKeyEnv: 'TEST_BACKEND_KEY' }).complete(CALL).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).status).toBe(401);
    // Each by its own rule: the key itself, anything shaped as an API key, and any bearer token.
    expect((err as Error).message).toBe('the backend answered 401: Incorrect API key provided: [redacted] Sent: [redacted]. Forwarded: Authorization: Bearer [redacted]');
    for (const secret of [TEST_KEY, 'sk-proj', OTHER_BEARER]) expect((err as Error).message).not.toContain(secret);
    // A proxy's page, not JSON at all: reading it as JSON fails, and the refusal says its status alone.
    stubFetch(502, undefined, { text: '<html><body>502 Bad Gateway</body></html>', type: 'text/html' });
    await expect(connectorOf({ kind: 'openai', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' }).complete(CALL)).rejects.toMatchObject(upstream('the backend answered 502', 502));
  });

  it('takes out the key it is given, and the address user and password given beside it', () => {
    expect(backendMessageOf({ error: `invalid key ${TEST_KEY}` }, TEST_KEY)).toBe('invalid key [redacted]');
    expect(backendMessageOf({ error: `refused https://usr x1:pwd x2@gpu-1.example/v1 for ${TEST_KEY}` }, TEST_KEY, ['usr x1:pwd x2']))
      .toBe('refused https://[redacted]@gpu-1.example for [redacted]');
  });

  it('cuts any URL it quotes to its scheme and host, as a path or query may carry a key', () => {
    expect(backendMessageOf({ error: 'no route for https://gpu-1.example/path-x3?key=query-x4/chat/completions (see "https://docs.example/errors/404")' }, undefined))
      .toBe('no route for https://gpu-1.example (see "https://docs.example")');
  });

  it('takes time in step with the length of what it cleans, however long a run of letters and dashes it holds', () => {
    const started = performance.now();
    const long = backendMessageOf({ error: { message: 'a-'.repeat(64_000) } }, undefined)!;
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(long).toHaveLength(200);
    // A URL after such a run is cut all the same, and so is what follows a `://` that no scheme leads.
    expect(backendMessageOf({ error: `${'a-'.repeat(40)}https://usr-x5:pwd-x6@gpu-1.example/v1?key=query-x7` }, undefined))
      .toBe(`${'a-'.repeat(40)}https://[redacted]@gpu-1.example`);
    expect(backendMessageOf({ error: 'see 9-://usr-x8@gpu-2.example/path-x9' }, undefined)).toBe('see 9-://[redacted]@gpu-2.example');
  });

  it('is on one line and cut short, from an OpenAI error or a bare one', () => {
    const long = backendMessageOf({ error: { message: 'x'.repeat(500) } }, undefined)!;
    expect(long).toHaveLength(200);
    expect(long.endsWith('…')).toBe(true);
    // Ollama's shape: the error as text.
    expect(backendMessageOf({ error: "model 'llama3' not found" }, undefined)).toBe("model 'llama3' not found");
    expect(backendMessageOf({ error: { message: 'line one\n\tline two' } }, undefined)).toBe('line one line two');
    for (const none of [null, '<html>502</html>', { error: { message: '' } }, { error: { code: 7 } }, { detail: 'x' }]) {
      expect(backendMessageOf(none, undefined)).toBeUndefined();
    }
  });
});

describe('a seller using Responses', () => {
  const backend = {
    kind: 'openai', baseUrl: 'https://api.openai.com/v1/', model: 'reasoner',
    api: 'responses', reasoningEffortWithTools: 'medium',
  } as const;
  const service = { model: 'urn:test:model:a', pricePerUnit: '1000', backend };
  const tool = { type: 'function', function: { name: 'lookup', parameters: { type: 'object' } } } as const;
  const fn = { name: 'lookup', arguments: '{}' };
  const output = { type: 'function_call', id: 'fc_1', call_id: 'call_1', ...fn };
  const usage = { input_tokens: 12, output_tokens: 80, output_tokens_details: { reasoning_tokens: 63 } };

  it('preserves a completed refusal and its reported usage, rejecting malformed refusals', async () => {
    const model = connectorOf(backend);
    const answer = (refusal: unknown) => {
      stubFetch(200, { status: 'completed', usage, output: [
        { type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal }] },
      ] });
      return model.complete({ ...CALL, maxTokens: 128 });
    };
    await expect(answer('I cannot help with that.')).resolves.toEqual({
      content: 'I cannot help with that.', promptTokens: 12, completionTokens: 80,
    });
    for (const bad of [false, undefined, '  ']) await expect(answer(bad)).rejects.toBeInstanceOf(UpstreamError);
  });

  it('rejects a sub-minimum allowance locally and preserves the boundary', async () => {
    const seen = stubFetch(200, { status: 'completed', output: [output], usage: { input_tokens: 3, output_tokens: 16 } });
    const model = connectorOf(backend);
    await expect(model.complete({ ...CALL, maxTokens: 15 })).rejects.toThrow('at least 16');
    expect(seen).toHaveLength(0);
    await model.complete({ ...CALL, maxTokens: 16 });
    expect(seen.map(request => request.body.max_output_tokens)).toEqual([16]);
  });

  it('answers a tool round trip and charges reported output once including reasoning', async () => {
    const reasoning = { type: 'reasoning', id: 'rs_1', summary: [], encrypted_content: 'opaque' };
    const seen = stubFetch(200, { status: 'completed', output: [reasoning, output], usage });
    const setup = (await import('../src/service-setup.js')).parseServiceSetup({ kind: 'model', config: service });
    expect(setup.config.backend).toEqual(backend);
    const resolved = resolveSellerConfig({ seller: { enabled: true, services: [service] } });
    const connector = connectorOf(resolved!.services[0]!.backend);
    const result = await connector.complete({
      ...CALL, maxTokens: 128, tools: [tool], tool_choice: { type: 'function', function: { name: 'lookup' } },
      parallel_tool_calls: false,
    }, 'buyer-a');
    expect(seen).toEqual([{ url: 'https://api.openai.com/v1/responses', body: {
      model: backend.model, input: CALL.messages, include: ['reasoning.encrypted_content'], store: false, stream: false, max_output_tokens: 128,
      tools: [{ type: 'function', ...tool.function, strict: false }], reasoning: { effort: 'medium' },
      tool_choice: { type: 'function', name: 'lookup' }, parallel_tool_calls: false,
    } }]);
    expect(result).toEqual({ content: null, tool_calls: [{ id: 'call_1', type: 'function', function: fn }],
      promptTokens: 12, completionTokens: 80 });
    const next = stubFetch(200, { status: 'completed', usage, output: [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'the ' }, { type: 'output_text', text: 'answer' }] },
    ] });
    const answer = await connector.complete({ maxTokens: 1024, messages: [
      ...CALL.messages, { role: 'assistant', ...result }, { role: 'tool', tool_call_id: 'call_1', content: '42' },
    ] }, 'buyer-a');
    expect(next[0]!.body.input).toEqual([
      ...CALL.messages, reasoning, output,
      { type: 'function_call_output', call_id: 'call_1', output: '42' },
    ]);
    expect(next[0]!.body).not.toHaveProperty('reasoning');
    expect(answer).toEqual({ content: 'the answer', promptTokens: 12, completionTokens: 80 });
    for (const [scope, content] of [['buyer-b', 'q'], ['buyer-a', 'different']]) {
      await connector.complete({ maxTokens: 1024, messages: [
        { role: 'user', content }, { role: 'assistant', ...result }, { role: 'tool', tool_call_id: 'call_1', content: '42' },
      ] }, scope);
      expect(JSON.stringify(next.at(-1)!.body)).not.toContain('opaque');
      expect(next.at(-1)!.body.input).toContainEqual({ type: 'function_call', call_id: 'call_1', ...fn });
    }
  });

  it.each([
    ['max_output_tokens', '', 'length'],
    ['max_output_tokens', 'partial', 'length'],
    ['content_filter', 'filtered', 'content_filter'],
  ])('meters incomplete Responses (%s, %s)', async (reason, content, finishReason) => {
    const message = { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: content }] };
    stubFetch(200, { status: 'incomplete', incomplete_details: { reason }, usage,
      output: [{ type: 'reasoning' }, ...(content ? [message] : [])] });
    expect(await connectorOf(backend).complete({ ...CALL, maxTokens: 128 })).toEqual({ content, finishReason, promptTokens: 12, completionTokens: 80 });
  });

  it('omits incomplete function arguments while preserving usage and the stop reason', async () => {
    stubFetch(200, { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
      output: [{ ...output, status: 'incomplete', arguments: '{' }], usage });
    expect(await connectorOf(backend).complete({ ...CALL, tools: [tool], maxTokens: 128 })).toEqual({
      content: '', finishReason: 'length', promptTokens: 12, completionTokens: 80,
    });
  });

  it('keeps the sanitized reason for a failed Responses answer with HTTP 200', async () => {
    stubFetch(200, { status: 'failed', error: { message: `unavailable\nkey ${TEST_KEY}` } });
    await expect(connectorOf(backend, { apiKey: TEST_KEY }).complete({ ...CALL, maxTokens: 128 }))
      .rejects.toMatchObject({ name: 'UpstreamError', message: 'the backend failed: unavailable key [redacted]' });
  });

  it('requests encrypted reasoning only for tool calls with a configured reasoning effort', async () => {
    const reason = { type: 'reasoning', encrypted_content: 'unexpected' };
    const requests = stubFetch(200, { status: 'completed', output: [reason, output], usage });
    await connectorOf(backend).complete({ ...CALL, maxTokens: 256 });
    for (const effort of [undefined, 'none']) {
      const connector = connectorOf({ ...backend, reasoningEffortWithTools: effort });
      const answer = await connector.complete({ ...CALL, maxTokens: 256, tools: [tool] });
      await connector.complete({ messages: [...CALL.messages, { role: 'assistant', ...answer },
        { role: 'tool', tool_call_id: 'call_1', content: '42' }], maxTokens: 1024 });
    }
    expect(requests).toHaveLength(5);
    for (const { body } of requests) {
      expect(body).not.toHaveProperty('include');
      expect(body.input).not.toContainEqual(reason);
    }
  });

  it('never replays encrypted reasoning from an answer rejected by the shared meter', async () => {
    const connector = connectorOf(backend);
    const reasoning = { type: 'reasoning', encrypted_content: 'unmetered' };
    stubFetch(200, { status: 'completed', output: [reasoning, output], usage: { input_tokens: 4 } });
    await expect(connector.complete({ ...CALL, tools: [tool], maxTokens: 256 }, 's')).rejects.toThrow('without token counts');
    const seen = stubFetch(200, { status: 'completed', output: [output], usage });
    await connector.complete({ maxTokens: 1024, messages: [...CALL.messages,
      { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'call_1', function: fn }] },
      { role: 'tool', tool_call_id: 'call_1', content: '42' },
    ] }, 's');
    expect(seen[0]!.body.input).toContainEqual({ type: 'function_call', call_id: 'call_1', ...fn });
    expect(seen[0]!.body.input).not.toContainEqual(reasoning);
  });

  it('rejects a broken meter, failed response and incomplete call in a supposedly complete answer', async () => {
    for (const bad of [
      { status: 'completed', output: [output], usage: { input_tokens: 1 } },
      { status: 'failed', output: [output], usage },
      { status: 'completed', output: [{ ...output, status: 'incomplete' }], usage },
      { status: 'completed', output: [{ ...output, call_id: undefined }], usage },
    ]) {
      stubFetch(200, bad);
      await expect(connectorOf(backend).complete({ ...CALL, maxTokens: 128 })).rejects.toBeInstanceOf(UpstreamError);
    }
  });

  it('rejects invalid backend options in both setup and startup', async () => {
    const { parseServiceSetup } = await import('../src/service-setup.js');
    const { PlanError } = await import('../src/plan.js');
    for (const invalid of [{ api: 'other' }, { reasoningEffortWithTools: 'invalid effort' }]) {
      const config = { ...service, backend: { ...backend, ...invalid } as never };
      const field = 'backend.' + Object.keys(invalid)[0];
      const parse = () => parseServiceSetup({ kind: 'model', config });
      expect(parse).toThrow(PlanError);
      expect(parse).toThrow('setup.config.' + field);
      expect(() => resolveSellerConfig({ seller: { enabled: true, services: [config] } })).toThrow(field);
    }
  });

  it('refuses unknown protocols and Responses for llama.cpp', () => {
    for (const invalid of [{ api: 'magic' }, { kind: 'llamacpp' }]) {
      expect(() => resolveSellerConfig({ seller: { enabled: true, services: [
        { ...service, backend: { ...backend, ...invalid } as never },
      ] } })).toThrow('backend.api');
    }
  });
});
