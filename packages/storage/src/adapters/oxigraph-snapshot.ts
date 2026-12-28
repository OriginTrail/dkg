import { closeSync, ftruncateSync, openSync, readSync, writeSync } from 'node:fs';
import oxigraph from 'oxigraph';
import { NON_EMPTY_NAMED_GRAPH_ENUMERATION_QUERY } from './graph-enumeration-query.js';

const SNAPSHOT_CHUNK_BYTES = 64 * 1024;
/** Ends every line the engine writes. Line breaks inside a literal are escaped, so it occurs nowhere else. */
const ROW_END = ' .\n';
/**
 * Up to this many rows are read into JavaScript at once and written while the
 * store answers other calls. Beyond it that takes more and more time and memory.
 */
const MAX_ROWS_IN_MEMORY = 600_000;
/** A large store works at least this long on a save before it lets waiting reads in. */
const MIN_WORK_MS = 50;

/** Read errors must not quarantine a valid snapshot as malformed RDF. */
export class OxigraphSnapshotReadError extends Error {
  constructor(path: string, cause: unknown) {
    super(`OxigraphStore: failed to read persist file ${path}: ${String(cause)}`, { cause });
    this.name = 'OxigraphSnapshotReadError';
  }
}

/** One parser consumes all chunks, retaining blank-node identity and UTF-8 state. */
export function loadOxigraphSnapshot(store: oxigraph.Store, path: string): void {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch (cause) {
    throw new OxigraphSnapshotReadError(path, cause);
  }
  let readFailure: OxigraphSnapshotReadError | undefined;
  let failure: { cause: unknown } | undefined;
  try {
    // The WASM parser wraps iterator exceptions as generic errors. Retain the
    // actual I/O failure outside it so hydration never mistakes it for bad RDF.
    store.load(readSnapshotChunks(fd, path, (error) => { readFailure = error; }), {
      format: 'application/n-quads',
    });
  } catch (cause) {
    failure = { cause: readFailure ?? cause };
  }
  try {
    closeSync(fd);
  } catch (cause) {
    failure ??= { cause: new OxigraphSnapshotReadError(path, cause) };
  }
  if (failure) throw failure.cause;
}

function* readSnapshotChunks(
  fd: number,
  path: string,
  onReadFailure: (error: OxigraphSnapshotReadError) => void,
): Generator<Uint8Array> {
  const buffer = Buffer.allocUnsafe(SNAPSHOT_CHUNK_BYTES);
  for (;;) {
    let count: number;
    try {
      count = readSync(fd, buffer, 0, buffer.length, null);
    } catch (cause) {
      const error = new OxigraphSnapshotReadError(path, cause);
      onReadFailure(error);
      throw error;
    }
    if (count === 0) return;
    // Store.load consumes each input synchronously before requesting the next.
    yield buffer.subarray(0, count);
  }
}

/** The file behind one save. It knows its own position, so that a save can start over in the same file. */
class SnapshotOutput {
  private pending = '';
  private position = 0;

  constructor(private readonly fd: number) {}
  /** `text` holds whole rows only, so no character is split between two writes. */
  write(text: string): void {
    this.pending += text;
    if (this.pending.length >= SNAPSHOT_CHUNK_BYTES) this.end();
  }

  end(): void {
    const bytes = Buffer.from(this.pending, 'utf8');
    this.pending = '';
    for (let done = 0; done < bytes.length;) {
      const count = writeSync(this.fd, bytes, done, bytes.length - done, this.position);
      if (count === 0) throw new Error('the disk accepted no more data');
      done += count;
      this.position += count;
    }
  }

  startOver(): void {
    this.pending = '';
    this.position = 0;
    ftruncateSync(this.fd, 0);
  }
}

/**
 * Take one consistent snapshot of the store, as N-Quads, for an open and empty
 * file. The caller writes the returned text.
 *
 * A small store is read before this first gives up control, and returns all its
 * text. A large one is already in the file: one registered JavaScript object
 * per row would take many seconds for a million of them, and each such pass
 * slows down the next one, so there the engine writes the text of each graph
 * itself. Graph by graph, only the text of the largest graph is in memory.
 *
 * `letReadsIn` lets waiting calls run between two graphs. The caller holds
 * writes back until the end; if one came through, `letReadsIn` answers false.
 *
 * The rows written must be as many as the store holds. If they are not, or the
 * engine fails, the file is written again from a list of all rows, in one go.
 */
export async function captureOxigraphSnapshot(
  store: oxigraph.Store, fd: number, letReadsIn: () => Promise<boolean>, maxRowsInMemory = MAX_ROWS_IN_MEMORY,
): Promise<Iterable<string>> {
  const held = store.size;
  if (held <= maxRowsInMemory) return serializeRows(store.match());
  const output = new SnapshotOutput(fd);
  let problem: string | undefined;
  try {
    const written = await writeGraphs(store, output, letReadsIn);
    if (written !== held) problem = written === undefined ? 'a write came between two graphs' : `${written} rows of ${held}`;
  } catch (error) {
    // The disk says why with a code. Another try would only fill it again.
    if ((error as NodeJS.ErrnoException).code !== undefined) throw error;
    problem = String(error);
  }
  if (problem !== undefined) {
    console.warn(`[OxigraphStore] saving graph by graph failed (${problem}); saving from a list of all rows instead.`);
    output.startOver();
    for (const text of serializeRows(store.match())) output.write(text);
  }
  output.end();
  return [];
}

/** Returns the number of rows written, or undefined after a write to the store. */
async function writeGraphs(
  store: oxigraph.Store, output: SnapshotOutput, letReadsIn: () => Promise<boolean>,
): Promise<number | undefined> {
  let workedFrom = performance.now();
  let pauseAfter = MIN_WORK_MS;
  let written = writeGraph(store, oxigraph.defaultGraph(), output);
  for (const row of store.query(NON_EMPTY_NAMED_GRAPH_ENUMERATION_QUERY) as Map<string, GraphName>[]) {
    const now = performance.now();
    if (now - workedFrom >= pauseAfter) {
      if (!await letReadsIn()) return undefined;
      workedFrom = performance.now();
      // Work as long as the reads took: they at most double the time that writes wait.
      pauseAfter = Math.max(MIN_WORK_MS, workedFrom - now);
    }
    const graph = row.get('g')!;
    written += writeGraph(store, graph, output);
    release(graph);
  }
  return written;
}

type GraphName = oxigraph.NamedNode | oxigraph.BlankNode | oxigraph.DefaultGraph;

/**
 * Graphs whose text was too long for one string or for the memory the engine
 * has left. Running out of memory costs the engine the memory it had taken for
 * that text, so it must not try again with every save.
 */
const tooLong = new WeakMap<oxigraph.Store, Set<string>>();

function dumpGraph(store: oxigraph.Store, graph: GraphName): string | undefined {
  const name = graph.toString();
  if (tooLong.get(store)?.has(name)) return undefined;
  try {
    return store.dump({ format: 'application/n-triples', from_graph_name: graph });
  } catch {
    if (!tooLong.has(store)) tooLong.set(store, new Set());
    tooLong.get(store)!.add(name);
    return undefined;
  }
}

/** Returns the number of rows written. */
function writeGraph(store: oxigraph.Store, graph: GraphName, output: SnapshotOutput): number {
  const text = dumpGraph(store, graph);
  if (text === undefined) {
    const rows = store.match(null, null, null, graph);
    for (const chunk of serializeRows(rows)) output.write(chunk);
    return rows.length;
  }
  // The engine leaves out the graph's name when it writes a single graph.
  const rowEnd = graph.termType === 'DefaultGraph' ? ROW_END : ` ${graph.toString()}${ROW_END}`;
  let written = 0;
  for (let from = 0; from < text.length;) {
    const to = text.indexOf('\n', from + SNAPSHOT_CHUNK_BYTES) + 1 || text.length;
    const rows = text.slice(from, to).split(ROW_END);
    written += rows.length - 1;
    output.write(rows.join(rowEnd));
    from = to;
  }
  return written;
}

/**
 * The text of rows in chunks of whole rows. A chunk is larger than its bound
 * only for a single larger row. Oxigraph's Quad.toString is its N-Quads term
 * serializer, without the final dot.
 */
function* serializeRows(rows: readonly oxigraph.Quad[]): Generator<string> {
  let chunk = '';
  let bytes = 0;
  for (const row of rows) {
    const line = `${row.toString()}${ROW_END}`;
    release(row);
    const lineBytes = Buffer.byteLength(line);
    if (bytes > 0 && bytes + lineBytes > SNAPSHOT_CHUNK_BYTES) {
      yield chunk;
      chunk = '';
      bytes = 0;
    }
    chunk += line;
    bytes += lineBytes;
  }
  if (bytes > 0) yield chunk;
}

/** Give a native object back at once. Oxigraph's declarations omit the optional wasm-bindgen hook. */
function release(native: object): void {
  (native as Partial<Disposable>)[Symbol.dispose]?.();
}
