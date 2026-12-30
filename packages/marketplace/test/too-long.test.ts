// SPDX-License-Identifier: Apache-2.0
/** Which refusals of a backend say that a call has more tokens than its model takes (too-long.ts), and how a buyer reads one. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SERVE_ERRORS, connectorOf, refusal } from '../src/index.js';
import { refusedAsTooLong } from '../src/too-long.js';
import { callResponseFromWire, refusalFromWire, serveResponseFromWire } from '../src/wire.js';

const said = (message: string, more: object = {}) => ({ error: { message, ...more } });

describe('a backend\'s refusal of a call too long for its model', () => {
  it.each<[string, number, unknown]>([
    ['by its code', 400, said('synthetic words', { code: 'context_length_exceeded' })],
    ['by its code, whatever the words', 400, said('max_tokens is too large', { code: 'context_length_exceeded' })],
    ['the configured limit', 400, said('Input tokens exceed the configured limit of 922000 tokens. Your messages resulted in 923496 tokens. Please reduce the length of the messages.')],
    ['the maximum context length', 400, said("This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens.")],
    ['a prompt that is too long', 400, said('prompt is too long: 208310 tokens > 200000 maximum')],
    ['the available context size', 400, said('the request exceeds the available context size, try increasing it', { code: 400 })],
    ['the available context size, counted', 400, said('request (9000 tokens) exceeds the available context size (8192 tokens), try increasing it')],
    ['the maximum number of tokens allowed', 400, said('The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).')],
    ['an output limit too large for a grown conversation', 400,
      said("'max_tokens' or 'max_completion_tokens' is too large: 1000. This model's maximum context length is 4096 tokens and your request has 4000 input tokens (1000 > 4096 - 4000).")],
    ['a bare text', 400, { error: 'Prompt is too long' }],
    ['status 413', 413, said('prompt is too long')],
    ['status 422', 422, said('prompt is too long')],
  ])('is known: %s', (_name, status, body) => {
    expect(refusedAsTooLong(status, body)).toBe(true);
  });

  // These wordings and shapes are from memory, not from a recorded answer.
  it.each<[string, number, unknown]>([
    ['a message without an error', 400, { object: 'error', message: "This model's maximum context length is 4096 tokens. However, you requested 5000 tokens.", code: 400 }],
    ['a list of one', 400, [said('The input token count (1200000) exceeds the maximum number of tokens allowed (1048576).')]],
    ['the context limit', 400, said('input length and `max_tokens` exceed context limit: 197202 + 21333 > 200000, decrease input length or `max_tokens` and try again')],
    ['the maximum prompt length', 400, { code: 'invalid argument', error: "This model's maximum prompt length is 131072 but the request contains 537812 tokens." }],
    ['input and output limit', 422, { error: 'Input validation error: `inputs` tokens + `max_new_tokens` must be <= 4096. Given: 4000 `inputs` tokens and 200 `max_new_tokens`' }],
    ['the context length', 400, said('the input length exceeds the context length')],
  ])('is known by wordings and shapes given from memory: %s', (_name, status, body) => {
    expect(refusedAsTooLong(status, body)).toBe(true);
  });

  it.each<[string, number, unknown]>([
    ['a wrong parameter', 400, said("Unsupported parameter: 'temperature' is not supported with this model.", { code: 'unsupported_parameter' })],
    ['an unknown model', 404, said('The model does not exist: maximum context length unknown', { code: 'model_not_found' })],
    ['too many output tokens', 400, said('max_tokens is too large: 200000. This model supports at most 16384 completion tokens, whereas you provided 200000.', { code: 'invalid_value' })],
    ['a body too large for a proxy', 413, null],
    ['a rate limit', 429, said('Request too large: prompt is too long', { code: 'context_length_exceeded' })],
    ['a failure', 500, said('maximum context length')],
    ['no words', 400, {}],
    ['no text', 400, said(7 as unknown as string, { code: 7 })],
    ['an empty list', 400, []],
    ['a list of several', 400, [said('prompt is too long'), said('prompt is too long')]],
    ['a list of nothing', 400, [null]],
    ['a message about a field', 400, { object: 'error', message: "Invalid 'user': string too long. Expected a string with maximum length 64." }],
    ['a limit on images', 400, said('the number of images must be <= 4')],
    ['a wrong output limit', 400, said('`max_new_tokens` must be strictly positive')],
    ['no error', 400, { error: null }],
  ])('is not taken for one: %s', (_name, status, body) => {
    expect(refusedAsTooLong(status, body)).toBe(false);
  });

  it('is read by the connector from the whole answer, past what its own words keep of it', async () => {
    const connector = connectorOf({ kind: 'openai', baseUrl: 'http://127.0.0.1:9/v1', model: 'synthetic' });
    const words = `${'a synthetic word '.repeat(20)}: this model's maximum context length is 8192 tokens`;
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(said(words)), { status: 400 }));
    const refused = await connector.complete({ messages: [{ role: 'user', content: 'q' }], maxTokens: 5 }).catch((err: unknown) => err);
    expect(refused).toMatchObject({ name: 'UpstreamError', status: 400, tooLong: true });
    expect((refused as Error).message).not.toContain('maximum context length');
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify(said('unknown parameter')), { status: 400 }));
    await expect(connector.complete({ messages: [{ role: 'user', content: 'q' }], maxTokens: 5 })).rejects.toMatchObject({ status: 400, tooLong: false });
  });
  afterEach(() => { vi.unstubAllGlobals(); });
});

describe('the refusal on the wire', () => {
  const tooLong = { ...refusal('BadRequest', 'refused'), tooLong: true };

  it('keeps its field for a buyer that reads it, on a BadRequest alone and when it says true alone', () => {
    expect(serveResponseFromWire(tooLong)).toEqual(tooLong);
    expect(callResponseFromWire(tooLong)).toEqual(tooLong);
    for (const other of ['yes', 1, false, null, {}]) expect(refusalFromWire({ ...tooLong, tooLong: other })).toEqual(refusal('BadRequest', 'refused'));
    expect(refusalFromWire({ ...tooLong, code: 'Unavailable' })).not.toHaveProperty('tooLong');
  });

  it('is a plain BadRequest to a buyer on 10.2.8', () => {
    // How 10.2.8 reads a refusal: these four fields, a code it knows, and nothing of any other field.
    const as1028 = (raw: Record<string, unknown>) => {
      if (typeof raw.code !== 'string' || !Object.hasOwn(SERVE_ERRORS, raw.code) || typeof raw.retry !== 'boolean') throw new Error('no answer');
      if (raw.message !== undefined && typeof raw.message !== 'string') throw new Error('no answer');
      return { ok: false, code: raw.code, retry: raw.retry, ...(raw.message === undefined ? {} : { message: raw.message }) };
    };
    expect(as1028(tooLong)).toEqual({ ok: false, code: 'BadRequest', retry: false, message: 'refused' });
    // No code was added: 10.2.8 takes one it does not know for no answer.
    expect(Object.keys(SERVE_ERRORS)).toHaveLength(19);
  });
});
