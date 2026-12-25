import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getJson, isNotYet, lexical, queryNode, sleep, type DevnetNode, type SparqlBindingCell } from './harness.js';

/** The two ways a user reads a published statement: the view by name, and a query that names no view. */
const READINGS = [
  { name: 'verifiable-memory view', view: 'verifiable-memory' },
  { name: 'default query', view: undefined },
] as const;

export interface PublishedStatement {
  contextGraphId: string;
  subject: string;
  predicate: string;
  subGraphName?: string;
}

/** The store a node runs on, from its own config. */
export function storeBackend(node: DevnetNode): string {
  const config = JSON.parse(readFileSync(join(node.home, 'config.json'), 'utf8')) as { store?: { backend?: string } };
  return config.store?.backend ?? 'unknown';
}

/**
 * Whether `node` runs on Blazegraph. devnet.sh falls back to another store when Docker does
 * not answer: a check that is about Blazegraph then says so instead of passing for it, and
 * fails where every store is required (DEVNET_REQUIRE_ALL_BACKENDS=1, as in devnet.sh).
 */
export function runsOnBlazegraph(node: DevnetNode, check: string): boolean {
  const backend = storeBackend(node);
  if (backend === 'blazegraph') return true;
  const message = `NOT RUN on Blazegraph: ${check} (node${node.num} runs on ${backend}; is Docker up?)`;
  if (process.env.DEVNET_REQUIRE_ALL_BACKENDS === '1') throw new Error(message);
  console.warn(message);
  return false;
}

const ESCAPES: Record<string, string> = { t: '\t', b: '\b', n: '\n', r: '\r', f: '\f' };

/** The text a literal stands for: a node answers with N-Triples terms, whose escapes are read here. */
export function literalText(cell: SparqlBindingCell | undefined): string {
  if (typeof cell !== 'string') return lexical(cell);
  return lexical(cell).replace(/\\(?:u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|(.))/gs, (_all, short, long, letter) =>
    short || long ? String.fromCodePoint(parseInt(short ?? long, 16)) : ESCAPES[letter] ?? letter);
}

/** The distinct texts that `node` answers for the statement's object, sorted, per way of reading. */
export async function readPublishedValues(
  node: DevnetNode,
  { contextGraphId, subject, predicate, subGraphName }: PublishedStatement,
): Promise<Array<{ reading: string; values: string[] }>> {
  return Promise.all(READINGS.map(async ({ name, view }) => {
    const rows = await queryNode(node, `SELECT ?o WHERE { <${subject}> <${predicate}> ?o }`, {
      contextGraphId, view, subGraphName,
    });
    return { reading: name, values: [...new Set(rows.map((row) => literalText(row.o)))].sort() };
  }));
}

/**
 * How long it can take until `node` has looked at each of its graphs on the chain: four a minute, in turn (twice
 * DKG_VM_RECONCILE_CONCURRENCY), and the first ones up to a minute after its start. A graph it has only just begun to
 * follow waits for its turn as well.
 */
export async function roundOfGraphsMs(node: DevnetNode): Promise<number> {
  const { status, json } = await getJson(node, '/api/replication/cursors');
  if (status !== 200) throw new Error(`node${node.num} does not say which graphs it follows: HTTP ${status} ${JSON.stringify(json)}`);
  return (Math.ceil(json.cursors.length / 4) + 2) * 60_000;
}

/**
 * Wait until every node in `nodes` answers with exactly `values`, no more and no fewer, in both
 * ways of reading. A value that an update replaced therefore fails this for as long as a node
 * still answers it. "Not yet" from a node is asked again, any other error ends the wait. The failure names each node and reading that differs, and what it said last.
 * A node that asks its peers for a new asset too early asks again after a minute, and after three more: hence the seven minutes.
 */
export async function expectPublishedValues(
  nodes: readonly DevnetNode[],
  statement: PublishedStatement,
  values: readonly string[],
  { timeoutMs = 420_000, intervalMs = 2_000 } = {},
): Promise<void> {
  const wanted = JSON.stringify([...values].sort());
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const differing = (await Promise.all(nodes.map(async (node) => {
      try {
        return (await readPublishedValues(node, statement))
          .filter((read) => JSON.stringify(read.values) !== wanted)
          .map((read) => `node${node.num} (${storeBackend(node)}), ${read.reading}: ${JSON.stringify(read.values)}`);
      } catch (err) {
        if (!isNotYet(err)) throw err;
        return [`node${node.num}: ${(err as Error).message}`];
      }
    }))).flat();
    if (differing.length === 0) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `<${statement.subject}> should read exactly ${wanted} within ${timeoutMs / 1000} s, last seen:\n  ${differing.join('\n  ')}`,
      );
    }
    await sleep(intervalMs);
  }
}
