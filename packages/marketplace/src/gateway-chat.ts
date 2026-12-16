// SPDX-License-Identifier: Apache-2.0
import { SERVICE_CLASS_INFERENCE } from '@origintrail-official/dkg-chain';
import type { CallShape, GatewayAnswer } from './gateway.js';
import { inputUnitsBound } from './seller-bounds.js';
import { amount } from './views.js';
import {
  resultCommitmentOf, serveResponseFromWire, usesTools,
  type InferenceBody, type ServeResult, type ServeUsage,
} from './wire.js';

/**
 * A chat completion's shape: an inference budget, the units its input and `max_tokens` can take, a seller that takes
 * tools when it has any, and OpenAI's answer: the text or the tool calls, the finish reason, and the usage, split into
 * prompt and completion tokens when the seller said how and that adds up to the receipt's units, else the total alone.
 */
export function chatShape(serviceId: string, model: string, body: InferenceBody) {
  return {
    serviceId,
    serviceClass: SERVICE_CLASS_INFERENCE,
    maxUnits: unitsBound(body),
    needs: { tools: usesTools(body) },
    body,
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

/** The most units a call can take: the most its input can (`inputUnitsBound`, as its seller counts it), and `max_tokens`. */
export function unitsBound(body: InferenceBody): bigint {
  return inputUnitsBound(body) + BigInt(body.max_tokens);
}

/** A seller's split of a call's units, when it adds up to the receipt's: it is not signed, and the receipt's units are. */
function usageOf(usage: ServeUsage | undefined, units: bigint): ServeUsage | undefined {
  return usage && BigInt(usage.promptTokens) + BigInt(usage.completionTokens) === units ? usage : undefined;
}

export type GatewayChatAnswer =
  | (GatewayAnswer & { kind: 'refusal' })
  | { kind: 'completion'; stream: boolean; status: 200; body: ChatCompletionAnswer; headers?: Record<string, string> };

// The success encoder is chatShape.answer. Check its discriminant and single
// choice here, at the return from the generic paid-call path.
function isCompletion(value: unknown): value is ChatCompletionAnswer {
  return typeof value === 'object' && value !== null && 'object' in value && value.object === 'chat.completion'
    && 'choices' in value && Array.isArray(value.choices) && value.choices.length === 1
    && value.choices[0]?.message?.role === 'assistant';
}

export function chatResult(answer: GatewayAnswer, stream: boolean): GatewayChatAnswer {
  if (answer.status !== 200) return { ...answer, kind: 'refusal' };
  if (!isCompletion(answer.body)) throw new Error('Invalid chat completion from the paid call');
  return { ...answer, status: 200, body: answer.body, kind: 'completion', stream };
}
