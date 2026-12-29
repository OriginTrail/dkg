// Trial only: how long an asset of many triples needs to every node, and a small one beside it.
import { beforeAll, describe, it } from 'vitest';
import { getJson, postJson, queryNode, readNodeConfig, sleep, subscribeToGraph, type DevnetNode } from '../_bootstrap/harness';
import { storeBackend } from '../_bootstrap/published-values';

const RUN = Date.now().toString(36);
const SIZES = (process.env.LARGE_SIZES ?? '1,8000,16000,20000,28000').split(',').map(Number);
const PATIENCE_MS = 9 * 60_000;
const began = Date.now();
const say = (text: string) => console.log(`[large] ${((Date.now() - began) / 1000).toFixed(1).padStart(7)} s  ${text}`);
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
let nodes: DevnetNode[] = [];
const node = (num: number) => nodes[num - 1]!;

async function post(on: DevnetNode, route: string, body: unknown, what: string): Promise<any> {
  const at = Date.now();
  for (;;) {
    const answer = await postJson(on, route, body);
    if (answer.status >= 200 && answer.status < 300 && answer.status !== 207) { say(`node${on.num} ${what}: ${secs(Date.now() - at)}`); return answer.json; }
    if (answer.status !== 503 || Date.now() - at > 180_000) throw new Error(`node${on.num} ${what}: HTTP ${answer.status} after ${secs(Date.now() - at)} ${JSON.stringify(answer.json)?.slice(0, 500)}`);
    await sleep(1_000);
  }
}

async function graphOf(owner: DevnetNode, label: string): Promise<string> {
  const { json } = await getJson(owner, '/api/agent/identity');
  const created = await post(owner, '/api/context-graph/create', { id: `${json.agentAddress}/large-${label}-${RUN}`, name: `large ${label}`, accessPolicy: 0, publishPolicy: 1, register: true }, `creates the graph ${label}`);
  const graph = String(created.created);
  if (created.registered !== true) await post(owner, '/api/context-graph/register', { id: graph }, `registers ${label}`);
  for (const other of nodes) if (other.num !== owner.num) await subscribeToGraph(other, graph);
  await sleep(5_000);
  return graph;
}

/** When each node first answers with all of the asset's triples in this view. */
async function arrivals(graph: string, view: string, predicate: string, count: number, since: number, what: string): Promise<void> {
  const seen = new Map<number, string>();
  await Promise.all(nodes.map(async (on) => {
    let last = '';
    while (Date.now() - since < PATIENCE_MS) {
      try {
        const rows = await queryNode(on, `SELECT (COUNT(*) AS ?n) WHERE { ?s <${predicate}> ?o }`, { contextGraphId: graph, view });
        last = JSON.stringify(rows[0]);
        if (Number(/(\d+)/.exec(String((rows[0] as any)?.n?.value ?? (rows[0] as any)?.n))?.[1]) === count) { seen.set(on.num, secs(Date.now() - since)); return; }
      } catch (error) { last = String(error).slice(0, 200); }
      await sleep(500);
    }
    seen.set(on.num, `NOT within ${secs(PATIENCE_MS)}, last ${last}`);
  }));
  say(`${what}: ${[...seen].sort(([a], [b]) => a - b).map(([num, at]) => `node${num} ${at}`).join('; ')}`);
}

async function publish(author: DevnetNode, graph: string, name: string, count: number, shareSeen: boolean): Promise<{ at: number; predicate: string }> {
  const predicate = `urn:test:large:${RUN}:${name}`;
  const quads = Array.from({ length: count }, (_, i) => ({ subject: `urn:test:large:${RUN}:${name}:${i}`, predicate, object: JSON.stringify(`value ${i}`) }));
  await post(author, '/api/knowledge-assets', { contextGraphId: graph, name, quads }, `drafts ${name}`);
  const shared = Date.now();
  await post(author, `/api/knowledge-assets/${name}/swm/share`, { contextGraphId: graph }, `shares ${name}`);
  if (shareSeen) await arrivals(graph, 'shared-working-memory', predicate, count, shared, `${name} shared, on each node since the share began`);
  const answer = await post(author, `/api/knowledge-assets/${name}/vm/publish`, { contextGraphId: graph }, `publishes ${name}`);
  say(`${name}: ${answer.status} ${answer.ual ?? answer.kaId ?? ''}`);
  return { at: Date.now(), predicate };
}

beforeAll(() => {
  nodes = [1, 2, 3, 4, 5, 6].map(readNodeConfig);
  say(nodes.map((n) => `node${n.num} ${storeBackend(n)}`).join(', '));
});

describe('large assets', () => {
  it('reach every node', async () => {
    const large = await graphOf(node(6), 'a');
    const small = await graphOf(node(5), 'b');
    for (const size of SIZES) {
      try {
        const name = `asset-${size}`;
        const { at, predicate } = await publish(node(6), large, name, size, true);
        await Promise.all([
          arrivals(large, 'verifiable-memory', predicate, size, at, `${name} published, on each node since the publish answered`),
          (async () => {
            const beside = await publish(node(5), small, `beside-${size}`, 1, false);
            await arrivals(small, 'verifiable-memory', beside.predicate, 1, beside.at, `a small asset beside ${name}, since its publish answered`);
          })(),
        ]);
      } catch (error) { say(`FAILED with ${size}: ${String(error).slice(0, 700)}`); }
    }
  }, 3_000_000);
});
