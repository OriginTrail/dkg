// SPDX-License-Identifier: Apache-2.0
import { SERVICE_CLASS_INFERENCE } from '@origintrail-official/dkg-chain';
import { leastSizeOf } from './gateway-large.js';
import type { CallShape, PaidAnswer } from './gateway-types.js';
import { inputUnitsUnder } from './large-calls.js';
import { amount } from './views.js';
import {
  resultCommitmentOf, serveResponseFromWire, usesTools,
  type InferenceBody, type LargeTerms, type ServeResult, type ServeUsage,
} from './wire.js';

// Only a subset of a chat request reaches inferenceBodyFromWire. Do not silently drop
// media alongside otherwise valid text and then reserve a paid text completion.
export function hasUnsupportedMedia(call: { messages?: unknown }): boolean {
  return includesMedia(call) || (Array.isArray(call.messages) && call.messages.some(includesMedia));
}

function includesMedia(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const fields = raw as Record<string, unknown>;
  const modes = fields.modalities;
  if (modes != null && !(Array.isArray(modes) && modes.length === 1 && modes[0] === 'text')) return true;
  return ['audio', 'input_audio', 'image', 'image_url', 'images', 'video', 'video_url', 'attachments'].some(key => {
    const value = fields[key];
    return value != null && !(Array.isArray(value) && value.length === 0);
  });
}

/**
 * A chat completion's shape: an inference budget, the units its input and `max_tokens` can take, a seller that takes
 * tools when it has any, and OpenAI's answer: the text or the tool calls, the finish reason, and the usage, split into
 * prompt and completion tokens when the seller said how and that adds up to the receipt's units, else the total alone.
 */
export function chatShape(serviceId: string, model: string, body: InferenceBody) {
  const json = JSON.stringify(body);
  return {
    serviceId,
    serviceClass: SERVICE_CLASS_INFERENCE,
    maxUnits: unitsBound(body),
    unitsUnder: (terms: LargeTerms) => unitsBound(body, terms),
    needs: { tools: usesTools(body), size: leastSizeOf(json, body.messages.length) },
    json,
    read: serveResponseFromWire,
    commitmentOf: resultCommitmentOf,
    answer(result, served) {
      const { content, tool_calls: toolCalls, finish_reason: finish } = result;
      const { receipt } = served;
      const split = usageOf(served.usage, receipt.units);
      return {
        id: served.callId,
        object: 'chat.completion',
        created: receipt.completedAt,
        model,
        choices: [{
          index: 0,
          message: toolCalls ? { role: 'assistant', content, tool_calls: toolCalls } : { role: 'assistant', content },
          finish_reason: finish ?? (toolCalls ? 'tool_calls' : 'stop'),
        }],
        usage: split
          ? { prompt_tokens: split.promptTokens, completion_tokens: split.completionTokens, total_tokens: Number(receipt.units) }
          : { total_tokens: Number(receipt.units) },
        marketplace: {
          callId: served.callId, serviceId, seller: Number(served.seller), units: Number(receipt.units),
          ...amount('value', receipt.valueWei), ...amount('budgetLeft', served.budgetLeft),
        },
      };
    },
  } satisfies CallShape<ServeResult>;
}

type ChatCompletionAnswer = ReturnType<ReturnType<typeof chatShape>['answer']>;

/** The most units a call can take: the most its input can (`inputUnitsUnder`, as its seller counts it), and `max_tokens`. */
export function unitsBound(body: InferenceBody, terms?: LargeTerms): bigint {
  return inputUnitsUnder(body, terms) + BigInt(body.max_tokens);
}

/** A seller's split of a call's units, when it adds up to the receipt's: it is not signed, and the receipt's units are. */
function usageOf(usage: ServeUsage | undefined, units: bigint): ServeUsage | undefined {
  return usage && BigInt(usage.promptTokens) + BigInt(usage.completionTokens) === units ? usage : undefined;
}

// Only chat successes carry an HTTP streaming preference. Refusals stay JSON.
export type GatewayChatAnswer = PaidAnswer<ChatCompletionAnswer> & (
  | { kind: 'refusal' }
  | { kind: 'completion'; stream: boolean }
);
