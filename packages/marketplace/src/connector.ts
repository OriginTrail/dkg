// SPDX-License-Identifier: Apache-2.0

/**
 * A seller's backend for a service (OT-RFC-27): an OpenAI-compatible chat
 * completions endpoint, of one of two kinds:
 *   - `openai`, an upstream API. Its key is read, at each call, from the
 *     environment variable the settings name, and is never stored;
 *   - `llamacpp`, local weights behind llama.cpp's server, on loopback only.
 * It returns the text, or the tools the model called, and what the backend
 * counted: input and output tokens. A call with tools sends them, with
 * `tool_choice` and `parallel_tool_calls`; a call without sends what 10.1.0 sent.
 *
 * How the output limit and the temperature are sent is the backend's, per
 * service (`maxTokensField`, `temperature`). OpenAI's own API
 * (api.openai.com) gets `max_completion_tokens` and no temperature, which its
 * reasoning models (GPT-5 and on) need, as they refuse `max_tokens` and any
 * temperature but the default; every other backend `max_tokens` and a
 * temperature of 0, as in 10.1.0. A call with tools also sends the
 * `reasoning_effort` its service names (`reasoningEffortWithTools`), and none
 * by default: some OpenAI reasoning models take function tools on chat
 * completions only with `none`. A backend that refuses a call has its own
 * words for why in the error and the seller's log, cut short, the key never,
 * and the error carries the HTTP status it answered (`UpstreamError.status`).
 */
import { RESPONSES_MIN_OUTPUT, ResponseContinuations, requestsEncryptedReasoning, responsesRequest, responsesChoice } from './responses.js';
import { readFile } from 'node:fs/promises';
import { WireError, answerFromWire, type Answer, type FinishReason, type InferenceBody } from './wire.js';

/**
 * A backend's answer (`Answer`: text, or the tools the model called, with text or none), and what it counted. Its
 * `finishReason` is said when the backend says `length` or `content_filter`; `stop` and `tool_calls` go without saying.
 */
export type Completion = Answer & {
  finishReason?: FinishReason;
  promptTokens: number;
  completionTokens: number;
};

/**
 * A call as its backend is asked it: the call's body (`InferenceBody`), its tool options named as there, and its
 * output limit as `maxTokens`, which the seller cuts to what the request pays for and the backend gets in its own field
 * (`maxTokensField`). Tool options without tools are not sent.
 */
export type CompletionCall = Omit<InferenceBody, 'max_tokens'> & { maxTokens: number };

export interface Connector {
  /** Minimum output allowance needed before dispatch, including after a seller clips the signed cap. */
  readonly minOutputTokens?: number;
  readonly kind: 'openai' | 'llamacpp';
  /** The backend's host and port, from its base URL: never its path, query or credentials. */
  readonly host?: string;
  complete(call: CompletionCall, continuationScope?: string): Promise<Completion>;
  /**
   * Whether the backend answers, at no cost: its model list (`GET <baseUrl>/models`), which spends no tokens, with the
   * key its calls send. Throws `UpstreamError`, with the backend's own words, when it does not answer, or answers with
   * an error.
   */
  probe?(): Promise<void>;
}

export interface ConnectorSettings {
  /** Defaults to chat completions. Responses is opt-in for each OpenAI service. */
  api?: 'chat-completions' | 'responses';
  kind: 'openai' | 'llamacpp';
  /** The API's base, as OpenAI clients take it, e.g. `http://127.0.0.1:8080/v1`. */
  baseUrl: string;
  /** The backend's own model name. */
  model: string;
  /** The environment variable that holds the upstream's key, if it needs one. */
  apiKeyEnv?: string;
  /** Or the file that holds it, which only the node's user reads: where a key pasted on the node's pages is kept. */
  apiKeyFile?: string;
  timeoutMs?: number;
  /** The field the output limit goes in. By default `max_completion_tokens` for api.openai.com, `max_tokens` elsewhere. */
  maxTokensField?: MaxTokensField;
  /** The temperature sent; `null` sends none, for the backend's default. By default none for api.openai.com, 0 elsewhere. */
  temperature?: number | null;
  /**
   * The `reasoning_effort` sent with a call that carries tools, e.g. `none`; by default none is sent, for the model's
   * own. Some OpenAI reasoning models refuse function tools on chat completions at any effort but `none`.
   */
  reasoningEffortWithTools?: string;
}

export type MaxTokensField = 'max_tokens' | 'max_completion_tokens';

export const MAX_TOKENS_FIELDS: readonly MaxTokensField[] = ['max_tokens', 'max_completion_tokens'];

/** OpenAI's own API, whose reasoning models take `max_completion_tokens` and only the default temperature. */
const OPENAI_API_HOST = 'api.openai.com';

/** How a backend is sent a call's output limit and temperature: its settings, or the defaults for its host. */
export function requestShapeOf(settings: Pick<ConnectorSettings, 'baseUrl' | 'maxTokensField' | 'temperature'>): {
  maxTokensField: MaxTokensField;
  temperature: number | null;
} {
  const openai = new URL(settings.baseUrl).hostname.toLowerCase() === OPENAI_API_HOST;
  return {
    maxTokensField: settings.maxTokensField ?? (openai ? 'max_completion_tokens' : 'max_tokens'),
    temperature: settings.temperature !== undefined ? settings.temperature : (openai ? null : 0),
  };
}

/** How long a backend's own words for a refusal may be, in the error and the log. */
const BACKEND_MESSAGE_CHARS = 200;

/**
 * The backend's words for why it refused a call (OpenAI's `error.message`, or a bare `error` text), on one line,
 * cut to `BACKEND_MESSAGE_CHARS`, with the key, the user and password of the backend's address (`credentials`, as
 * `credentialsOf` gives them), anything shaped as an API key and any bearer token taken out, and any URL cut to its
 * scheme and host. `undefined` when the answer says none.
 */
export function backendMessageOf(body: unknown, key: string | undefined, credentials: readonly string[] = []): string | undefined {
  const error = (body as { error?: unknown } | null)?.error;
  const raw = typeof error === 'string' ? error : (error as { message?: unknown } | undefined)?.message;
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  return cleanWords(raw, key, credentials);
}

/** Words for the operator, as `backendMessageOf` gives a backend's: on one line, cut short, with no key in them and any URL cut to its scheme and host. */
function cleanWords(raw: string, key: string | undefined, credentials: readonly string[]): string {
  // The key and the address's user and password go first, as they were sent or written, before their control
  // characters and spaces, if any, become single spaces; the longest first, so none is left in part.
  let keyless = key ? raw.split(key).join('[redacted]') : raw;
  for (const userinfo of [...credentials].sort((a, b) => b.length - a.length)) keyless = keyless.split(`${userinfo}@`).join('[redacted]@');
  // Control characters become spaces, then every run of space is one: the words on one line.
  const spaced = Array.from(keyless, (c) => (c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f ? ' ' : c)).join('');
  const text = spaced.replace(/\s+/g, ' ').trim()
    .replace(/\bsk-[A-Za-z0-9_*.-]{4,}/g, '[redacted]').replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    // A URL cut to its scheme and host, a user and password (up to the last @ before the host) marked: those, its path
    // and its query may each carry a key, and fetch quotes a URL as it refuses it, as a backend may the one it was sent.
    // The match starts at `://` and leaves the scheme before it as it is, so the time it takes keeps in step with the
    // text's length: one that started at the scheme read a long run of letters and dashes again from each word in it.
    .replace(/:\/\/([^\s/?#]*@)?([^\s/?#@"'<>]*)[^\s"'<>]*/g,
      (_url, userinfo: string | undefined, host: string) => `://${userinfo ? '[redacted]@' : ''}${host}`);
  return text.length > BACKEND_MESSAGE_CHARS ? `${text.slice(0, BACKEND_MESSAGE_CHARS - 1)}…` : text;
}

/** Whether a key can be sent as a header value: visible ASCII alone, which is all a header carries. */
export function isSendableKey(key: string): boolean {
  return /^[\x21-\x7e]+$/.test(key);
}

/** `key`, refused with `refusal`, which never quotes it, when no header can carry it. */
function sendable(key: string, refusal: string): string {
  if (!isSendableKey(key)) throw new UpstreamError(refusal);
  return key;
}

/**
 * A backend that did not answer, in its transport's words, cleaned as a backend's own: an error may quote a header or
 * the address. The address as fetch was given it, with any space or tab in it, is cut to its scheme and host first.
 */
function unanswered(err: unknown, key: string | undefined, credentials: readonly string[], address: Address): UpstreamError {
  const words = (err instanceof Error ? err.message : String(err)).split(address.written).join(address.shown);
  return new UpstreamError(`the backend did not answer: ${cleanWords(words, key, credentials)}`);
}

/** A backend's address as fetch is given it, and as its words show it: its scheme and host, a user and password marked. */
interface Address {
  written: string;
  shown: string;
}

function addressOf(baseUrl: string, base: URL): Address {
  const userinfo = base.username !== '' || base.password !== '' ? '[redacted]@' : '';
  return { written: withoutTrailingSlashes(baseUrl), shown: `${base.protocol}//${userinfo}${base.host}` };
}

/**
 * The user and password a backend's address names, as written and as the URL holds them, encoded and decoded; none
 * when it names neither. fetch refuses such an address in words that quote it as written, with any space or tab in it,
 * which the URL encodes or drops.
 */
function credentialsOf(baseUrl: string, base: URL): string[] {
  if (base.username === '' && base.password === '') return [];
  // As written: after the scheme and its slashes, up to the last @ before the address's path, query or fragment.
  const rest = baseUrl.replace(/^\s*[a-z][a-z0-9+.-]*:[\\/]*/i, '');
  const end = rest.search(/[\\/?#]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  const held = base.password === '' ? base.username : `${base.username}:${base.password}`;
  return [authority.slice(0, Math.max(0, authority.lastIndexOf('@'))), held, decodedOr(held)].filter((userinfo) => userinfo !== '');
}

/** `text` with its %-escapes decoded; as it is when one is not valid. */
function decodedOr(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/**
 * The backend failed or answered without text and token counts: nothing was served. `status` is the HTTP status of
 * a backend that refused the call with one; it is unset when the backend did not answer, or answered with nothing to
 * serve.
 */
export class UpstreamError extends Error {
  readonly status: number | undefined;

  constructor(message: string, status?: number) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status;
  }
}

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** The longest a backend's check waits for its model list. */
export const PROBE_TIMEOUT_MS = 10_000;

/** Drops trailing slashes in one pass; a regular expression for this is slow on a long run of slashes. */
function withoutTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url[end - 1] === '/') end -= 1;
  return url.slice(0, end);
}

/**
 * A backend's connector. `options.apiKey` is a key given for this connector alone, as a test call's pasted key is:
 * kept nowhere else, and taken before the settings' file or environment variable.
 */
export function connectorOf(settings: ConnectorSettings, options: { apiKey?: string } = {}): Connector {
  const base = new URL(settings.baseUrl);
  if (settings.kind === 'llamacpp' && !LOOPBACK.has(base.hostname)) {
    throw new Error(`a llama.cpp backend is served on loopback only, not ${base.hostname}`);
  }
  const responses = settings.api === 'responses' ? new ResponseContinuations() : undefined;
  if (responses && settings.kind !== 'openai') throw new Error('Responses requires an OpenAI backend');
  const endpoint = `${withoutTrailingSlashes(settings.baseUrl)}/${responses ? 'responses' : 'chat/completions'}`;
  const shape = requestShapeOf(settings);
  const credentials = credentialsOf(settings.baseUrl, base);
  const address = addressOf(settings.baseUrl, base);
  /**
   * The upstream's key: the one given, the file's, or the environment variable's, read at each call and trimmed as a
   * header value is. Refused when the settings name one that is missing, and unsent when it holds anything but visible
   * ASCII, which no header carries and an error would quote.
   */
  const keyOf = async (): Promise<string | undefined> => {
    if (options.apiKey !== undefined) return sendable(options.apiKey.trim(), "the backend's key cannot be sent as a header");
    if (settings.apiKeyFile) {
      let key = '';
      try {
        key = (await readFile(settings.apiKeyFile, 'utf8')).trim();
      } catch {
        // Refused below, without the file's name or contents.
      }
      if (!key) throw new UpstreamError("the backend's key file cannot be read");
      return sendable(key, "the backend's key file holds a key that cannot be sent as a header");
    }
    if (!settings.apiKeyEnv) return undefined;
    const key = process.env[settings.apiKeyEnv]?.trim();
    if (!key) throw new UpstreamError(`${settings.apiKeyEnv} is not set`);
    return sendable(key, `${settings.apiKeyEnv} holds a key that cannot be sent as a header`);
  };
  return {
    kind: settings.kind,
    host: base.host,
    ...(responses ? { minOutputTokens: RESPONSES_MIN_OUTPUT } : {}),
    async probe() {
      const key = await keyOf();
      let res: Response;
      try {
        res = await fetch(`${withoutTrailingSlashes(settings.baseUrl)}/models`, {
          headers: key ? { authorization: `Bearer ${key}` } : {},
          signal: AbortSignal.timeout(Math.min(settings.timeoutMs ?? 60_000, PROBE_TIMEOUT_MS)),
        });
      } catch (err) {
        throw unanswered(err, key, credentials, address);
      }
      if (!res.ok) {
        const said = backendMessageOf(await res.json().catch(() => null), key, credentials);
        throw new UpstreamError(`the backend answered ${res.status}${said ? `: ${said}` : ''}`, res.status);
      }
      await res.body?.cancel().catch(() => undefined);
    },
    async complete(input, continuationScope) {
      const call = { ...input, continuationScope };
      const { messages, maxTokens, tools, tool_choice, parallel_tool_calls } = call;
      if (responses && maxTokens < RESPONSES_MIN_OUTPUT) {
        throw new UpstreamError(`Responses requires an allowance of at least ${RESPONSES_MIN_OUTPUT} output tokens`, 400);
      }
      const key = await keyOf();
      let res: Response;
      try {
        res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}) },
          body: JSON.stringify(responses ? responsesRequest(settings, call, responses) : {
            model: settings.model, messages, [shape.maxTokensField]: maxTokens,
            ...(shape.temperature !== null ? { temperature: shape.temperature } : {}),
            stream: false,
            ...(tools ? {
              tools,
              ...(tool_choice !== undefined ? { tool_choice } : {}),
              ...(parallel_tool_calls !== undefined ? { parallel_tool_calls } : {}),
              ...(settings.reasoningEffortWithTools !== undefined ? { reasoning_effort: settings.reasoningEffortWithTools } : {}),
            } : {}),
          }),
          signal: AbortSignal.timeout(settings.timeoutMs ?? 60_000),
        });
      } catch (err) {
        throw unanswered(err, key, credentials, address);
      }
      if (!res.ok) {
        const said = backendMessageOf(await res.json().catch(() => null), key, credentials);
        throw new UpstreamError(`the backend answered ${res.status}${said ? `: ${said}` : ''}`, res.status);
      }
      const raw: unknown = await res.json().catch(() => null);
      if (responses && raw && typeof raw === 'object' && 'status' in raw && raw.status === 'failed') {
        const reason = backendMessageOf(raw, key, credentials);
        throw new UpstreamError(reason ? `the backend failed: ${reason}` : 'the backend failed');
      }
      const out = responses ? responsesChoice(raw) : raw as {
        choices?: Array<{ message?: { content?: unknown; tool_calls?: unknown }; finish_reason?: unknown }>;
        usage?: { prompt_tokens?: unknown; completion_tokens?: unknown };
      } | null;
      const choice = out?.choices?.[0];
      // The answer's text and tool calls as the wire decodes a served result's: one policy for both.
      let answer: Answer;
      try {
        answer = answerFromWire(choice?.message, 'the answer');
      } catch (err) {
        throw new UpstreamError(`the backend answered without text or tool calls: ${err instanceof WireError ? err.message : String(err)}`);
      }
      const promptTokens = out?.usage?.prompt_tokens;
      const completionTokens = out?.usage?.completion_tokens;
      if (!isCount(promptTokens) || !isCount(completionTokens)) throw new UpstreamError('the backend answered without token counts');
      if (responses && requestsEncryptedReasoning(settings, call)) responses.save(call, answer, raw, completionTokens);
      const finishReason = choice?.finish_reason === 'length' || choice?.finish_reason === 'content_filter' ? choice.finish_reason : undefined;
      return { ...answer, ...(finishReason ? { finishReason } : {}), promptTokens, completionTokens };
    },
  };
}

const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
