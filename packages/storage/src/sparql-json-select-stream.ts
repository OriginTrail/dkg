// SPDX-License-Identifier: Apache-2.0

/**
 * A SPARQL JSON SELECT body read as a stream of rows, for a reader that takes
 * a large answer a batch at a time. The body is scanned once, and only the
 * text of the bindings not yet handed out is kept: each binding is parsed and
 * checked as the buffered decode checks a whole answer
 * ({@link parseSparqlJsonSelectResponse}). The TSV format would read faster,
 * but Blazegraph 2.1.5 writes a plain literal there without quotes, so one can
 * read as an IRI or a blank node; its JSON results name each term's kind.
 *
 * The scan follows the answer's structure only as far as it needs to: strings,
 * nesting, the `head` object and the elements of `results.bindings`. An answer
 * cut short, or with more than white space after it, is malformed.
 */

import { consumeStoreResponseBodyChunks } from './http-response-limit.js';
import { parseSparqlJsonSelectResponse, SparqlJsonResultsShapeError } from './sparql-json-query-result.js';

/**
 * Decode a SPARQL JSON SELECT body as a stream of rows, handed to `consume` in
 * batches of at most `batchSize`. The body is read no further until `consume`
 * settles, so a consumer that takes its time holds the answer back instead of
 * letting it pile up in memory. A body of more than `maxBytes` fails once that
 * much is read. Returns the number of rows.
 */
export async function streamSparqlJsonSelectRows(
  response: Response,
  batchSize: number,
  consume: (rows: Array<Record<string, string>>) => Promise<void>,
  maxBytes?: number,
): Promise<number> {
  if (!Number.isSafeInteger(batchSize) || batchSize < 1) throw new RangeError(`Invalid batch size: ${batchSize}`);
  const scanner = new SparqlJsonSelectScanner();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let rows = 0;
  const handOut = async (all: boolean): Promise<void> => {
    for (let batch = scanner.take(batchSize, all); batch !== undefined; batch = scanner.take(batchSize, all)) {
      rows += batch.length;
      await consume(batch);
    }
  };
  await consumeStoreResponseBodyChunks(response, maxBytes, async (chunk) => {
    scanner.feed(decodeUtf8(decoder, chunk));
    await handOut(false);
  });
  scanner.feed(decodeUtf8(decoder));
  scanner.finish();
  await handOut(true);
  return rows;
}

const QUOTE = 0x22;
const BACKSLASH = 0x5c;
const COLON = 0x3a;
const COMMA = 0x2c;
const OPEN_OBJECT = 0x7b;
const CLOSE_OBJECT = 0x7d;
const OPEN_ARRAY = 0x5b;
const CLOSE_ARRAY = 0x5d;

/** The depth of the `results.bindings` array, and of each binding in it: the answer's object is depth 1. */
const BINDINGS_DEPTH = 3;

/** Text being kept across chunks: a string outside the parts kept whole, the head, or one binding. */
interface Kept {
  readonly kind: 'string' | 'head' | 'binding';
  /** For the head and a binding, the depth of the object that holds it. */
  readonly depth: number;
  readonly parts: string[];
  /** Where it starts in the chunk being scanned, or 0 for a part from an earlier chunk. */
  from: number;
}

class SparqlJsonSelectScanner {
  private depth = 0;
  private inString = false;
  private escaped = false;
  private ended = false;
  /** The key read last in each object that is open, by depth. */
  private readonly keys: Array<string | undefined> = [];
  private lastString: string | undefined;
  private kept: Kept | undefined;
  private head: unknown;
  private bindings: 'before' | 'open' | 'closed' = 'before';
  private readonly waiting: string[] = [];

  feed(text: string): void {
    if (this.kept !== undefined) this.kept.from = 0;
    for (let at = 0; at < text.length; at += 1) {
      const code = text.charCodeAt(at);
      if (this.inString) {
        if (this.escaped) this.escaped = false;
        else if (code === BACKSLASH) this.escaped = true;
        else if (code === QUOTE) {
          this.inString = false;
          if (this.kept?.kind === 'string') this.lastString = parseJson(this.end(text, at + 1)) as string;
        }
        continue;
      }
      if (isWhitespace(code)) continue;
      if (this.ended) malformed('SPARQL JSON response continues after its end');
      if (this.kept !== undefined) {
        this.inside(text, at, code);
        continue;
      }
      this.outside(text, at, code);
    }
    if (this.kept !== undefined) {
      this.kept.parts.push(text.slice(this.kept.from));
      this.kept.from = 0;
    }
  }

  /** The bindings not yet handed out, `batchSize` at a time: all that are left with `all`. */
  take(batchSize: number, all: boolean): Array<Record<string, string>> | undefined {
    if (this.waiting.length === 0 || (!all && this.waiting.length < batchSize)) return undefined;
    const texts = this.waiting.splice(0, batchSize);
    return parseSparqlJsonSelectResponse({ head: this.head, results: { bindings: texts.map(parseJson) } }).bindings;
  }

  finish(): void {
    if (!this.ended || this.inString) malformed('SPARQL JSON response ended before its end');
    if (this.head === undefined) malformed('SPARQL JSON response has no head');
    if (this.bindings !== 'closed') malformed('SPARQL JSON response has no results.bindings');
  }

  /** A character within the head or a binding: only nesting and strings matter until it closes. */
  private inside(text: string, at: number, code: number): void {
    const kept = this.kept!;
    if (code === QUOTE) this.inString = true;
    else if (code === OPEN_OBJECT || code === OPEN_ARRAY) this.depth += 1;
    else if (code === CLOSE_OBJECT || code === CLOSE_ARRAY) {
      if (this.depth === kept.depth) {
        const whole = this.end(text, at + 1);
        if (kept.kind === 'head') this.head = parseJson(whole);
        else this.waiting.push(whole);
      }
      this.depth -= 1;
    }
  }

  /** A character outside the head and the bindings: keys, nesting, and the separators between bindings. */
  private outside(text: string, at: number, code: number): void {
    const between = this.depth === BINDINGS_DEPTH && this.bindings === 'open';
    if (between && code !== COMMA && code !== OPEN_OBJECT && code !== CLOSE_ARRAY) {
      malformed('SPARQL JSON results.bindings holds something other than objects');
    }
    if (code === QUOTE) {
      this.inString = true;
      this.keep('string', at);
    } else if (code === COLON) {
      if (this.lastString === undefined) malformed('SPARQL JSON response has a value without a key');
      this.keys[this.depth] = this.lastString;
      this.lastString = undefined;
    } else if (code === OPEN_OBJECT || code === OPEN_ARRAY) {
      if (this.depth === 0 && code !== OPEN_OBJECT) malformed('SPARQL JSON response is not an object');
      this.depth += 1;
      if (code === OPEN_OBJECT) this.keys[this.depth] = undefined;
      if (between) {
        if (this.head === undefined) malformed('SPARQL JSON response lists its bindings before its head');
        this.keep('binding', at);
      } else if (this.depth === 2 && code === OPEN_OBJECT && this.keys[1] === 'head') {
        this.keep('head', at);
      } else if (this.depth === BINDINGS_DEPTH && code === OPEN_ARRAY && this.keys[1] === 'results' && this.keys[2] === 'bindings') {
        if (this.bindings !== 'before') malformed('SPARQL JSON response has results.bindings twice');
        this.bindings = 'open';
      }
    } else if (code === CLOSE_OBJECT || code === CLOSE_ARRAY) {
      if (between) this.bindings = 'closed';
      this.depth -= 1;
      if (this.depth < 0) malformed('SPARQL JSON response closes more than it opens');
      if (this.depth === 0) this.ended = true;
    } else if (this.depth === 0) {
      malformed('SPARQL JSON response is not an object');
    }
  }

  private keep(kind: Kept['kind'], from: number): void {
    this.kept = { kind, depth: this.depth, parts: [], from };
  }

  /** The kept text up to `to` in this chunk, which no longer is kept. */
  private end(text: string, to: number): string {
    const kept = this.kept!;
    this.kept = undefined;
    kept.parts.push(text.slice(kept.from, to));
    return kept.parts.join('');
  }
}

function isWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x0a || code === 0x0d || code === 0x09;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (cause) {
    throw new SparqlJsonResultsShapeError('SPARQL JSON response is not valid JSON', { cause });
  }
}

function decodeUtf8(decoder: TextDecoder, chunk?: Uint8Array): string {
  try {
    return chunk === undefined ? decoder.decode() : decoder.decode(chunk, { stream: true });
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause;
    throw new SparqlJsonResultsShapeError('SPARQL JSON response is not valid UTF-8', { cause });
  }
}

function malformed(message: string): never {
  throw new SparqlJsonResultsShapeError(message);
}
