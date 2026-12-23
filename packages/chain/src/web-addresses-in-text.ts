// SPDX-License-Identifier: Apache-2.0

/**
 * Finds the http(s) addresses in a text and replaces them. An RPC address can hold
 * an API key in its login, path or query, so no piece of an address may stay behind.
 *
 * Every mark in a text may also belong to an address, so the end is often unclear.
 * We then replace more rather than less. An address runs to the next whitespace or to
 * a separator directly followed by another http(s) address. Within that run:
 *  - If a quote opened directly before the address, the address ends exactly at the last
 *    such quote that only marks follow, as in `"https://h/k").`, or at the first one that
 *    the next JSON member follows, as in `{"requestUrl":"https://h/k","code":429}`.
 *  - Otherwise brackets, quotes, commas, `|` and `\` at the very end stay in the text.
 *    Sentence marks (`. : ; ! ?`) are replaced with the address.
 *
 * This runs inside error handlers. It reads the text once from start to end, and no
 * pattern repeats without a limit, so a very long text takes linear time and can't throw.
 */

/** Marks that may stand around an address. All but the sentence marks stay in the text at its very end. */
const MARKS = charCodes(',.:;!?()[]{}<>"\'`|\\');
const SENTENCE_MARKS = charCodes('.:;!?');
const SEPARATORS = charCodes(',;()[]{}<>"\'`|');
const DOUBLE_QUOTE = 0x22;
const SINGLE_QUOTE = 0x27;

const SCHEME = /https?:\/\//gi;
const SCHEME_HERE = /https?:\/\//iy;
const IPV6_HOST_HERE = /\[[0-9a-f:.]{2,45}\]/iy;
/** What follows a closed JSON string if another member comes next, as in `},"code":`. */
const NEXT_MEMBER_HERE = /[}\]]{0,32},[{[]{0,32}(\\{0,15})"[\w.$-]{1,64}(\\{0,15})":/y;
/** JSON inside JSON escapes its quotes. Deeper than this we don't look for a closing quote. */
const MAX_QUOTE_ESCAPES = 15;

/** `text` with every http(s) address in it replaced by what `replacement` returns for it. */
export function replaceWebAddresses(text: string, replacement: (address: string) => string): string {
  let result = '';
  let cursor = 0;
  let start = nextAddress(text, 0);
  while (start >= 0) {
    const body = text.indexOf('//', start) + 2;
    const end = addressEnd(text, start, body);
    // A scheme named on its own, as in `"https://"`, is not an address.
    if (end > body) {
      result += text.slice(cursor, start) + replacement(text.slice(start, end));
      cursor = end;
    }
    start = nextAddress(text, end);
  }
  return result + text.slice(cursor);
}

/**
 * A chain error message for an HTTP response body, with `[rpc]` in place of every
 * address. The message can list all configured RPC addresses.
 */
export function sanitizeRpcMessage(message: string): string {
  const text = typeof message === 'string' ? message : String(message ?? '');
  return replaceWebAddresses(text, () => '[rpc]');
}

function nextAddress(text: string, from: number): number {
  SCHEME.lastIndex = from;
  return SCHEME.exec(text)?.index ?? -1;
}

/** Where the address ends whose scheme starts at `start`. It equals `body` if only the scheme is there. */
function addressEnd(text: string, start: number, body: number): number {
  const quote = openingQuote(text, start);
  // The closing bracket of an IPv6 host is part of the address, also at its very end.
  let end = matchesAt(IPV6_HOST_HERE, text, body) ? IPV6_HOST_HERE.lastIndex : body;
  let closing = -1;
  for (let at = end; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (isWhitespace(code)) break;
    if (!MARKS.has(code)) {
      end = at + 1;
      closing = -1;
      continue;
    }
    if (SEPARATORS.has(code) && matchesAt(SCHEME_HERE, text, at + 1)) break;
    if (SENTENCE_MARKS.has(code)) {
      // Without a host before it, as in `starts with https://.`, there is no address yet.
      if (end > body) end = at + 1;
    } else if (quote !== '' && text.startsWith(quote, at + 1 - quote.length)) {
      closing = at + 1 - quote.length;
      if (nextMemberFollows(text, at, quote)) break;
    }
  }
  return closing >= 0 ? closing : end;
}

/** The quote directly before `start`, with its escapes (`\"`), or an empty string. */
function openingQuote(text: string, start: number): string {
  const code = text.charCodeAt(start - 1);
  if (code !== DOUBLE_QUOTE && code !== SINGLE_QUOTE) return '';
  let from = start - 1;
  while (from > 0 && text[from - 1] === '\\') {
    from--;
    if (start - 1 - from > MAX_QUOTE_ESCAPES) return '';
  }
  return text.slice(from, start);
}

/** Whether the quote at `at` ends a JSON string, with the same escapes as `quote`, and the next member follows. */
function nextMemberFollows(text: string, at: number, quote: string): boolean {
  if (text.charCodeAt(at) !== DOUBLE_QUOTE || text[at - quote.length] === '\\') return false;
  NEXT_MEMBER_HERE.lastIndex = at + 1;
  const next = NEXT_MEMBER_HERE.exec(text);
  const escapes = quote.slice(0, -1);
  return next !== null && next[1] === escapes && next[2] === escapes;
}

function matchesAt(pattern: RegExp, text: string, at: number): boolean {
  pattern.lastIndex = at;
  return pattern.test(text);
}

function isWhitespace(code: number): boolean {
  if (code <= 0x20) return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  return code >= 0xa0 && /\s/.test(String.fromCharCode(code));
}

function charCodes(marks: string): ReadonlySet<number> {
  return new Set(Array.from(marks, (mark) => mark.charCodeAt(0)));
}
