import {
  decodeNTriplesIriEscapesStrict,
  formatCanonicalRdfLiteralTerm,
  isRdfBlankNodeLabel,
  isSparqlVariableNameRaw,
  parseSparqlTsvLiteralTerm,
  type RdfLiteralTerm,
} from '@origintrail-official/dkg-rdf-utils';
import { consumeStoreResponseBodyChunks } from './http-response-limit.js';
import {
  createSparqlResultIriValidator,
  isSafeSparqlResultIri,
  MAX_CACHED_SPARQL_IRI_VARIABLES,
} from './sparql-result-iri.js';
import { SparqlResultsShapeError } from './sparql-results-shape-error.js';
import type { SelectResult } from './triple-store.js';

const XSD_NAMESPACE = 'http://www.w3.org/2001/XMLSchema#';
const TSV_INTEGER = /^[+-]?[0-9]+$/;
const TSV_DECIMAL = /^[+-]?(?:[0-9]*\.[0-9]+)$/;
const TSV_DOUBLE = /^[+-]?(?:(?:[0-9]+\.[0-9]*|\.[0-9]+)[eE][+-]?[0-9]+|[0-9]+[eE][+-]?[0-9]+)$/;
// eslint-disable-next-line no-control-regex -- Raw controls require canonical escaping and cannot use this fast path.
const CANONICAL_PLAIN_LITERAL = /^"[^"\\\u0000-\u001F\u007F]*"$/;
export class SparqlTsvResultsShapeError extends SparqlResultsShapeError {
  constructor(message: string, options: ErrorOptions = {}) {
    super(message, options);
    this.name = 'SparqlTsvResultsShapeError';
  }
}

export interface SparqlTsvResponseOptions {
  maxResponseBytes?: number;
  /**
   * Let the rest of the process run after each chunk of the body, so that a
   * long answer, such as a store's complete graph list, is decoded in bounded
   * steps instead of in one run. Off by default.
   */
  yieldBetweenChunks?: boolean;
}

/**
 * One full turn of the event loop. A single `setImmediate` taken in an I/O
 * callback continues in the same loop iteration, before any due timer; the
 * second one lets timers run.
 */
function nextEventLoopTurn(): Promise<void> {
  return new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
}

/**
 * Decode a SPARQL TSV SELECT body directly from the response stream. Only the
 * current UTF-8 fragment and current row are retained; the public bindings are
 * built once, without first materializing a response-sized string or JSON tree.
 */
export async function decodeSparqlTsvSelectResponse(
  response: Response,
  options: SparqlTsvResponseOptions = {},
  inspectLine?: (line: string) => void,
): Promise<SelectResult> {
  const bindings: SelectResult['bindings'] = [];
  const variables = await parseTsvResponse(response, options, row => bindings.push(row), inspectLine);
  return Object.freeze({ type: 'bindings', bindings, variables });
}

export type SparqlRowSink = (binding: Record<string, string>) => void;

/** Deliver each validated row once. The caller must discard any partial output on error. */
export async function consumeSparqlTsvSelectResponse(
  response: Response,
  options: SparqlTsvResponseOptions,
  consume: SparqlRowSink,
  inspectLine?: (line: string) => void,
): Promise<void> {
  await parseTsvResponse(response, options, consume, inspectLine);
}

async function parseTsvResponse(
  response: Response,
  options: SparqlTsvResponseOptions,
  consume: SparqlRowSink,
  inspectLine?: (line: string) => void,
): Promise<string[]> {
  const parser = new SparqlTsvSelectParser(consume);
  const lines = new SparqlTsvLineFramer((line) => {
    inspectLine?.(line);
    parser.consumeLine(line);
  });
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const feed = (chunk: Uint8Array) => lines.feed(decodeTsvUtf8(decoder, chunk));
  await consumeStoreResponseBodyChunks(response, options.maxResponseBytes, options.yieldBetweenChunks
    ? async (chunk) => {
      feed(chunk);
      await nextEventLoopTurn();
    }
    : feed);
  lines.feed(decodeTsvUtf8(decoder));
  lines.finish();
  return parser.finish();
}

/** Decode an already-buffered TSV result; primarily useful for fixtures and benchmarks. */
export function decodeSparqlTsvSelectResult(text: string): SelectResult {
  const bindings: SelectResult['bindings'] = [];
  const parser = new SparqlTsvSelectParser(row => bindings.push(row));
  const lines = new SparqlTsvLineFramer(line => parser.consumeLine(line));
  lines.feed(text);
  lines.finish();
  return Object.freeze({ type: 'bindings', bindings, variables: parser.finish() });
}

class SparqlTsvLineFramer {
  private pending: string[] = [];
  private skipLeadingLf = false;

  constructor(private readonly consumeLine: (line: string) => void) {}

  feed(text: string): void {
    if (text.length === 0) return;
    if (this.skipLeadingLf) {
      this.skipLeadingLf = false;
      if (text.startsWith('\n')) text = text.slice(1);
      if (text.length === 0) return;
    }
    // Scan only the new fragment. Rescanning the accumulated unfinished row
    // makes large literals quadratic when HTTP delivers many small chunks.
    // Native delimiter searches avoid an array of every line in each chunk.
    // Join an unfinished row only once, when its terminator arrives.
    this.skipLeadingLf = text.endsWith('\r');
    let start = 0;
    let lf = text.indexOf('\n');
    let cr = text.indexOf('\r');
    while (lf !== -1 || cr !== -1) {
      const end = lf === -1 ? cr : cr === -1 ? lf : Math.min(lf, cr);
      const line = text.slice(start, end);
      if (this.pending.length > 0) {
        this.pending.push(line);
        this.consumeLine(this.pending.join(''));
        this.pending = [];
      } else {
        this.consumeLine(line);
      }
      start = end + 1;
      if (end === cr && text.charCodeAt(start) === 0x0a) start += 1;
      if (lf !== -1 && lf < start) lf = text.indexOf('\n', start);
      if (cr !== -1 && cr < start) cr = text.indexOf('\r', start);
    }
    if (start < text.length) this.pending.push(text.slice(start));
  }

  finish(): void {
    // Terminators were already consumed, including a trailing CR. Only an
    // unterminated non-empty row remains; do not invent an extra empty row.
    if (this.pending.length > 0) this.consumeLine(this.pending.join(''));
    this.pending = [];
    this.skipLeadingLf = false;
  }
}

class SparqlTsvSelectParser {
  private rowIndex = 0;
  constructor(private readonly consume: SparqlRowSink) {}
  private variables: string[] | undefined;
  private normalizer: TsvResultNormalizer | undefined;

  finish(): string[] {
    if (this.variables === undefined) {
      malformed('SPARQL TSV response is missing its header');
    }
    return this.variables;
  }

  consumeLine(rawLine: string): void {
    const line = this.variables === undefined ? rawLine.replace(/^\uFEFF/, '') : rawLine;
    if (this.variables === undefined) {
      this.consumeHeader(line);
      return;
    }
    const rowIndex = this.rowIndex++;
    const variableCount = this.variables.length;
    // Check arity before term validation, preserving shape-error precedence.
    // No array of cells or diagnostic strings is retained on the valid path.
    let columnCount = variableCount === 0 && line === '' ? 0 : 1;
    for (let tab = line.indexOf('\t'); tab !== -1; tab = line.indexOf('\t', tab + 1)) columnCount += 1;
    if (columnCount !== variableCount) {
      malformed(`SPARQL TSV row ${rowIndex} has ${columnCount} columns; expected ${variableCount}`);
    }
    const binding: Record<string, string> = {};
    let start = 0;
    for (let column = 0; column < variableCount; column += 1) {
      const end = column + 1 === variableCount ? line.length : line.indexOf('\t', start);
      const cell = line.slice(start, end);
      start = end + 1;
      if (cell === '') continue;
      const variable = this.variables[column]!;
      try {
        setBinding(binding, variable, formatTsvTerm(cell, column, this.normalizer!));
      } catch (error) {
        if (error instanceof SparqlTsvResultsShapeError) {
          error.message = `SPARQL TSV binding ${rowIndex}.${variable} ${error.message}`;
        }
        throw error;
      }
    }
    this.consume(binding);
  }

  private consumeHeader(line: string): void {
    const cells = line === '' ? [] : line.split('\t');
    const variables = cells.map((cell, index) => {
      if (!cell.startsWith('?') || !isSparqlVariableNameRaw(cell.slice(1))) {
        malformed(`SPARQL TSV header column ${index} must be a variable`);
      }
      return cell.slice(1);
    });
    if (new Set(variables).size !== variables.length) {
      malformed('SPARQL TSV header variables must not contain duplicates');
    }
    this.variables = variables;
    this.normalizer = new TsvResultNormalizer(variables.length);
  }
}

function decodeTsvUtf8(decoder: TextDecoder, chunk?: Uint8Array): string {
  try {
    return chunk === undefined
      ? decoder.decode()
      : decoder.decode(chunk, { stream: true });
  } catch (cause) {
    if (!(cause instanceof TypeError)) throw cause;
    throw new SparqlTsvResultsShapeError('SPARQL TSV response is not valid UTF-8', {
      cause,
    });
  }
}

class TsvResultNormalizer {
  private readonly iriValidators: Array<(value: string) => boolean>;
  private readonly datatypeValidators: Array<(value: string) => boolean>;

  constructor(variableCount: number) {
    const cachedColumns = Math.min(variableCount, MAX_CACHED_SPARQL_IRI_VARIABLES);
    this.iriValidators = Array.from({ length: cachedColumns }, createSparqlResultIriValidator);
    this.datatypeValidators = Array.from({ length: cachedColumns }, createSparqlResultIriValidator);
  }

  formatIri(value: string, column: number): string {
    if (!(this.iriValidators[column] ?? isSafeSparqlResultIri)(value)) {
      malformed('URI value must be an absolute safe IRI');
    }
    return value;
  }

  formatLiteral(
    term: RdfLiteralTerm,
    column: number,
  ): string {
    if (term.kind === 'typed') {
      let datatype = term.datatype;
      if (datatype.includes('\\')) {
        const decoded = decodeNTriplesIriEscapesStrict(datatype);
        if (decoded === null) malformed('datatype must be an absolute safe IRI');
        datatype = decoded;
      }
      if (!(this.datatypeValidators[column] ?? isSafeSparqlResultIri)(datatype)) {
        malformed('datatype must be an absolute safe IRI');
      }
      return formatCanonicalRdfLiteralTerm({ ...term, datatype });
    }
    return formatCanonicalRdfLiteralTerm(term);
  }
}

function formatTsvTerm(
  cell: string,
  column: number,
  normalizer: TsvResultNormalizer,
): string {
  // IRIs dominate graph reads and cannot match the literal or numeric forms below.
  if (cell.startsWith('<') && cell.endsWith('>')) {
    const encoded = cell.slice(1, -1);
    const value = encoded.includes('\\')
      ? decodeNTriplesIriEscapesStrict(encoded)
      : encoded;
    if (value === null) malformed('is not a valid RDF term');
    return normalizer.formatIri(value, column);
  }
  // Canonical plain literals need no normalization or additional allocation.
  if (CANONICAL_PLAIN_LITERAL.test(cell)) return cell;
  if (cell === 'true' || cell === 'false') {
    return normalizer.formatLiteral(
      { kind: 'typed', value: cell, datatype: `${XSD_NAMESPACE}boolean` },
      column,
    );
  }
  const numericDatatype = TSV_INTEGER.test(cell)
    ? 'integer'
    : TSV_DECIMAL.test(cell)
      ? 'decimal'
      : TSV_DOUBLE.test(cell)
        ? 'double'
        : undefined;
  if (numericDatatype !== undefined) {
    return normalizer.formatLiteral(
      { kind: 'typed', value: cell, datatype: `${XSD_NAMESPACE}${numericDatatype}` },
      column,
    );
  }
  if (cell.startsWith('_:')) {
    const labelValue = cell.slice(2);
    if (!isRdfBlankNodeLabel(labelValue)) malformed('is not a valid RDF term');
    return `_:${labelValue}`;
  }
  const literal = parseSparqlTsvLiteralTerm(cell, {
    combineSurrogatePairs: true,
  });
  if (literal === null) malformed('is not a valid RDF term');
  return normalizer.formatLiteral(literal, column);
}

function setBinding(binding: Record<string, string>, variable: string, value: string): void {
  if (variable === '__proto__') {
    Object.defineProperty(binding, '__proto__', {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
    return;
  }
  binding[variable] = value;
}

function malformed(message: string): never {
  throw new SparqlTsvResultsShapeError(message);
}
