// Trial only: how long assets of four sizes take, several times one after the other.
import { createHash } from 'node:crypto';
import { cpus } from 'node:os';
import { beforeAll, describe, it } from 'vitest';
import { getJson, postJson, queryNode, readNodeConfig, sleep, subscribeToGraph, type DevnetNode } from '../_bootstrap/harness';
import { storeBackend } from '../_bootstrap/published-values';

const RUN = Date.now().toString(36);
const SIZES = [8_000, 16_000];
const ROUNDS = 7;
const PATIENCE_MS = 4 * 60_000;
let nodes: DevnetNode[] = [];
const node = (num: number) => nodes[num - 1]!;
const secs = (ms: number) => (ms / 1000).toFixed(2);

async function post(on: DevnetNode, route: string, body: unknown): Promise<{ json: any; took: number }> {
  const at = Date.now();
  for (;;) {
    const answer = await postJson(on, route, body);
    if (answer.status >= 200 && answer.status < 300 && answer.status !== 207) return { json: answer.json, took: Date.now() - at };
    if (answer.status !== 503 || Date.now() - at > 180_000) throw new Error(`node${on.num} ${route}: HTTP ${answer.status} ${JSON.stringify(answer.json)?.slice(0, 300)}`);
    await sleep(1_000);
  }
}

/** When each node first answers with all of the asset's triples. */
async function arrivals(graph: string, predicate: string, count: number, since: number): Promise<string> {
  const seen = await Promise.all(nodes.map(async (on) => {
    while (Date.now() - since < PATIENCE_MS) {
      const rows = await queryNode(on, `SELECT (COUNT(*) AS ?n) WHERE { ?s <${predicate}> ?o }`, { contextGraphId: graph, view: 'verifiable-memory' }).catch(() => []);
      if (Number(/(\d+)/.exec(String((rows[0] as any)?.n?.value ?? (rows[0] as any)?.n))?.[1]) === count) return secs(Date.now() - since);
      await sleep(500);
    }
    return 'never';
  }));
  return seen.join(',');
}

/** How fast this machine is with one thread, whatever version runs: the best of five tries at the same work. */
function speed(): string {
  const tries = Array.from({ length: 5 }, () => {
    const at = performance.now();
    const lines = Array.from({ length: 60_000 }, (_, i) => `<urn:speed:${(i * 7919) % 60_000}> <urn:p> "value ${i}" .`).sort();
    createHash('sha256').update(lines.join('\n')).digest('hex');
    JSON.parse(JSON.stringify(lines));
    return performance.now() - at;
  });
  return Math.min(...tries).toFixed(1);
}

beforeAll(() => {
  nodes = [1, 2, 3, 4, 5, 6].map(readNodeConfig);
  console.log(`[sizes] M cpu=${cpus()[0]?.model.replace(/\s+/g, '_')} threads=${cpus().length} speed=${speed()}`);
  console.log(`[sizes] ${nodes.map((n) => `node${n.num} ${storeBackend(n)}`).join(', ')}`);
});

describe('assets of four sizes', () => {
  it('reach every node', async () => {
    const author = node(6);
    const { json: identity } = await getJson(author, '/api/agent/identity');
    const { json: created } = await post(author, '/api/context-graph/create', { id: `${identity.agentAddress}/sizes-${RUN}`, name: 'sizes', accessPolicy: 0, publishPolicy: 1, register: true });
    const graph = String(created.created);
    if (created.registered !== true) await post(author, '/api/context-graph/register', { id: graph });
    for (const other of nodes) if (other.num !== author.num) await subscribeToGraph(other, graph);
    await sleep(5_000);
    console.log(`[sizes] M speed=${speed()}`);
    for (let round = 0; round < ROUNDS; round += 1) for (const size of SIZES) {
      const name = `asset-${size}-${round}`;
      const predicate = `urn:test:sizes:${RUN}:${name}`;
      try {
        const quads = Array.from({ length: size }, (_, i) => ({ subject: `${predicate}:${i}`, predicate, object: JSON.stringify(`value ${i}`) }));
        const draft = await post(author, '/api/knowledge-assets', { contextGraphId: graph, name, quads });
        const share = await post(author, `/api/knowledge-assets/${name}/swm/share`, { contextGraphId: graph });
        const publish = await post(author, `/api/knowledge-assets/${name}/vm/publish`, { contextGraphId: graph });
        const at = Date.now();
        console.log(`[sizes] T size=${size} round=${round} draft=${secs(draft.took)} share=${secs(share.took)} publish=${secs(publish.took)} nodes=${await arrivals(graph, predicate, size, at)}`);
      } catch (error) { console.log(`[sizes] FAILED size=${size} round=${round}: ${String(error).slice(0, 400)}`); }
    }
  }, 3_000_000);
});
