// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a backend refused a call because it has more tokens than the model takes: the one refusal of a backend that
 * its buyer can answer, with a shorter conversation. Backends share no code for it, so the few usual wordings count too.
 */

/** The statuses a backend refuses such a call with. */
const STATUSES: ReadonlySet<number> = new Set([400, 413, 422]);

/** `error.code` of the backends that name it. */
const CODES: ReadonlySet<string> = new Set(['context_length_exceeded']);

const WORDINGS: readonly RegExp[] = [
  /\binput tokens exceed the configured limit\b/i,
  /\bmaximum context length\b/i,
  /\bprompt is too long\b/i,
  /\bexceeds? the available context size\b/i,
  /\binput token count\b[^.]{0,40}\bexceeds the maximum number of tokens allowed\b/i,
];

/** The output limit alone is too large, which some backends explain with the model's context: no shorter conversation helps. */
const OUTPUT_LIMIT = /\bmax_(?:completion_|output_)?tokens\b['"`]? is too large\b/i;

/** `body` is the backend's answer as decoded: OpenAI's `error`, or its bare text. */
export function refusedAsTooLong(status: number, body: unknown): boolean {
  if (!STATUSES.has(status)) return false;
  const error = (body as { error?: unknown } | null)?.error;
  const { code, message } = (typeof error === 'string' ? { message: error } : error ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code === 'string' && CODES.has(code)) return true;
  return typeof message === 'string' && !OUTPUT_LIMIT.test(message) && WORDINGS.some((w) => w.test(message));
}
