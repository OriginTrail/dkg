// SPDX-License-Identifier: Apache-2.0

/**
 * Finds the http(s) addresses in a text and replaces them. An RPC address can hold
 * an API key in its login, path or query, so no piece of an address may stay behind.
 *
 * Commas, closing brackets and quotes may all belong to an address, so the end is
 * often unclear. We then replace more rather than less. An address runs to the first of:
 *  - whitespace,
 *  - a separator directly followed by another http(s) address,
 *  - the closing quote, if a double quote opened directly before the address and the
 *    next JSON member follows: `{"requestUrl":"https://h/k","code":429}`.
 * Marks at its very end belong to the text around it and stay.
 *
 * This runs inside error handlers. It reads the text once from start to end, and no
 * pattern repeats without a limit, so a very long text takes linear time and can't throw.
 */

/** Marks that may stand around an address: sentence marks, brackets, quotes and separators. */
const OUTER_MARKS = charCodes(',.:;!?()[]{}<>"\'`|\\');
const SEPARATORS = charCodes(',;()[]{}<>"\'`|');
const DOUBLE_QUOTE = 0x22;
const AT_SIGN = 0x40;
const HOST_ENDS = charCodes('/?#');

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
  const login = quote === '' ? body : loginEnd(text, body);
  // The closing bracket of an IPv6 host is part of the address, also at its very end.
  let end = matchesAt(IPV6_HOST_HERE, text, body) ? IPV6_HOST_HERE.lastIndex : body;
  for (let at = end; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (isWhitespace(code)) break;
    if (!OUTER_MARKS.has(code)) {
      end = at + 1;
      continue;
    }
    if (SEPARATORS.has(code) && matchesAt(SCHEME_HERE, text, at + 1)) break;
    if (code === DOUBLE_QUOTE && quote !== '' && at >= login && closesJsonString(text, at, quote)) break;
  }
  return end;
}

/** The double quote directly before `start`, with its escapes (`\"`), or an empty string. */
function openingQuote(text: string, start: number): string {
  if (text.charCodeAt(start - 1) !== DOUBLE_QUOTE) return '';
  let from = start - 1;
  while (from > 0 && text[from - 1] === '\\') {
    from--;
    if (start - 1 - from > MAX_QUOTE_ESCAPES) return '';
  }
  return text.slice(from, start);
}

/** Where the login (`user:password@`) ends. Whatever it holds belongs to the address. */
function loginEnd(text: string, body: number): number {
  let end = body;
  for (let at = body; at < text.length; at++) {
    const code = text.charCodeAt(at);
    if (HOST_ENDS.has(code) || isWhitespace(code)) break;
    if (code === AT_SIGN) end = at + 1;
  }
  return end;
}

/** Whether the quote at `at` closes the string that `quote` opened and the next JSON member follows. */
function closesJsonString(text: string, at: number, quote: string): boolean {
  const from = at + 1 - quote.length;
  if (text[from - 1] === '\\' || !text.startsWith(quote, from)) return false;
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
