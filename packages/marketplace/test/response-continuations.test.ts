// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { ResponseContinuations, responsesRequest } from '../src/responses.js';
import type { Answer } from '../src/wire.js';

const settings = { kind: 'openai', model: 'test', baseUrl: 'https://example.invalid', api: 'responses' } as const;
const fn = { name: 'lookup', arguments: '{}' };
const call = { type: 'function_call', call_id: 'c1', ...fn };
const result = { type: 'function_call_output', call_id: 'c1', output: 'value' };
const answer: Answer = { content: null, tool_calls: [{ type: 'function', id: 'c1', function: fn }] };
const user = (content: string) => ({ role: 'user' as const, content });

function fixture() {
  const cache = new ResponseContinuations();
  const save = (id: string, bytes = 20) => {
    const output = [{ type: 'reasoning', encrypted_content: 'x'.repeat(bytes) }, call];
    cache.save({ messages: [user(id)], maxTokens: 512 }, answer, { output }, 120);
  };
  function check(id: string, replay: boolean) {
    // A large synthetic allowance isolates eviction from the replay budget.
    const { input } = responsesRequest(settings, { maxTokens: 16_000_000, messages: [
      user(id), { role: 'assistant', ...answer }, { role: 'tool', tool_call_id: 'c1', content: 'value' },
    ] }, cache);
    expect(input.some(item => (item as { type?: string }).type === 'reasoning')).toBe(replay);
    expect(input.slice(-2)).toEqual([call, result]);
  }
  return { save, check };
}

describe('Responses tool continuation bounds', () => {
  it('reserves serialized bytes when they exceed the reported token count', () => {
    const cache = new ResponseContinuations();
    const reasoning = { type: 'reasoning', encrypted_content: 'x'.repeat(2000) };
    const output = [reasoning, call];
    cache.save({ maxTokens: 256, messages: [user('q')] }, answer, { output }, 20);
    const replay = (maxTokens: number) => responsesRequest(settings, { maxTokens, messages: [
      user('q'), { role: 'assistant', ...answer }, { role: 'tool', tool_call_id: 'c1', content: 'value' },
    ] }, cache);
    const units = Buffer.byteLength(JSON.stringify(output)) + 16;
    expect(replay(2048)).toMatchObject({ input: [user('q'), call, result], max_output_tokens: 2048 });
    expect(replay(2 * units)).toMatchObject({ input: [user('q'), reasoning, call, result], max_output_tokens: units });
  });

  it('reserves replay cumulatively and keeps the next visible function call and result', () => {
    const cache = new ResponseContinuations();
    const first = { type: 'reasoning', encrypted_content: 'first' };
    const second = { type: 'reasoning', encrypted_content: 'second' };
    const next = { ...answer, tool_calls: [{ type: 'function' as const, id: 'c2', function: fn }] };
    const nextCall = { ...call, call_id: 'c2' };
    const nextResult = { ...result, call_id: 'c2' };
    const start = { maxTokens: 2048, messages: [user('q')] };
    const middle = { ...start, messages: [...start.messages, { role: 'assistant' as const, ...answer },
      { role: 'tool' as const, tool_call_id: 'c1', content: 'value' }] };
    const messages = [...middle.messages, { role: 'assistant' as const, ...next },
      { role: 'tool' as const, tool_call_id: 'c2', content: 'value' }];
    // Each reservation costs 584 output tokens and 8 units per output item.
    cache.save(start, answer, { output: [first, call] }, 584);
    cache.save(middle, next, { output: [second, nextCall] }, 584);
    expect(responsesRequest(settings, { messages, maxTokens: 2048 }, cache)).toMatchObject({
      input: [user('q'), first, call, result, nextCall, nextResult], max_output_tokens: 1448,
    });
    // At the inclusive boundary both entries fit, proving the second was cached.
    expect(responsesRequest(settings, { messages, maxTokens: 2400 }, cache)).toMatchObject({
      input: [user('q'), first, call, result, second, nextCall, nextResult], max_output_tokens: 1200,
    });
  });

  it('evicts only the oldest entry after 128 unique histories', () => {
    const { save, check } = fixture();
    for (let i = 0; i < 128; i++) save(String(i));
    check('0', true);
    save('128');
    check('0', false);
    check('1', true);
    check('128', true);
  });

  it('evicts by aggregate bytes and skips an oversized entry without flushing its peers', () => {
    const { save, check } = fixture();
    save('a', 2_200_000);
    save('b', 2_200_000);
    check('a', false);
    check('b', true);
    save('c', 4 * 1024 * 1024);
    check('c', false);
    check('b', true);
  });

  it('releases the bytes of a replaced entry and accounts for its new size', () => {
    const { save, check } = fixture();
    save('a', 3_000_000);
    save('a', 1_000_000);
    save('b', 3_000_000);
    check('a', true);
    check('b', true);
    save('c', 400_000);
    check('a', false);
    check('b', true);
    check('c', true);
  });
});
