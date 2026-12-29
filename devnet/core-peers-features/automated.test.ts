// Trial only: how long an asset of many triples needs to every node, and a small one beside it.
import { beforeAll, describe, it } from 'vitest';
import { getJson, postJson, queryNode, readNodeConfig, sleep, subscribeToGraph, type DevnetNode } from '../_bootstrap/harness';
import { storeBackend } from '../_bootstrap/published-values';
import { createPrivateGraph, identify, joinGraph } from '../absent-member/away-devnet';

const RUN = Date.now().toString(36);
const SIZES = (process.env.LARGE_SIZES ?? '1,8000,16000,20000,23000').split(',').map(Number);
const PRIVATE_SIZES = (process.env.PRIVATE_SIZES ?? '500,2000,8000,16000').split(',').map(Number);
const PATIENCE_MS = 6 * 60_000;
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
async function arrivals(graph: string, view: string, predicate: string, count: number, since: number, what: string, on_ = nodes): Promise<void> {
  const seen = new Map<number, string>();
  await Promise.all(on_.map(async (on) => {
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

/** Every number in the node's own count of its chain requests, by its place in the answer. */
async function usage(on: DevnetNode): Promise<Map<string, number>> {
  const numbers = new Map<string, number>();
  const walk = (value: unknown, at: string): void => {
    if (typeof value === 'number') numbers.set(at, value);
    else if (Array.isArray(value)) value.forEach((one, i) => walk(one, `${at}[${(one as any)?.label ?? (one as any)?.method ?? i}]`));
    else if (value && typeof value === 'object') for (const [key, one] of Object.entries(value)) walk(one, at ? `${at}.${key}` : key);
  };
  const { json } = await getJson(on, '/api/diagnostics/rpc-usage');
  walk(json, '');
  return numbers;
}

async function sayUsage(what: string, before: Map<number, Map<string, number>>): Promise<void> {
  for (const on of nodes.slice(0, 4)) {
    const after = await usage(on);
    const more = [...after].map(([key, value]) => [key, value - (before.get(on.num)!.get(key) ?? 0)] as const).filter(([, value]) => value > 0 && value < 1e6).sort((a, b) => b[1] - a[1]);
    say(`requests of node${on.num} during ${what}: ${more.slice(0, 45).map(([key, value]) => `${key}=${value}`).join(' ')}`);
  }
}

beforeAll(() => {
  nodes = [1, 2, 3, 4, 5, 6].map(readNodeConfig);
  say(nodes.map((n) => `node${n.num} ${storeBackend(n)}`).join(', '));
});

describe('large assets', () => {
  it('of a private graph reach a member who joins later', async () => {
    const [curator, member] = await Promise.all([identify(node(5)), identify(node(6))]);
    for (const size of PRIVATE_SIZES) {
      try {
        const graph = await createPrivateGraph(curator!, `large-${size}`, [member!]);
        const { predicate } = await publish(curator!, graph.id, `private-${size}`, size, false);
        const at = Date.now();
        await joinGraph(member!, graph);
        say(`node6 follows the private graph with ${size} after ${secs(Date.now() - at)}`);
        await arrivals(graph.id, 'verifiable-memory', predicate, size, at, `private asset of ${size}, since the member asked to join`, [member!]);
      } catch (error) { say(`FAILED with private ${size}: ${String(error).slice(0, 700)}`); }
    }
  }, 3_000_000);

  it('reach every node', async () => {
    const large = await graphOf(node(6), 'a');
    const small = await graphOf(node(5), 'b');
    for (const size of SIZES) {
      try {
        const name = `asset-${size}`;
        const before = new Map(await Promise.all(nodes.slice(0, 4).map(async (on) => [on.num, await usage(on)] as const)));
        const { at, predicate } = await publish(node(6), large, name, size, true);
        await Promise.all([
          arrivals(large, 'verifiable-memory', predicate, size, at, `${name} published, on each node since the publish answered`),
          (async () => {
            const beside = await publish(node(5), small, `beside-${size}`, 1, false);
            await arrivals(small, 'verifiable-memory', beside.predicate, 1, beside.at, `a small asset beside ${name}, since its publish answered`);
          })(),
        ]);
        if (size < 16_000) await sayUsage(name, before);
      } catch (error) { say(`FAILED with ${size}: ${String(error).slice(0, 700)}`); }
    }
  }, 3_000_000);
});
