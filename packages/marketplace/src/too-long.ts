// SPDX-License-Identifier: Apache-2.0

/**
 * Whether a backend refused a call because it has more tokens than the model takes: the one refusal of a backend that
 * its buyer can answer, with a shorter conversation. Backends share no code for it, so the few usual wordings count too.
 */

/** The statuses a backend refuses such a call with. */
const STATUSES: ReadonlySet<number> = new Set([400, 413, 422]);

/** `error.code` of the backends that name it. */
const CODES: ReadonlySet<string> = new Set(['context_length_exceeded']);

/** Of the input, or of the input and the output limit together: a shorter conversation or a lower limit fits. */
const WORDINGS: readonly RegExp[] = [
  /\binput tokens exceed the configured limit\b/i,
  /\bmaximum context length\b/i,
  /\bprompt is too long\b/i,
  /\bexceeds? the available context size\b/i,
  /\binput token count\b[^.]{0,40}\bexceeds the maximum number of tokens allowed\b/i,
  /\bexceed context limit\b/i,
  /\bmaximum prompt length\b/i,
  /`inputs` tokens \+ `max_new_tokens` must be <=/i,
  /\binput length exceeds the context length\b/i,
];

/**
 * `body` is the backend's answer as decoded: OpenAI's `error`, or its bare text, or a `message` without one; some
 * backends send it as a list of one.
 */
export function refusedAsTooLong(status: number, body: unknown): boolean {
  if (!STATUSES.has(status)) return false;
  const answer = (Array.isArray(body) && body.length === 1 ? body[0] : body) as { error?: unknown; message?: unknown } | null;
  const error = answer?.error ?? answer?.message;
  const { code, message } = (typeof error === 'string' ? { message: error } : error ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code === 'string' && CODES.has(code)) return true;
  return typeof message === 'string' && WORDINGS.some((w) => w.test(message));
}
