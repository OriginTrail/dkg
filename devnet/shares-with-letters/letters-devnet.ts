// SPDX-License-Identifier: Apache-2.0
/**
 * Helpers of the shares-with-letters suite: public graphs, one round of a
 * node's catch-up with a named peer, how often that wrote a share, what a user
 * reads, and the root that lies in a node's own store.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fetchRetry, subscribeToGraph, unwrapIri, type DevnetNode } from '../_bootstrap/harness';
import { literalText, storeBackend } from '../_bootstrap/published-values';
import { selectBindings } from '../_bootstrap/select-response';
import {
  RUN, api, createPrivateGraph, joinGraph, says, share, until,
  type Answer, type Asset, type Graph, type Person, type Reading,
} from '../absent-member/away-devnet';

const MINUTE = 60_000;
const PREDICATE = 'urn:absent-member:value';
const isGood = ({ status }: Answer): boolean => status >= 200 && status < 300 && status !== 207;
const isRetryable = ({ status, json }: Answer): boolean => status === 503 && json.retryable === true;

/** A request that has to succeed, sent again for as long as the node says "try again", two minutes at most. */
async function done(what: string, node: DevnetNode, route: string, body: unknown, limitMs = 150_000): Promise<any> {
  let answer: Answer | undefined;
  await until(what, 2 * MINUTE, async () => {
    answer = await api(node, 'POST', route, body, limitMs);
    if (!isGood(answer) && !isRetryable(answer)) throw new Error(`${what}: ${says(answer)}`);
    return isGood(answer);
  }, () => says(answer), 2_000);
  return answer!.json;
}

// ───────────────────────── graphs ─────────────────────────

export type Kind = 'public' | 'private';

/** A graph on the chain that `author` owns and `reader` follows. */
export async function graphOf(kind: Kind, author: Person, reader: Person): Promise<Graph> {
  const label = `letters-${kind}-${author.num}`;
  if (kind === 'private') {
    const graph = await createPrivateGraph(author, label, [reader]);
    await joinGraph(reader, graph);
    return graph;
  }
  const id = `${label}-${RUN}`;
  const made = await done(`make the graph ${id}`, author, '/api/context-graph/create', { id, name: id, accessPolicy: 0, publishPolicy: 1, register: true });
  if (made.registered === false) throw new Error(`the graph ${id} is not on the chain: ${JSON.stringify(made)}`);
  const graph: Graph = { id: made.created ?? made.contextGraphId ?? made.id, label, curator: author };
  let last = '';
  await until(`node${reader.num} follows ${label}`, MINUTE, async () => {
    const { status, json } = await subscribeToGraph(reader, graph.id);
    last = `HTTP ${status} ${JSON.stringify(json)}`;
    return status < 300;
  }, () => last);
  return graph;
}

// ───────────────────────── catch-up ─────────────────────────

export async function connect(node: DevnetNode, peer: DevnetNode): Promise<void> {
  const multiaddr = readFileSync(join(peer.home, 'multiaddr'), 'utf8').trim();
  let answer: Answer | undefined;
  await until(`node${node.num} connects to node${peer.num}`, MINUTE, async () => {
    answer = await api(node, 'POST', '/api/connect', { multiaddr });
    return answer.json.connected === true;
  }, () => says(answer), 3_000);
}

/** One round of catch-up with this peer only. Says why it was none, or nothing. */
export async function askForShares(node: DevnetNode, graph: Graph, peer: Person): Promise<string> {
  const answer = await api(node, 'POST', '/api/shared-memory/catchup', { contextGraphId: graph.id, peerId: peer.peerId, hostCatchupFallback: false }, 2 * MINUTE);
  const result = answer.json.results?.find((one: { peerId?: string }) => one.peerId === peer.peerId);
  return answer.status === 200 && result && !result.error && !result.swmError ? '' : says(answer);
}

/**
 * How often a catch-up wrote each share of the graph since the node's log had
 * the size `from`, by the graph of the share's content. Both ways of catching
 * up write such a line for every share that they store, and none for one that
 * is here.
 */
export function writesOf(node: DevnetNode, graph: Graph, from: number): Map<string, number> {
  const log = readFileSync(join(node.home, 'daemon.log'));
  const text = log.subarray(from <= log.length ? from : 0).toString('utf8');
  const writes = new Map<string, number>();
  for (const [, id, content] of text.matchAll(/SWM (?:sync|recovery) for "([^"]+)": (?:materialized|committed verified) snapshot \S+ as (\S+) \(/g)) {
    if (id === graph.id) writes.set(content!, (writes.get(content!) ?? 0) + 1);
  }
  return writes;
}

// ───────────────────────── assets ─────────────────────────

/** The same asset with another text, shared but not published. */
export async function shareNextVersion(node: DevnetNode, asset: Asset, value: string): Promise<Asset> {
  const route = `/api/knowledge-assets/${encodeURIComponent(asset.name)}/wm`;
  await done(`node${node.num} opens ${asset.name} again`, node, `${route}/pull-from`, { contextGraphId: asset.graph.id, layer: 'swm', onConflict: 'replace' });
  // Drops the copied statement, so the new draft holds the new one only.
  await done(`node${node.num} empties ${asset.name}`, node, `${route}/discard`, { contextGraphId: asset.graph.id });
  return share(node, asset.graph, asset.label, value);
}

/** Publishes the asset; resolves to its address and its root. */
export async function publishForRoot(node: DevnetNode, asset: Asset): Promise<{ ual: string; root: string }> {
  const answer = await done(`node${node.num} publishes ${asset.name}`, node, `/api/knowledge-assets/${encodeURIComponent(asset.name)}/vm/publish`, { contextGraphId: asset.graph.id }, 4 * MINUTE);
  if (answer.status !== 'confirmed' || !answer.ual || !answer.merkleRoot) throw new Error(`node${node.num} publishes ${asset.name}: ${JSON.stringify(answer).slice(0, 400)}`);
  return { ual: answer.ual, root: String(answer.merkleRoot).toLowerCase() };
}

/** What a user of the node reads of the asset, or why nothing. */
async function textsOf(node: DevnetNode, asset: Asset, reading: Reading): Promise<string[] | string> {
  const answer = await api(node, 'POST', '/api/query', {
    sparql: `SELECT ?o WHERE { <${asset.subject}> <${PREDICATE}> ?o }`, contextGraphId: asset.graph.id, ...reading.options,
  }, 30_000);
  if (answer.status !== 200) return says(answer);
  const rows = selectBindings(answer.json, { strict: false, reject: () => { throw new Error(`node${node.num} answers a query without rows: ${says(answer)}`); } });
  return rows.map((row) => literalText(row.o));
}

/** Waits until the node reads exactly these texts, or none when `texts` is empty. `meanwhile` runs before each look. */
export async function untilTexts(
  node: DevnetNode, assets: readonly Asset[], reading: Reading, timeoutMs: number,
  { gone = false, meanwhile = async () => '' }: { gone?: boolean; meanwhile?: () => Promise<string> } = {},
): Promise<void> {
  let seen = '', asked = '';
  const names = assets.map((asset) => asset.label).join(' and ');
  await until(`node${node.num} (${storeBackend(node)}): ${gone ? 'nothing of ' : ''}${names} in the ${reading.name}`, timeoutMs, async () => {
    asked = await meanwhile();
    const wrong = await Promise.all(assets.map(async (asset) => {
      const texts = await textsOf(node, asset, reading), wanted = gone ? [] : [asset.value];
      return JSON.stringify(texts) === JSON.stringify(wanted) ? '' : `${asset.label} ${JSON.stringify(texts)} instead of ${JSON.stringify(wanted)}`;
    }));
    seen = wrong.filter(Boolean).join('; ');
    return !seen;
  }, () => `${seen}${asked ? `; the last catch-up: ${asked}` : ''}`, 2_000);
}

// ───────────────────────── a node's store ─────────────────────────

/** Where the node's store answers queries. */
function endpointOf(node: DevnetNode): string {
  const { backend, options = {} } = JSON.parse(readFileSync(join(node.home, 'config.json'), 'utf8')).store ?? {};
  const endpoint = backend === 'oxigraph-server' ? `http://127.0.0.1:${options.port}/query` : options.url ?? options.queryEndpoint;
  if (!endpoint) throw new Error(`the store of node${node.num} (${backend}) can't be asked directly`);
  return endpoint;
}

/** The roots that the node's own store has for a published asset, asked there and not through the node. */
export async function storedRoots(node: DevnetNode, ual: string): Promise<string[]> {
  const res = await fetchRetry(endpointOf(node), {
    method: 'POST', signal: AbortSignal.timeout(20_000),
    body: new URLSearchParams({ query: `SELECT DISTINCT ?root WHERE { GRAPH ?g { <${unwrapIri(ual)}> <http://dkg.io/ontology/merkleRoot> ?root } }` }).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/sparql-results+json' },
  });
  if (!res.ok) throw new Error(`the store of node${node.num}: HTTP ${res.status}`);
  const { results } = await res.json() as { results: { bindings: Array<{ root: { value: string } }> } };
  return [...new Set(results.bindings.map(({ root }) => root.value.toLowerCase().replace(/^(?!0x)/, '0x')))].sort();
}
