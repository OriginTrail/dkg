// SPDX-License-Identifier: Apache-2.0
import type { CompletionCall, ConnectorSettings } from './connector.js';

// Reconstruct a stateless turn from the buyer's chat history. The identifiers
// linking function results to calls are call_id, never the provider item id.
export function responsesRequest(settings: ConnectorSettings, call: CompletionCall) {
  const input: unknown[] = [];
  for (const m of call.messages) {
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
    model: settings.model, input, store: false, stream: false, max_output_tokens: call.maxTokens,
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
export function responsesChoice(raw: unknown) {
  if (!record(raw) || !Array.isArray(raw.output)) return null;
  const reason = record(raw.incomplete_details) ? raw.incomplete_details.reason : undefined;
  const partial = raw.status === 'incomplete';
  if (partial ? reason !== 'max_output_tokens' && reason !== 'content_filter' : raw.status !== 'completed') return null;
  const text: string[] = [];
  const calls = [];
  for (const item of raw.output) {
    if (!record(item)) return null;
    if (item.type === 'reasoning') continue;
    if (item.type === 'function_call') {
      if (partial || (item.status !== undefined && item.status !== 'completed')) return null;
      calls.push({ type: 'function', id: item.call_id, function: { name: item.name, arguments: item.arguments } });
    } else if (item.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)) {
      for (const part of item.content) {
        if (!record(part) || part.type !== 'output_text' || typeof part.text !== 'string') return null;
        text.push(part.text);
      }
    } else {
      return null;
    }
  }
  const message = { content: text.length ? text.join('') : null, tool_calls: calls.length ? calls : undefined };
  const finish_reason = partial ? (reason === 'content_filter' ? 'content_filter' : 'length') : undefined;
  // output_tokens already includes the reasoning_tokens breakdown.
  const usage = record(raw.usage) ? { prompt_tokens: raw.usage.input_tokens, completion_tokens: raw.usage.output_tokens } : undefined;
  return { choices: [{ message, finish_reason }], usage };
}
