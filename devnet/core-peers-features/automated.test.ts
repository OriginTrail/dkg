// Trial only: how long a member of a private graph waits for assets that were published while its node was off.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { beforeAll, describe, it } from 'vitest';
import { postJson, queryNode, readNodeConfig, sleep, type DevnetNode } from '../_bootstrap/harness';
import { storeBackend } from '../_bootstrap/published-values';
import { createPrivateGraph, identify, joinGraph, start, stop, type Person } from '../absent-member/away-devnet';

const RUN = Date.now().toString(36);
/** Triples of each asset, and how many of them are missed. */
const CASES: [number, number][] = [[500, 1], [2_000, 1], [8_000, 1], [16_000, 1], [20_000, 1], [2_000, 10], [500, 30]];
const PATIENCE_MS = 6 * 60_000;
const began = Date.now();
const say = (text: string) => console.log(`[away] ${((Date.now() - began) / 1000).toFixed(1).padStart(7)} s  ${text}`);
const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const logOf = (node: DevnetNode) => join(node.home, 'daemon.log');
const sizeOf = (node: DevnetNode) => (existsSync(logOf(node)) ? statSync(logOf(node)).size : 0);

async function post(on: DevnetNode, route: string, body: unknown, what: string): Promise<any> {
  const at = Date.now();
  for (;;) {
    const answer = await postJson(on, route, body);
    if (answer.status >= 200 && answer.status < 300 && answer.status !== 207) return answer.json;
    if (answer.status !== 503 || Date.now() - at > 180_000) throw new Error(`node${on.num} ${what}: HTTP ${answer.status} after ${secs(Date.now() - at)} ${JSON.stringify(answer.json)?.slice(0, 500)}`);
    await sleep(1_000);
  }
}

async function publish(author: DevnetNode, graph: string, name: string, count: number, predicate: string): Promise<void> {
  const at = Date.now();
  const quads = Array.from({ length: count }, (_, i) => ({ subject: `urn:test:away:${RUN}:${name}:${i}`, predicate, object: JSON.stringify(`value ${i}`) }));
  await post(author, '/api/knowledge-assets', { contextGraphId: graph, name, quads }, `drafts ${name}`);
  await post(author, `/api/knowledge-assets/${name}/swm/share`, { contextGraphId: graph }, `shares ${name}`);
  const shared = Date.now();
  await post(author, `/api/knowledge-assets/${name}/vm/publish`, { contextGraphId: graph }, `publishes ${name}`);
  if (count > 1) say(`${name}: shared after ${secs(shared - at)}, published after ${secs(Date.now() - at)}`);
}

/** Until the node answers with this many triples. Also says when the first ones were there. */
async function arrives(on: DevnetNode, graph: string, predicate: string, count: number, since: number): Promise<string> {
  let last = '', first = '';
  while (Date.now() - since < PATIENCE_MS) {
    try {
      const rows = await queryNode(on, `SELECT (COUNT(*) AS ?n) WHERE { ?s <${predicate}> ?o }`, { contextGraphId: graph, view: 'verifiable-memory' });
      last = JSON.stringify(rows[0]);
      const n = Number(/(\d+)/.exec(String((rows[0] as any)?.n?.value ?? (rows[0] as any)?.n))?.[1]);
      if (n > 0 && !first) first = secs(Date.now() - since);
      if (n === count) return `all after ${secs(Date.now() - since)}, the first ones after ${first}`;
    } catch (error) { last = String(error).slice(0, 200); }
    await sleep(500);
  }
  return `NOT within ${secs(PATIENCE_MS)}, the first ones after ${first || '-'}, last ${last}`;
}

/** The kinds of lines about transfers in a node's log since a place, with the first line of each. */
function sayWay(who: string, node: DevnetNode, from: number): void {
  const log = readFileSync(logOf(node));
  const kinds = new Map<string, { n: number; line: string }>();
  for (const line of log.subarray(from <= log.length ? from : 0).toString('utf8').split('\n')) {
    if (!/exact|transport=|reconcile pass|catch-?up|durable|timed out|timeout|Sync responder/i.test(line)) continue;
    const text = line.replace(/^\S+ \S+ \S+ [0-9a-f-]{36} /, '').replace(/"[^"]*"|did:dkg:\S+|0x[0-9a-fA-F]+|12D3\w+/g, '…');
    const kind = text.replace(/\d+(\.\d+)?/g, 'N').slice(0, 90);
    const known = kinds.get(kind);
    if (known) known.n += 1; else kinds.set(kind, { n: 1, line: text.slice(0, 330) });
  }
  for (const { n, line } of [...kinds.values()].sort((a, b) => b.n - a.n).slice(0, 14)) say(`   ${who} ${n}x ${line}`);
}

let curator: Person;
let member: Person;
beforeAll(async () => {
  [curator, member] = await Promise.all([identify(readNodeConfig(5)), identify(readNodeConfig(6))]);
  say(`curator node5 ${storeBackend(curator)}, member node6 ${storeBackend(member)}`);
});

describe('a member who was off', () => {
  it.each(CASES)('gets private assets of %i triples, %i of them', async (size, times) => {
    const label = `${size}x${times}`, predicate = `urn:test:away:${RUN}:${label}`;
    try {
      await start(member);
      const graph = await createPrivateGraph(curator, `away-${label}`, [member]);
      await joinGraph(member, graph);
      await publish(curator, graph.id, `first-${label}`, 1, `${predicate}:first`);
      say(`${label}: the first asset ${await arrives(member, graph.id, `${predicate}:first`, 1, Date.now())}`);
      await stop(member);
      for (let i = 1; i <= times; i += 1) await publish(curator, graph.id, `missed-${label}-${i}`, size, predicate);
      const from = [sizeOf(member), sizeOf(curator)];
      const back = await start(member);
      say(`RESULT ${label}: since node6 answers again, ${await arrives(member, graph.id, predicate, size * times, back)}`);
      sayWay('node6', member, from[0]!);
      sayWay('node5', curator, from[1]!);
    } catch (error) { say(`FAILED ${label}: ${String(error).slice(0, 700)}`); }
  }, 3_000_000);
});
