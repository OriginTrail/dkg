// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import type { Answer, ChatMessage } from './wire.js';
import type { CompletionCall, ConnectorSettings } from './connector.js';
import type { CompletionApi, ScopedCall } from './completion-api.js';

const RESPONSES_MIN_OUTPUT = 16;

// Store only opaque, encrypted continuations, scoped to one seller connector,
// subscription and exact visible message prefix. No provider state crosses the
// buyer wire. On eviction, restart or a different seller, replay visible history.
const MAX_CONTINUATIONS = 128;
const MAX_BYTES = 4 * 1024 * 1024;

function visible(m: ChatMessage) {
  if (m.role === 'tool') return [m.role, m.tool_call_id, m.content];
  if (m.role === 'assistant') return [m.role, m.content, m.tool_calls?.map(c => [c.id, c.function.name, c.function.arguments])];
  return [m.role, m.content];
}

function prefixOf(call: ScopedCall) {
  return createHash('sha256').update(JSON.stringify([call.continuationScope]));
}

export class ResponseContinuations {
  private entries = new Map<string, { value: string; units: number }>();
  private bytes = 0;

  get(key: string, room: number): { items: unknown[]; units: number } | undefined {
    const stored = this.entries.get(key);
    return stored && stored.units <= room
      ? { items: JSON.parse(stored.value), units: stored.units } : undefined;
  }

  save(call: ScopedCall, answer: Answer, raw: unknown, outputTokens: number): void {
    if (!answer.tool_calls || !record(raw) || !Array.isArray(raw.output)) return;
    if (!raw.output.some(item => record(item) && item.type === 'reasoning' && typeof item.encrypted_content === 'string')) return;
    const prefix = prefixOf(call);
    for (const m of call.messages) prefix.update(JSON.stringify(visible(m)));
    const key = prefix.update(JSON.stringify(visible({ role: 'assistant', ...answer }))).digest('hex');
    const value = JSON.stringify(raw.output);
    const bytes = Buffer.byteLength(value);
    if (bytes > MAX_BYTES) return;
    const remove = (id: string) => {
      this.bytes -= Buffer.byteLength(this.entries.get(id)!.value);
      this.entries.delete(id);
    };
    if (this.entries.has(key)) remove(key);
    while (this.entries.size >= MAX_CONTINUATIONS || this.bytes + bytes > MAX_BYTES) remove(this.entries.keys().next().value!);
    // Bound both the serialized items and the reasoning they stand for.
    // Count the whole previous output even though the visible part is
    // already budgeted. Leave room for per-item template overhead too.
    const units = Math.max(bytes, outputTokens) + raw.output.length * 8;
    this.entries.set(key, { value, units });
    this.bytes += bytes;
  }
}

function requestsEncryptedReasoning(settings: ConnectorSettings, call: CompletionCall): boolean {
  const effort = settings.reasoningEffortWithTools;
  return !!call.tools?.length && !!effort && effort !== 'none';
}

// Reconstruct a stateless turn from the buyer's chat history. The identifiers
// linking function results to calls are call_id, never the provider item id.
export function responsesRequest(settings: ConnectorSettings, call: ScopedCall, continuations: ResponseContinuations) {
  const input: unknown[] = [];
  // Seller.run has already subtracted the visible input bound from the
  // signed cap. Fund any replay from the remaining allowance before sending
  // the request. Keep at least half for the answer and respect the API floor.
  let reserved = 0;
  const replayLimit = Math.min(Math.floor(call.maxTokens / 2), call.maxTokens - RESPONSES_MIN_OUTPUT);
  const prefix = prefixOf(call);
  for (const m of call.messages) {
    prefix.update(JSON.stringify(visible(m)));
    if (m.role === 'assistant' && m.tool_calls) {
      const replay = continuations.get(prefix.copy().digest('hex'), replayLimit - reserved);
      if (replay) {
        reserved += replay.units;
        for (const item of replay.items) input.push(item);
        continue;
      }
    }
    if (m.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: m.tool_call_id, output: m.content });
      continue;
    }
    if (m.content !== null) input.push({ role: m.role, content: m.content });
    if (m.role === 'assistant') {
      for (const c of m.tool_calls ?? []) {
        input.push({ type: 'function_call', call_id: c.id, name: c.function.name, arguments: c.function.arguments });
      }
    }
  }
  const choice = call.tool_choice;
  return {
    model: settings.model, input, store: false, stream: false, max_output_tokens: call.maxTokens - reserved,
    ...(requestsEncryptedReasoning(settings, call) ? { include: ['reasoning.encrypted_content'] } : {}),
    ...(typeof settings.temperature === 'number' ? { temperature: settings.temperature } : {}),
    ...(call.tools ? {
      // Chat function schemas are non-strict unless explicitly marked.
      tools: call.tools.map(t => ({ ...t.function, type: 'function', strict: t.function.strict ?? false })),
      tool_choice: typeof choice === 'object' ? { type: 'function', name: choice.function.name } : choice,
      parallel_tool_calls: call.parallel_tool_calls,
      ...(settings.reasoningEffortWithTools ? { reasoning: { effort: settings.reasoningEffortWithTools } } : {}),
    } : {}),
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Adapt to the connector's existing answer and metering validators. Invalid
// or truncated tool calls must never be handed to the buyer for execution.
function responsesChoice(raw: unknown) {
  if (!record(raw)) return null;
  if (raw.status === 'failed') return { failed: true } as const;
  if (!Array.isArray(raw.output)) return null;
  const reason = record(raw.incomplete_details) ? raw.incomplete_details.reason : undefined;
  const partial = raw.status === 'incomplete';
  if (partial ? reason !== 'max_output_tokens' && reason !== 'content_filter' : raw.status !== 'completed') return null;
  const text: string[] = [];
  const calls = [];
  for (const item of raw.output) {
    if (!record(item)) return null;
    if (item.type === 'reasoning') continue;
    if (item.type === 'function_call') {
      // Like Chat Completions, a stopped answer serves text alone. Even a
      // complete first call may be part of a truncated batch of calls.
      if (partial) continue;
      if (item.status !== undefined && item.status !== 'completed') return null;
      calls.push({ type: 'function', id: item.call_id, function: { name: item.name, arguments: item.arguments } });
    } else if (item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (!record(part)) return null;
        if (part.type === 'output_text' && typeof part.text === 'string') text.push(part.text);
        else if (part.type === 'refusal' && typeof part.refusal === 'string' && part.refusal.trim()) text.push(part.refusal);
        else return null;
      }
    } else {
      return null;
    }
  }
  const message = { content: text.length || partial ? text.join('') : null, tool_calls: calls.length ? calls : undefined };
  const finishReason = partial ? (reason === 'content_filter' ? 'content_filter' : 'length') : undefined;
  // output_tokens already includes the reasoning_tokens breakdown.
  const usage = record(raw.usage) ? raw.usage : undefined;
  return { message, finishReason, promptTokens: usage?.input_tokens, completionTokens: usage?.output_tokens };
}

export function responsesApi(settings: ConnectorSettings): CompletionApi {
  if (settings.kind !== 'openai') throw new Error('Responses requires an OpenAI backend');
  const continuations = new ResponseContinuations();
  return {
    path: 'responses',
    minOutputTokens: RESPONSES_MIN_OUTPUT,
    request: call => responsesRequest(settings, call, continuations),
    decode(raw, call) {
      const decoded = responsesChoice(raw);
      if (!decoded || 'failed' in decoded || !requestsEncryptedReasoning(settings, call)) return decoded;
      return {
        ...decoded,
        accepted: (answer, outputTokens) => continuations.save(call, answer, raw, outputTokens),
      };
    },
  };
}
