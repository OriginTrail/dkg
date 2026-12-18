// SPDX-License-Identifier: Apache-2.0
import type { CompletionCall } from './connector.js';
import type { Answer } from './wire.js';

export type ScopedCall = CompletionCall & { continuationScope?: string };

// The connector validates the answer and both meter values before allowing
// the adapter to retain state for a subsequent call.
export interface CompletionApi {
  path: string;
  minOutputTokens?: number;
  request(call: ScopedCall): unknown;
  decode(raw: unknown, call: ScopedCall): { failed: true } | {
    failed?: false;
    message: unknown;
    finishReason: unknown;
    promptTokens: unknown;
    completionTokens: unknown;
    accepted?(answer: Answer, outputTokens: number): void;
  } | null;
}
