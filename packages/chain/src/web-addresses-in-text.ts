// SPDX-License-Identifier: Apache-2.0

/**
 * Finds the http(s) addresses in a text and replaces them. An RPC address can hold
 * an API key in its login, path or query, so no piece of an address may stay behind.
 *
 * Every mark in a text may also belong to an address, so the end is often unclear.
 * We then replace more rather than less:
 *  - An address runs to the next whitespace, or to one of `, ) ' "` directly followed by
 *    another address.
 *  - It also ends at a double quote that the next JSON member follows, as in
 *    `"GET https://h/k","code":429`. A key that holds exactly such text can't be told from
 *    JSON. In an address a quote has to be written as %22.
 *  - If a quote opened directly before the address, the address ends exactly at the last
 *    such quote that only marks follow, as in `"https://h/k)", next`.
 *  - Otherwise `, ) ' "` at the very end stay, with the escapes of a quote and the brackets
 *    and other marks after them. Sentence marks (`. : ; ! ?`) are always replaced.
 *
 * This runs inside error handlers. It reads the text once from start to end, so a very
 * long text takes linear time and can't throw.
 */

const SCHEME = /https?:\/\//gi;
const SCHEME_HERE = /https?:\/\//iy;
/** A stretch of characters that aren't marks or whitespace. */
const PLAIN_HERE = /[^\s.:;!?,()[\]{}<>"'`|\\]+/y;
/** A quote with its escapes. JSON inside JSON adds backslashes, and we look at 15 at most. */
const QUOTE_HERE = /\\{0,15}["']/y;
const QUOTE_BEFORE = /\\{0,15}["']$/;
/** A quote that closes a JSON string, up to the name of the next member, as in `"},"code":`. */
const NEXT_MEMBER_HERE = /(\\{0,15}")[}\]]{0,32},[{[]{0,32}\1[\w.$-]{1,64}\1:/y;

/**
 * A chain error message for an HTTP response body, with `[rpc]` in place of every
 * address. The message can list all configured RPC addresses.
 */
export function sanitizeRpcMessage(message: string): string {
  const text = typeof message === 'string' ? message : String(message ?? '');
  let result = '';
  let cursor = 0;
  SCHEME.lastIndex = 0;
  for (let found = SCHEME.exec(text); found !== null; found = SCHEME.exec(text)) {
    const body = SCHEME.lastIndex;
    const end = addressEnd(text, found.index, body);
    // A scheme named on its own, as in `"https://"`, is not an address.
    if (end > body) {
      result += `${text.slice(cursor, found.index)}[rpc]`;
      cursor = end;
    }
    SCHEME.lastIndex = end;
  }
  return result + text.slice(cursor);
}

/** Where the address ends whose scheme runs from `start` to `body`. It equals `body` without a host. */
function addressEnd(text: string, start: number, body: number): number {
  const opening = QUOTE_BEFORE.exec(text.slice(Math.max(0, start - 16), start))?.[0];
  let closing = -1;
  // A bracket right after the scheme starts an IPv6 host.
  let end = text[body] === '[' ? body + 1 : body;
  let at = end;
  while (at < text.length) {
    const mark = text[at];
    if (matchesAt(PLAIN_HERE, text, at)) {
      at = end = PLAIN_HERE.lastIndex;
      closing = -1;
    } else if ('\\"\''.includes(mark) && matchesAt(QUOTE_HERE, text, at)) {
      const after = QUOTE_HERE.lastIndex;
      const quote = text.slice(at, after);
      if (matchesAt(SCHEME_HERE, text, after)) break;
      if (opening !== undefined && quote.endsWith(opening)) closing = after - opening.length;
      if ((opening ?? quote) === quote && matchesAt(NEXT_MEMBER_HERE, text, at)) break;
      at = after;
    } else if (',)'.includes(mark)) {
      at++;
      if (matchesAt(SCHEME_HERE, text, at)) break;
    } else if ('.:;!?([]{}<>|`\\'.includes(mark)) {
      // Without a host before it, as in `starts with https://.`, there is no address yet.
      if (end > body && (at === end || '.:;!?'.includes(mark))) end = at + 1;
      at++;
    } else break;
  }
  return closing >= 0 ? closing : end;
}

function matchesAt(pattern: RegExp, text: string, at: number): boolean {
  pattern.lastIndex = at;
  return pattern.test(text);
}
